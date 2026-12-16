// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/copy/generate/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3): the workspace comes from the verified Shopify session
// (`requireWorkspace`, called first inside `guardCopyRoute` / `guardAdGroupCopyRoute`), so the
// route takes the `request` and `params` no longer carries a workspace `id`.
import { NextResponse } from "next/server";
import { guardCopyRoute, providerStatus } from "@/lib/copy/route-helpers";
import { loadCopyContext } from "@/lib/copy/load-context";
import { generateAdCopy } from "@/lib/copy/generate";
import { mergeEditedLines } from "@/lib/copy/draft";
import { findAdCopy, upsertAdCopy, saveAdCopyPolicy } from "@/lib/db/repo/campaign-build";
import { advanceStage } from "@/lib/db/repo/pipelines";
import { summariseTimings } from "@/lib/copy/timing";
import { serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// WRITE THIS CAMPAIGN'S AD COPY.
//
// ── NOTHING IS WRITTEN UNLESS THE WHOLE SET IS GOOD ──
//
// `generateAdCopy` returns a refusal rather than a short set, and this route
// persists only on `ok`. A merchant who presses Generate and gets a refusal
// still has exactly the copy they had before — no half-written document, no
// stage advanced, no verdict stamped on text that was never saved.
//
// ── A HUMAN'S EDITS ARE NOT OVERWRITTEN ──
//
// `editedHeadlineIndexes` records which lines a person wrote. Those lines are
// carried through the regeneration, because the point of the record is that the
// next run cannot silently discard someone's work. A merchant who wants the
// model's version back deletes their line and regenerates.
//
// ── THE VERDICT IS WRITTEN WITH THE TEXT IT DESCRIBES ──
//
// Two writes, copy then policy, and the policy write only happens after the copy
// write succeeded. `verdictMismatches` has already refused the case where they
// would disagree, so the pair cannot store a verdict about text that is not
// there.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Up to three draft+review pairs plus a repair pass — six to eight model calls.
 * The platform default is nowhere near enough and the request simply dies at the
 * boundary, which a merchant sees as an unexplained failure after two minutes.
 */
export const maxDuration = 300;

export async function POST(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const guard = await guardCopyRoute(request, ctx.params);
  if (!guard.ok) return guard.response;
  const { workspaceId, pipelineId } = guard.ctx;

  // Refuse a hollow prompt BEFORE a single token is spent.
  const loaded = await loadCopyContext(workspaceId, pipelineId);
  if (!loaded.ok) {
    return NextResponse.json(
      {
        error: "This campaign is not ready for ad copy yet.",
        // Machine-readable, so the page can render the button that clears the
        // blocker rather than a sentence naming a step. A code cannot break the
        // next time this wording is edited.
        blockers: loaded.blockers,
      },
      { status: 409 },
    );
  }

  // WHICH FIELD, if the caller asked for one. Regenerating headlines costs a
  // headline's work: the descriptions are carried through from what is saved
  // rather than redrafted and thrown away.
  const body = (await request.json().catch(() => null)) as { field?: unknown } | null;
  const field =
    body?.field === "headlines" || body?.field === "descriptions" ? body.field : undefined;

  const previous = await findAdCopy(workspaceId, pipelineId);

  // A scoped regeneration needs something to carry through. Refused here rather
  // than silently widening to a full generation, which would cost the merchant
  // work they did not ask for.
  if (field && (!previous || previous.headlines.length === 0 || previous.descriptions.length === 0)) {
    return NextResponse.json(
      {
        error:
          "There is no saved ad copy to regenerate one half of yet. Write the whole set first, then " +
          "regenerate either half.",
      },
      { status: 409 },
    );
  }

  const { context, notes } = loaded.loaded;
  const result = await generateAdCopy({
    workspaceId,
    context,
    field,
    existing: previous
      ? { headlines: previous.headlines, descriptions: previous.descriptions }
      : undefined,
  });

  // WHERE THE TIME WENT, on one line, for the next time this is slow. Fixed
  // labels and durations only — no prompt, no reply, no merchant content.
  console.info(
    `[copy.generate] workspace=${workspaceId} pipeline=${pipelineId} field=${field ?? "all"} ok=${result.ok} ${summariseTimings(result.timings)}`,
  );

  if (!result.ok) {
    const refusal = result.refusal;
    const status =
      refusal?.code === "provider" ? providerStatus(refusal.failure) : refusal?.code === "incomplete" ? 422 : 500;
    return NextResponse.json(
      {
        error: refusal?.message ?? "No ad copy was written.",
        // Actionable specifics, not a generic failure. A merchant fixing copy
        // should see what went wrong, and an incomplete run has real detail.
        details: refusal && "details" in refusal ? refusal.details : [],
        retryable: refusal?.code === "provider" ? refusal.retryable : true,
      },
      { status },
    );
  }

  // A merchant's own lines go back where they were. `editedHeadlineIndexes`
  // promises regeneration will not overwrite their work, and this is where that
  // promise is kept — see `mergeEditedLines`.
  const headlines = mergeEditedLines(
    result.headlines,
    previous?.headlines ?? [],
    // An explicit per-field regenerate replaces that half, edits included; see the
    // ad-group route for why. A whole-set regeneration still keeps every edit.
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
    // Never silently discarded: the merchant is told which of their own lines
    // could not be kept, and why, so they can put it back if they want it.
    editNotes.push(
      `${lost.length} line(s) you had edited could not be kept because the new set already says the same thing: ${lost
        .map((line) => `"${line}"`)
        .join(", ")}.`,
    );
  }

  const copy = await upsertAdCopy(workspaceId, pipelineId, {
    headlines: headlines.lines,
    descriptions: descriptions.lines,
    // Only the edits that actually survived are still claimed as edits.
    editedHeadlineIndexes: headlines.editedIndexes,
    editedDescriptionIndexes: descriptions.editedIndexes,
  });

  const withPolicy = await saveAdCopyPolicy(workspaceId, pipelineId, {
    policyStatus: result.policy.policyStatus,
    policyIssues: result.policy.policyIssues,
    policyAttempts: result.attempts,
    policySummary: result.policy.policySummary,
    policyQualityRating: result.policy.policyQualityRating,
    policyQualityReasoning: result.policy.policyQualityReasoning,
    policyPerformanceChecks: result.policy.policyPerformanceChecks,
    policyHistory: result.history,
    policyCheckedAt: new Date(),
  });

  await advanceStage(workspaceId, pipelineId, "copy_ready");

  // `copy` is the upsert's own result and is non-null on success; `withPolicy`
  // is the same document re-read after the verdict was written. Falling back to
  // `copy` means a policy write that found nothing to update still returns the
  // copy that was just saved rather than null.
  const saved = withPolicy ?? copy;

  return NextResponse.json({
    copy: saved ? serializeDoc(saved) : null,
    // Non-blocking notes the merchant should see: evidence that was missing,
    // claims that survived, trust signals that went unused.
    warnings: [...notes, ...editNotes, ...result.warnings],
    attempts: result.attempts,
  });
}
