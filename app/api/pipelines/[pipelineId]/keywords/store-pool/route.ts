import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findPipeline, advanceStage } from "@/lib/db/repo/pipelines";
import { replaceKeywordsForSource } from "@/lib/db/repo/campaign-build";
import { loadStoreKnowledge } from "@/lib/store/knowledge";
import {
  drawFromSeedPool,
  describePoolDraw,
  DEFAULT_POOL_DRAW,
} from "@/lib/store/keyword-pool";
import { preFilterRows, toMicros } from "@/lib/keywords/planner-parser";
import { prepareKeywords, REJECTION_MESSAGES } from "@/lib/keywords/match-types";

// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/keywords/store-pool/route.ts` (Phase 7). Changes forced by S3/S6 only:
// the workspace comes from the verified Shopify session (`requireWorkspace(request)`, the first
// statement of every handler, before the body is parsed) instead of a URL `[id]` segment, so
// `params` carries only `pipelineId`. The workspace id is still named `id` below so every
// repository call, validation, refusal, status code and message is the SaaS's, unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// DRAWING THIS CAMPAIGN'S KEYWORDS FROM THE STORE'S OWN RESEARCHED POOL.
//
// The pool belongs to the WORKSPACE'S STORE, not to any campaign: it is the
// expansion of the store's seed terms, and it describes the catalogue one crawl
// saw. A second campaign for the same store draws from it rather than paying to
// research the same terms again — which is the entire reason `store` is a
// first-class keyword source here and is not one in the reference.
//
// ── THE DRAW IS A PREFIX, AND THAT IS NOT LAZINESS ──
//
// The expansion writes the pool in a per-seed ROUND ROBIN, so a prefix preserves
// the spread across product lines automatically while a random sample would
// destroy it. It is also deterministic, which the rest of the keyword pipeline
// already requires of itself — what varies per campaign is the CLASSIFICATION,
// run against this campaign's own settings, not which slice of the pool it got.
//
// ── AN EMPTY POOL IS NOT A FINDING ABOUT THE BUSINESS ──
//
// The pool is ADVISORY on a store crawl (see `ADVISORY_REQUIREMENTS`), so a
// perfectly well set-up store can simply not have had its expansion run yet.
// This returns 409 with that distinction stated: "nothing has looked yet", never
// "your store has no keyword demand".
// ─────────────────────────────────────────────────────────────────────────────

const bodySchema = z.object({
  limit: z.number().int().min(1).max(1_000).default(DEFAULT_POOL_DRAW),
});

export async function POST(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const { pipelineId } = await ctx.params;

  const pipeline = await findPipeline(id, pipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Check the request and try again.", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  // The ACTIVE crawl, not the in-progress one. `loadStoreKnowledge` is the one
  // reader that resolves the activation pointer and distinguishes "no pointer"
  // from "pointer resolves to nothing" from "pointer resolves to an unfinished
  // row" — three different situations, and a caller that flattened them would
  // tell a merchant with a half-finished crawl that their store has no keywords.
  const knowledge = await loadStoreKnowledge(id);
  if (!knowledge?.activeCrawl) {
    return NextResponse.json(
      {
        error:
          knowledge?.activeCrawlIssue === "incomplete"
            ? "This workspace's store read did not finish, so its keyword pool was never " +
              "built. Finish setting the store up, or add keywords another way."
            : "This workspace has no activated store knowledge yet, so there is no keyword " +
              "pool to draw from. Set the store up first, or add keywords another way.",
        activeCrawlIssue: knowledge?.activeCrawlIssue ?? "none_set",
      },
      { status: 409 },
    );
  }

  const draw = drawFromSeedPool(knowledge.activeCrawl.seedPool, parsed.data.limit);
  if (draw.poolSize === 0) {
    return NextResponse.json(
      {
        // NOT an error about the business. See the header.
        error: describePoolDraw(draw),
        poolSize: 0,
      },
      { status: 409 },
    );
  }

  // The SHARED pre-filter, with no `unmeasured` set: a pool row carries metrics
  // by construction, so a blank really does mean nothing was measured there and
  // the data-quality rules are sound. This is the same reasoning the CSV path
  // uses, and the opposite of the manual one.
  const filtered = preFilterRows(draw.rows);

  const prepared = prepareKeywords(
    filtered.keep.map((row) => ({ text: row.keyword, matchType: "phrase" as const })),
  );

  const byText = new Map(filtered.keep.map((row) => [row.keyword.toLowerCase(), row]));

  const written = await replaceKeywordsForSource(
    id,
    pipelineId,
    "store",
    prepared.accepted.map((keyword) => {
      const row = byText.get(keyword.original.toLowerCase());
      return {
        text: keyword.text,
        matchType: keyword.matchType,
        avgMonthlySearches: row?.avgMonthlySearches ?? undefined,
        competition: row?.competition,
        competitionIndex: row?.competitionIndex ?? undefined,
        topOfPageBidLowMicros: toMicros(row?.bidLow),
        topOfPageBidHighMicros: toMicros(row?.bidHigh),
        trend3m: row?.trend3m,
        trendYoy: row?.trendYoy,
      };
    }),
  );

  if (written > 0) {
    await advanceStage(id, pipelineId, "keywords_ready");
  }

  return NextResponse.json({
    source: "store",
    poolSize: draw.poolSize,
    drawn: draw.rows.length,
    exhausted: draw.exhausted,
    // Unreadable stored entries are reported rather than quietly skipped: a pool
    // that is losing rows to a shape change is a problem worth seeing early.
    droppedFromPool: draw.dropped,
    excluded: filtered.excluded.map((row) => ({ keyword: row.keyword, reason: row.reason })),
    rejected: prepared.rejected.map((entry) => ({
      keyword: entry.original,
      reason: REJECTION_MESSAGES[entry.reason],
    })),
    written,
    message: `${describePoolDraw(draw)} ${written} of them were saved to this campaign.`,
  });
}
