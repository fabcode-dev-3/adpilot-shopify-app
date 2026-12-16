// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/ad-groups/[adGroupId]/copy/generate/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3): the workspace comes from the verified Shopify session
// (`requireWorkspace`, called first inside `guardCopyRoute` / `guardAdGroupCopyRoute`), so the
// route takes the `request` and `params` no longer carries a workspace `id`.
import { NextResponse } from "next/server";
import { guardAdGroupCopyRoute, providerStatus } from "@/lib/copy/route-helpers";
import { loadAdGroupCopyContext } from "@/lib/copy/load-context";
import { generateAdCopy } from "@/lib/copy/generate";
import { mergeEditedLines } from "@/lib/copy/draft";
import { findAdGroupCopy, upsertAdGroupCopy } from "@/lib/db/repo/ad-group-copy";
import { summariseTimings } from "@/lib/copy/timing";
import { serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// WRITE ONE AD GROUP'S AD COPY.
//
// The SAME generator the campaign route uses — `generateAdCopy`, unchanged —
// handed a context narrowed to this ad group by `loadAdGroupCopyContext`. There
// is no second drafting loop, no second prompt builder and no second set of
// limits: 15 headlines and 4 descriptions, the batching, the grounding checks,
// the best-attempt selection and the repair pass all behave exactly as they do
// for a campaign, because they ARE the same code reading a different context.
//
// ── NOTHING IS WRITTEN UNLESS THE WHOLE SET IS GOOD ──
//
// `generateAdCopy` returns a refusal rather than a short set, and this route
// persists only on `ok`. A merchant who presses Generate and gets a refusal
// still has exactly the copy they had before, for this group and every other.
//
// ── A HUMAN'S EDITS ARE NOT OVERWRITTEN ──
//
// `editedHeadlineIndexes` records which lines a person wrote, and
// `mergeEditedLines` puts them back. Same promise, same mechanism, per group.
//
// ── CROSS-GROUP DUPLICATES ARE DROPPED, NOT MERELY DISCOURAGED ──
//
// The scoped context shows the writer what its siblings already say; the SAME
// lines go to the generator as `unavailable`, where `prepareDraft` drops any
// the model reuses anyway. Both halves come from one place
// (`loadAdGroupCopyContext`), so the instruction and the enforcement cannot
// describe different sets. A dropped line lowers the count, which the existing
// shortfall feedback turns into a retry naming it — nothing is truncated and
// nothing is invented to reach fifteen.
//
// ── GENERATION PRODUCES A VERDICT AND DOES NOT STORE IT ──
//
// `generateAdCopy` reviews its own drafts — that is how the retry loop knows
// what to fix, and how the repair pass knows which lines to rewrite. That
// review is INTERNAL TO GENERATION and stays exactly as it is. What changed is
// that its result is no longer written to the row as the group's official
// verdict, and the reason is that the two are not the same claim:
//
//   · the internal review judged a DRAFT, mid-loop, possibly an attempt that
//     was then replaced — and the set finally saved can differ again, because
//     `mergeEditedLines` puts a merchant's own lines back afterwards;
//   · the official verdict is a statement about the copy that is SAVED, made
//     when a person asked for it.
//
// Persisting the first as the second made a freshly generated group read
// `current` without anyone having reviewed anything, which is precisely the
// "checked and fine" reading that `unreviewed` exists to prevent. So a new
// group now reads `unreviewed` until `POST /copy/policy-review` runs — which
// blocks nothing, and is the truth.
//
// `saveAdGroupCopyPolicy` has exactly ONE caller for this reason, and a test
// asserts it: the manual review route.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Up to three draft+review pairs plus a repair pass — six to eight model calls,
 * exactly as the campaign route. The platform default is nowhere near enough
 * and the request dies at the boundary, which reads as an unexplained failure.
 */
export const maxDuration = 300;

export async function POST(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string; adGroupId: string }> },
) {
  const guard = await guardAdGroupCopyRoute(request, ctx.params);
  if (!guard.ok) return guard.response;
  const { workspaceId, pipelineId, adGroupId, group } = guard.ctx;

  // Refuse a hollow prompt BEFORE a single token is spent.
  const loaded = await loadAdGroupCopyContext(workspaceId, pipelineId, adGroupId);
  if (!loaded.ok) {
    if (loaded.reason === "group_not_found") {
      return NextResponse.json(
        { error: "That ad group was not found on this campaign." },
        { status: 404 },
      );
    }
    return NextResponse.json(
      {
        error: "This ad group is not ready for ad copy yet.",
        // Machine-readable, so a screen can render the button that clears the
        // blocker rather than parsing a sentence.
        blockers: loaded.blockers,
      },
      { status: 409 },
    );
  }

  // WHICH FIELD, if the caller asked for one. Regenerating headlines costs a
  // headline's work: the descriptions are carried through from what is saved.
  const body = (await request.json().catch(() => null)) as { field?: unknown } | null;
  const field =
    body?.field === "headlines" || body?.field === "descriptions" ? body.field : undefined;

  const previous = await findAdGroupCopy(workspaceId, pipelineId, adGroupId);

  // A scoped regeneration needs something to carry through. Refused rather than
  // silently widening to a full generation, which would cost work nobody asked
  // for.
  if (field && (!previous || previous.headlines.length === 0 || previous.descriptions.length === 0)) {
    return NextResponse.json(
      {
        error:
          "There is no saved ad copy for this ad group to regenerate one half of yet. Write the " +
          "whole set first, then regenerate either half.",
      },
      { status: 409 },
    );
  }

  const { context, notes, siblingLines } = loaded.loaded;
  const result = await generateAdCopy({
    workspaceId,
    context,
    field,
    existing: previous
      ? { headlines: previous.headlines, descriptions: previous.descriptions }
      : undefined,
    // Deterministic, not advisory — see the header.
    unavailable: siblingLines,
  });

  // WHERE THE TIME WENT, on one line. Fixed labels and durations only — no
  // prompt, no reply, no merchant content.
  console.info(
    `[copy.generate.adgroup] workspace=${workspaceId} pipeline=${pipelineId} adGroup=${adGroupId} field=${field ?? "all"} ok=${result.ok} ${summariseTimings(result.timings)}`,
  );

  if (!result.ok) {
    const refusal = result.refusal;
    const status =
      refusal?.code === "provider"
        ? providerStatus(refusal.failure)
        : refusal?.code === "incomplete"
          ? 422
          : 500;
    return NextResponse.json(
      {
        error: refusal?.message ?? "No ad copy was written.",
        details: refusal && "details" in refusal ? refusal.details : [],
        retryable: refusal?.code === "provider" ? refusal.retryable : true,
      },
      { status },
    );
  }

  // AN EXPLICIT "REGENERATE DESCRIPTIONS / HEADLINES" REPLACES THAT HALF, edits and
  // all. Pressing the per-field button is the merchant asking for new lines in that
  // field; putting their old lines straight back made the button look dead (found
  // live: four hand-typed descriptions came back unchanged). The OTHER half is
  // carried through untouched by the generator, and a whole-set regeneration (no
  // `field`) still keeps every human-written line, exactly as before.
  const headlines = mergeEditedLines(
    result.headlines,
    previous?.headlines ?? [],
    field === "headlines" ? [] : (previous?.editedHeadlineIndexes ?? []),
  );
  const descriptions = mergeEditedLines(
    result.descriptions,
    previous?.descriptions ?? [],
    field === "descriptions" ? [] : (previous?.editedDescriptionIndexes ?? []),
  );

  const kept = headlines.editedIndexes.length + descriptions.editedIndexes.length;
  const lost = [...headlines.dropped, ...descriptions.dropped];
  const editNotes: string[] = [];
  if (kept > 0) {
    editNotes.push(`${kept} line(s) you had edited were kept exactly as you wrote them.`);
  }
  if (lost.length > 0) {
    editNotes.push(
      `${lost.length} line(s) you had edited could not be kept because the new set already says ` +
        `the same thing: ${lost.map((line) => `"${line}"`).join(", ")}.`,
    );
  }

  const copy = await upsertAdGroupCopy(workspaceId, pipelineId, adGroupId, {
    headlines: headlines.lines,
    descriptions: descriptions.lines,
    editedHeadlineIndexes: headlines.editedIndexes,
    editedDescriptionIndexes: descriptions.editedIndexes,
  });

  // NO VERDICT IS WRITTEN HERE. `result.policy` exists and is deliberately not
  // stored — see the header. A freshly generated group reads `unreviewed`,
  // which blocks nothing and is the truth: nothing has reviewed the copy that
  // was actually saved.

  return NextResponse.json({
    adGroup: { id: String(group._id), name: group.name },
    copy: copy ? serializeDoc(copy) : null,
    warnings: [...notes, ...editNotes, ...result.warnings],
    attempts: result.attempts,
  });
}
