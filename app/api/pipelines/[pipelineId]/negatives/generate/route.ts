import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findPipeline } from "@/lib/db/repo/pipelines";
import { findGoogleConnection } from "@/lib/db/repo/connections";
import { listKeywords, findAdCopy } from "@/lib/db/repo/campaign-build";
import { listNegatives, listAdGroupPlan } from "@/lib/db/repo/campaign-structure";
import { loadStoreContext } from "@/lib/store/knowledge";
import { suggestNegatives } from "@/lib/keywords/analysis";
import {
  buildNegativeContext,
  negativeEvidence,
} from "@/lib/keywords/negative-context";
import {
  buildCampaignVocabulary,
  filterSelfBlocking,
  dedupeNegatives,
  MAX_NEGATIVES_PER_CAMPAIGN,
} from "@/lib/keywords/negatives";
import { geoTargetName } from "@/lib/google-ads/geo";
import { fromMicros } from "@/lib/domain/money";

// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/negatives/generate/route.ts` (Phase 7). Changes forced by S3/S6 only:
// the workspace comes from the verified Shopify session (`requireWorkspace(request)`, the first
// statement of every handler, before the body is parsed) instead of a URL `[id]` segment, so
// `params` carries only `pipelineId`. The workspace id is still named `id` below so every
// repository call, validation, refusal, status code and message is the SaaS's, unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// GENERATE NEGATIVE KEYWORD RECOMMENDATIONS FOR ONE CAMPAIGN.
//
// ── IT RECOMMENDS. IT DOES NOT STORE, AND IT DOES NOT SEND ──
//
// Nothing here writes a `NegativeKeyword` row and nothing here reaches Google.
// The reply is a list the merchant reviews, ticks and posts to the existing
// `POST …/negatives`, which is the one writer — so the self-blocking refusal,
// the duplicate check, the ad-group demotion and the reserved-keyword warning
// all run on the way in exactly as they do for a negative typed by hand. One
// door, whatever proposed the term.
//
// That is also what makes "the user must approve before any Google Ads
// mutation" true by construction rather than by discipline: this route has no
// write path at all, and even the write path it feeds only plans a criterion
// that the launch sends later.
//
// ── EVERY INPUT IS THIS WORKSPACE'S AND THIS PIPELINE'S ──
//
// Six reads, and every one is a `workspaceId`-first repository call scoped to
// this pipeline. There is no parameter on this route that could name another
// campaign, and no query anywhere below that omits the tenant — so "generated
// only from the current campaign's context" is a property of the reads rather
// than a claim about the prompt.
//
// ── AN EVIDENCE-LESS CAMPAIGN NEVER REACHES THE MODEL ──
//
// `negativeEvidence` runs BEFORE the call. A model asked for twenty negatives
// with nothing to go on returns twenty plausible generic ones, and the
// reference's own incident is what that costs: a hard-coded `free, diy,
// tutorial, course, template, download` list that deleted good traffic for a
// store selling exactly those things. Refusing early also means an
// evidence-less campaign does not spend a merchant's metered allowance to be
// told nothing.
// ─────────────────────────────────────────────────────────────────────────────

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

  const [keywords, groups, existing, copy, store, connection] = await Promise.all([
    listKeywords(id, pipelineId, 5_000),
    listAdGroupPlan(id, pipelineId),
    listNegatives(id, pipelineId),
    findAdCopy(id, pipelineId),
    loadStoreContext(id),
    findGoogleConnection(id),
  ]);

  if (existing.length >= MAX_NEGATIVES_PER_CAMPAIGN) {
    return NextResponse.json(
      {
        recommendations: [],
        evidence: {
          sufficient: false,
          missing: [],
          message:
            `This campaign is already at the ${MAX_NEGATIVES_PER_CAMPAIGN} negative keyword ` +
            "limit, so nothing further was suggested. Remove some before generating more.",
        },
        generated: false,
      },
      { status: 200 },
    );
  }

  const context = buildNegativeContext({
    campaignType: pipeline.campaignType,
    objective: pipeline.objective,
    businessSummary: store?.promptBlock ?? null,
    niche: store?.niche ?? null,
    landingPageUrl: pipeline.landingPageUrl ?? store?.storeUrl ?? null,
    productNames: store?.snapshot?.extractedProducts.map((product) => product.name) ?? [],
    keywords: keywords.map((row) => ({
      text: row.text,
      enabled: row.enabled,
      isSeed: row.isSeed,
      verdict: row.verdict ?? null,
      excludeReason: row.excludeReason ?? null,
      adGroupName: row.adGroupName ?? null,
    })),
    adGroups: groups.map((group) => ({ name: group.name })),
    existingNegatives: existing.map((negative) => ({
      text: negative.text,
      matchType: negative.matchType,
    })),
    headlines: copy?.headlines ?? [],
  });

  // ── the gate, before the spend ──────────────────────────────────────────
  const evidence = negativeEvidence(context);
  if (!evidence.sufficient) {
    return NextResponse.json({
      recommendations: [],
      evidence,
      // FALSE, and said plainly: no model call was made, so nothing was
      // charged and there is nothing to retry until the evidence changes.
      generated: false,
    });
  }

  const suggested = await suggestNegatives({
    workspaceId: id,
    settings: {
      objective: pipeline.objective,
      dailyBudget: fromMicros(pipeline.budgetDailyMicros),
      currencyCode: connection?.currencyCode ?? null,
      targetMarket: pipeline.locationCode ? (geoTargetName(pipeline.locationCode) ?? null) : null,
      productCategory: context.niche,
    },
    activeKeywords: context.activeKeywords,
    excluded: context.excluded,
    adGroups: context.adGroups.map((group) => group.name),
    campaignType: context.campaignType,
    businessSummary: context.businessSummary,
    landingPageUrl: context.landingPageUrl,
    productNames: context.productNames,
    adGroupMembership: context.adGroups,
    reservedKeywords: context.reservedKeywords,
    existingNegatives: context.existingNegatives,
    adCopyThemes: context.adCopyThemes,
  });

  if (!suggested.ok) {
    return NextResponse.json(
      { error: suggested.message, code: suggested.code },
      { status: suggested.retryable ? 503 : 400 },
    );
  }

  // ── the firewall, on the model's own output ─────────────────────────────
  //
  // The same function the manual path uses, against the same vocabulary. A
  // suggestion that would block one of this campaign's own keywords, one of the
  // merchant's own products, the store's category, or a negative already
  // stored, is DROPPED — and reported, so the merchant can see what was refused
  // and why rather than wondering where a term went.
  const vocabulary = buildCampaignVocabulary({
    keywords: context.activeKeywords,
    productTitles: context.productNames,
    category: context.niche,
  });

  const groupIdByName = new Map(groups.map((group) => [group.name, group._id]));

  const filtered = filterSelfBlocking(
    dedupeNegatives(
      suggested.value.negatives.map((negative) => ({
        text: negative.keyword,
        matchType: negative.matchType,
        reason: negative.reason,
        level: negative.level,
        adGroupName: negative.adGroupName,
        relatedKeyword: negative.relatedKeyword,
        confidence: negative.confidence,
      })),
    ),
    vocabulary,
    existing,
  );

  const order = { high: 0, medium: 1, low: 2 } as const;

  return NextResponse.json({
    generated: true,
    evidence,
    // ORDERED BY CONFIDENCE, and that is all the confidence does. A `low` row is
    // still listed and still selectable; it is not a threshold, because a
    // model's self-assessment is not a safety mechanism.
    recommendations: filtered.keep
      .slice()
      .sort((a, b) => order[a.confidence] - order[b.confidence])
      .map((negative) => ({
        text: negative.text,
        matchType: negative.matchType,
        level: negative.level,
        // OUR id, resolved from the name the model used — the client posts ids,
        // never names, so a group renamed between generating and approving
        // cannot attach a negative to the wrong one.
        adGroupId: negative.adGroupName ? (groupIdByName.get(negative.adGroupName) ?? null) : null,
        adGroupName: negative.adGroupName,
        reason: negative.reason,
        relatedKeyword: negative.relatedKeyword,
        confidence: negative.confidence,
      })),
    // Shown rather than silently dropped: a merchant who can see that "shopify
    // development" was refused because it is one of their own keywords learns
    // something about the feature, where a shorter list teaches nothing.
    refused: filtered.rejected.map((entry) => ({
      text: entry.text,
      rejection: entry.rejection,
      message: entry.message,
      blockedCount: entry.blockedCount,
      examples: entry.examples,
    })),
    unreadable: suggested.value.unreadable,
    demoted: suggested.value.demoted,
  });
}
