import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findPipeline } from "@/lib/db/repo/pipelines";
import { listLaunchableKeywords, listKeywords } from "@/lib/db/repo/campaign-build";
import {
  listNegatives,
  addNegatives,
  updateNegative,
  removeNegative,
  listAdGroupPlan,
} from "@/lib/db/repo/campaign-structure";
import { loadStoreContext } from "@/lib/store/knowledge";
import {
  buildCampaignVocabulary,
  filterSelfBlocking,
  dedupeNegatives,
  describeNegativeMatchType,
  MAX_NEGATIVES_PER_CAMPAIGN,
} from "@/lib/keywords/negatives";
import { KEYWORD_MATCH_TYPE_VALUES, NEGATIVE_LEVEL_VALUES } from "@/lib/domain/vocabulary";
import { serializeDoc, serializeDocs } from "@/lib/db/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/negatives/route.ts` (Phase 7). Changes forced by S3/S6 only:
// the workspace comes from the verified Shopify session (`requireWorkspace(request)`, the first
// statement of every handler, before the body is parsed) instead of a URL `[id]` segment, so
// `params` carries only `pipelineId`. The workspace id is still named `id` below so every
// repository call, validation, refusal, status code and message is the SaaS's, unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// NEGATIVE KEYWORDS: read them, add them, remove one.
//
// ── THE SELF-BLOCKING CHECK RUNS HERE, ON THE WAY IN ──
//
// A negative that matches one of the campaign's own keywords does not filter bad
// traffic — it switches that keyword off inside Google, silently, with the
// keyword still showing as enabled. So every addition is checked against the
// campaign's own launchable keywords AND the merchant's own product titles
// before it is stored, and a self-blocking term is REFUSED with the count and
// three examples rather than warned about.
//
// It is checked AGAIN at launch, against the keyword set actually being sent —
// see `buildLaunchPlan`. That is not belt-and-braces for its own sake: a keyword
// added after a negative was stored can be blocked by a negative that was
// perfectly legal when it was created, and only the launch sees both.
//
// ── ADDING APPENDS; IT DOES NOT REPLACE ──
//
// The opposite choice from the keyword sources, and deliberate. A negative is a
// standing decision about traffic the merchant does not want, accumulated as
// they see what arrives. Replacing the set on each generation run would silently
// undo every exclusion they added by hand, and the cost of that is invisible —
// the campaign simply starts matching wrong queries again.
// ─────────────────────────────────────────────────────────────────────────────

const postSchema = z.object({
  negatives: z
    .array(
      z.object({
        text: z.string().min(1).max(200),
        matchType: z.enum(KEYWORD_MATCH_TYPE_VALUES),
        level: z.enum(NEGATIVE_LEVEL_VALUES).default("campaign"),
        /** Our own ad group id. Required when `level` is `ad_group`. */
        adGroupId: z.string().min(1).max(64).nullable().optional(),
        reason: z.string().max(400).optional(),
      }),
    )
    .min(1)
    .max(MAX_NEGATIVES_PER_CAMPAIGN),
  /** `manual` when the merchant typed them; `generated` when we proposed them. */
  source: z.enum(["manual", "generated", "analysis"]).default("manual"),
});

// Phase 7: the workspace is resolved by `requireWorkspace(request)` in each handler, first,
// before the body is parsed; `guard` now only reads this workspace's pipeline.
async function guard(ctx: { params: Promise<{ pipelineId: string }> }, workspaceId: string) {
  const { pipelineId } = await ctx.params;
  const id = workspaceId;
  const pipeline = await findPipeline(id, pipelineId);
  return { id, pipelineId, pipeline };
}

export async function GET(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const resolved = await guard(ctx, auth.workspace._id);
  if (!resolved.pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const negatives = await listNegatives(resolved.id, resolved.pipelineId);
  return NextResponse.json({
    negatives: serializeDocs(negatives),
    // The match-type explanation travels with the data rather than living in the
    // component, because the broad-match difference is the single most common
    // way a merchant adds a negative that does not do what they expected.
    matchTypeHelp: Object.fromEntries(
      KEYWORD_MATCH_TYPE_VALUES.map((type) => [type, describeNegativeMatchType(type)]),
    ),
  });
}

export async function POST(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const resolved = await guard(ctx, auth.workspace._id);
  const { id, pipelineId, pipeline } = resolved;
  if (!pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const parsed = postSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Check the negative keywords and try again.", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const [existing, launchable, allKeywords, groups, context] = await Promise.all([
    listNegatives(id, pipelineId),
    listLaunchableKeywords(id, pipelineId),
    listKeywords(id, pipelineId, 5_000),
    listAdGroupPlan(id, pipelineId),
    loadStoreContext(id),
  ]);

  if (existing.length + parsed.data.negatives.length > MAX_NEGATIVES_PER_CAMPAIGN) {
    return NextResponse.json(
      {
        error:
          `This campaign would have more than ${MAX_NEGATIVES_PER_CAMPAIGN} negative keywords. ` +
          "That is a product limit rather than Google's: a list nobody can review is a list " +
          "where a term that blocks your own traffic goes unnoticed.",
      },
      { status: 409 },
    );
  }

  // CHECKED AGAINST THE LAUNCHABLE SET, NOT EVERY ROW. A negative matching a
  // keyword that is classified but not enabled blocks nothing today — but it
  // would the moment the merchant ticks that keyword, so the reserved ones are
  // reported as a WARNING rather than a refusal. Refusing on them would make a
  // sensible negative unaddable because of a keyword nobody is bidding on.
  const vocabulary = buildCampaignVocabulary({
    keywords: launchable.map((row) => row.text),
    productTitles:
      context?.snapshot?.extractedProducts.map((product) => product.name) ?? [],
    category: context?.niche ?? null,
  });

  // The caller's `level` and `adGroupId` travel THROUGH the filter — see
  // `NegativeFilterResult`. Re-pairing survivors against the input by index
  // would silently attach the wrong ad group to every entry after the first
  // refusal.
  const deduped = dedupeNegatives(
    parsed.data.negatives.map((negative) => ({
      text: negative.text,
      matchType: negative.matchType,
      reason: negative.reason,
      level: negative.level,
      adGroupId: negative.adGroupId ?? null,
    })),
  );
  const filtered = filterSelfBlocking(deduped, vocabulary, existing);
  const demoted = filtered.keep.filter(
    (negative) =>
      negative.level === "ad_group" &&
      (negative.adGroupId === null || !new Set(groups.map((g) => g._id)).has(negative.adGroupId)),
  );

  // The softer, second check: would any of these block a keyword the merchant
  // has classified but not yet enabled?
  const reserved = allKeywords
    .filter((row) => !row.enabled && !row.isSeed)
    .map((row) => row.text.toLowerCase());
  const wouldBlockReserved = filtered.keep
    .map((negative) => {
      const term = negative.text.toLowerCase();
      const hits = reserved.filter((keyword) => ` ${keyword} `.includes(` ${term} `));
      return hits.length > 0 ? { text: negative.text, count: hits.length } : null;
    })
    .filter((entry): entry is { text: string; count: number } => entry !== null);

  const groupIds = new Set(groups.map((group) => group._id));

  const stored = await addNegatives(
    id,
    pipelineId,
    filtered.keep.map((negative) => {
      // An ad-group negative naming a group that does not exist is DEMOTED to
      // campaign level rather than dropped: the term is still a decision the
      // merchant made, and the broader reading is the safe one.
      const scoped =
        negative.level === "ad_group" &&
        negative.adGroupId !== null &&
        groupIds.has(negative.adGroupId);
      return {
        text: negative.text,
        matchType: negative.matchType,
        level: scoped ? ("ad_group" as const) : ("campaign" as const),
        adGroupId: scoped ? negative.adGroupId : null,
        source: parsed.data.source,
        reason: negative.reason ?? undefined,
      };
    }),
  );

  return NextResponse.json({
    added: stored.added,
    skipped: stored.skipped,
    // EVERY REFUSAL, with the count and up to three of the merchant's own
    // keywords or products it would have blocked — so the refusal is checkable
    // rather than something to be trusted.
    refused: filtered.rejected.map((entry) => ({
      text: entry.text,
      rejection: entry.rejection,
      message: entry.message,
      blockedCount: entry.blockedCount,
      examples: entry.examples,
    })),
    demoted: demoted.map((negative) => ({
      text: negative.text,
      message:
        `"${negative.text}" named an ad group that is not in this campaign's plan, so it was ` +
        "added at campaign level instead — which blocks more, not less.",
    })),
    warnings: wouldBlockReserved.map((entry) => ({
      text: entry.text,
      message:
        `"${entry.text}" matches ${entry.count} keyword${entry.count === 1 ? "" : "s"} that are ` +
        "classified but not enabled. It blocks nothing today, and it would if you tick any of " +
        "them.",
    })),
  });
}

const patchSchema = z.object({
  negativeId: z.string().min(1).max(64),
  text: z.string().min(1).max(200),
  matchType: z.enum(KEYWORD_MATCH_TYPE_VALUES),
  level: z.enum(NEGATIVE_LEVEL_VALUES).default("campaign"),
  adGroupId: z.string().min(1).max(64).nullable().optional(),
  reason: z.string().max(400).nullable().optional(),
});

/**
 * Edit one negative.
 *
 * ── IT GOES THROUGH THE SAME FIREWALL AS EVERY OTHER WAY IN ──
 *
 * An edit is the easiest place to lose this: the term was safe when it was
 * added, the merchant widens it from `exact` to `broad` or drops a word, and it
 * now matches one of the campaign's own keywords. Nothing would report that —
 * the keyword stays enabled and simply never serves. So the new text is checked
 * exactly as a new one is, against the same vocabulary, and the row is excluded
 * from its own duplicate check so saving an unchanged term is not a refusal.
 */
export async function PATCH(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const resolved = await guard(ctx, auth.workspace._id);
  const { id, pipelineId, pipeline } = resolved;
  if (!pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const parsed = patchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Check the negative keyword and try again.", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const [existing, launchable, groups, context] = await Promise.all([
    listNegatives(id, pipelineId),
    listLaunchableKeywords(id, pipelineId),
    listAdGroupPlan(id, pipelineId),
    loadStoreContext(id),
  ]);

  const target = existing.find((row) => row._id === parsed.data.negativeId);
  if (!target) {
    return NextResponse.json({ error: "That negative keyword was not found." }, { status: 404 });
  }

  const vocabulary = buildCampaignVocabulary({
    keywords: launchable.map((row) => row.text),
    productTitles:
      context?.snapshot?.extractedProducts.map((product) => product.name) ?? [],
    category: context?.niche ?? null,
  });

  // ITS OWN ROW IS EXCLUDED from the duplicate set. Without this, saving a
  // negative without changing its text refuses as a duplicate of itself, which
  // reads as the edit form being broken.
  const others = existing.filter((row) => row._id !== parsed.data.negativeId);

  const filtered = filterSelfBlocking(
    [
      {
        text: parsed.data.text,
        matchType: parsed.data.matchType,
        reason: parsed.data.reason ?? undefined,
      },
    ],
    vocabulary,
    others,
  );

  if (filtered.keep.length === 0) {
    const refusal = filtered.rejected[0];
    return NextResponse.json(
      {
        error: refusal.message,
        rejection: refusal.rejection,
        blockedCount: refusal.blockedCount,
        examples: refusal.examples,
      },
      { status: 409 },
    );
  }

  const groupIds = new Set(groups.map((group) => group._id));
  const scoped =
    parsed.data.level === "ad_group" &&
    parsed.data.adGroupId != null &&
    groupIds.has(parsed.data.adGroupId);

  const updated = await updateNegative(id, pipelineId, parsed.data.negativeId, {
    text: filtered.keep[0].text,
    matchType: parsed.data.matchType,
    // Demoted rather than refused, the same as on the way in: the term is still
    // the merchant's decision and the broader reading is the safe one.
    level: scoped ? "ad_group" : "campaign",
    adGroupId: scoped ? (parsed.data.adGroupId ?? null) : null,
    reason: parsed.data.reason ?? null,
  });

  if (!updated) {
    return NextResponse.json({ error: "That negative keyword was not found." }, { status: 404 });
  }

  return NextResponse.json({
    negative: serializeDoc(updated),
    demoted: parsed.data.level === "ad_group" && !scoped,
  });
}

export async function DELETE(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const resolved = await guard(ctx, auth.workspace._id);
  if (!resolved.pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const negativeId = new URL(request.url).searchParams.get("negativeId");
  if (!negativeId) {
    return NextResponse.json({ error: "Name the negative keyword to remove." }, { status: 400 });
  }

  const removed = await removeNegative(resolved.id, resolved.pipelineId, negativeId);
  if (!removed) {
    return NextResponse.json({ error: "That negative keyword was not found." }, { status: 404 });
  }

  return NextResponse.json({
    removed: true,
    // Stated because it is not obvious: removing a negative from a LAUNCHED
    // campaign here does not remove it from Google. The change reaches the
    // account when the campaign's criteria are next pushed.
    message:
      "Removed from this build. If the campaign is already live, the negative stays in " +
      "Google Ads until the campaign's keywords are updated there.",
  });
}
