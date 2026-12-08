import { findWorkspaceAnyState } from "../db/repo/workspaces";
import { findPipeline } from "../db/repo/pipelines";
import { findGoogleConnection } from "../db/repo/connections";
import { listLaunchableKeywords } from "../db/repo/campaign-build";
import { listAdGroupPlan, listNegatives } from "../db/repo/campaign-structure";
import { listAdGroupCopy } from "../db/repo/ad-group-copy";
import { loadStoreContext } from "../store/knowledge";
import type { CrawledPageSnapshot, CrawlSnapshot } from "../crawl/types";
import type { PipelineAdGroupAttrs } from "../db/models";
import { storeLabelFromUrl } from "../keywords/seed-context";
import { groupKeywordsForLaunch } from "../keywords/ad-group-plan";
import { buildCopyContext, type CopyContext } from "./context";
import { scopeContextToAdGroup } from "./ad-group-scope";
import { buildSitelinkCandidates, samePageKey, type SitelinkCandidate } from "./sitelink-candidates";

// ─────────────────────────────────────────────────────────────────────────────
// ASSEMBLING THE COPY CONTEXT FROM WHAT THIS WORKSPACE ALREADY HOLDS.
//
// The I/O half of `context.ts`. Every read is workspace-scoped through an
// existing repository function — there is no query in this file, so the tenant
// clause cannot be forgotten here.
//
// ── NOTHING IS FETCHED ──
//
// Not the site, not the landing page, not Google. The store crawl already ran
// once per Workspace and is reused; that is the whole point of the
// StoreProfile/StoreCrawl split, and a generator that re-crawled on every click
// would break the project's "no third-party call on a page load" rule in the
// most expensive place.
//
// ── THE LANDING PAGE COMES FROM THE CRAWL, NOT FROM A FRESH SCRAPE ──
//
// This is a DELIBERATE difference from `google-adsPilot`, which scrapes
// `landingPageUrl` on every generation. This project has no single-page scrape
// in its crawl layer, and adding one would put a metered third-party call inside
// the generation path for evidence the Workspace has usually already collected.
// So the landing page is looked up in the crawl snapshot by page identity.
//
// WHEN IT IS NOT IN THE SNAPSHOT, IT IS ABSENT — not guessed, not substituted
// with the home page. Every downstream path already treats a missing landing
// page as "not sourced": the sitelink candidates fall back to the site, and the
// grounding check simply has less evidence, which makes it stricter rather than
// wrong. The cost is that a landing page outside the crawl's reach contributes
// no evidence, and that is stated to the merchant rather than hidden.
// ─────────────────────────────────────────────────────────────────────────────

/** What a merchant has to do before copy can be written, and where to do it. */
export type CopyBlockerFix = "crawl_store" | "enable_keywords" | "group_keywords";

export interface CopyBlocker {
  fix: CopyBlockerFix;
  message: string;
}

export interface LoadedCopyContext {
  context: CopyContext;
  candidates: SitelinkCandidate[];
  /** Non-blocking notes about the evidence that was and was not available. */
  notes: string[];
  /**
   * The crawl this context was built from, so a caller narrowing to one ad
   * group can find THAT group's landing page in it without a second read. The
   * same snapshot, never a fresh fetch — see the header.
   */
  snapshot: CrawlSnapshot | null;
}

export type LoadCopyContextResult =
  | { ok: true; loaded: LoadedCopyContext }
  | { ok: false; blockers: CopyBlocker[] };

/**
 * The crawled page that IS this campaign's landing page, or null.
 *
 * Matched on page identity rather than the raw string, so a configured
 * "/services" finds a crawled "/services/".
 */
export function findLandingPageInCrawl(
  landingPageUrl: string | null | undefined,
  pages: readonly CrawledPageSnapshot[],
): { url: string; title: string | null; text: string; links: string[] } | null {
  const key = samePageKey(landingPageUrl);
  if (!key) return null;
  const page = pages.find((candidate) => samePageKey(candidate.url) === key);
  if (!page) return null;
  const text = (page.markdown ?? "").trim();
  const title = (page.title ?? "").trim() || null;
  if (!text && !title) return null;
  return {
    url: page.url,
    title,
    // Same budget the keyword filter uses for page evidence.
    text: [title, text].filter(Boolean).join(". ").slice(0, 4_000),
    links: page.links ?? [],
  };
}

/**
 * Everything the writer may know about this campaign.
 *
 * Refuses rather than generating from nothing: a business whose site has never
 * been read, or a campaign with no enabled keywords, produces a BLOCKER naming
 * what is missing — not an ad written from a URL and a guess. The reference
 * found four of its five stored ad copies had been generated with zero keywords
 * and neither produced an error.
 */
export async function loadCopyContext(
  workspaceId: string,
  pipelineId: string,
): Promise<LoadCopyContextResult> {
  const [workspace, pipeline, store, keywords, adGroups, negatives, connection] = await Promise.all([
    findWorkspaceAnyState(workspaceId),
    findPipeline(workspaceId, pipelineId),
    loadStoreContext(workspaceId),
    listLaunchableKeywords(workspaceId, pipelineId),
    listAdGroupPlan(workspaceId, pipelineId),
    listNegatives(workspaceId, pipelineId),
    findGoogleConnection(workspaceId),
  ]);

  if (!pipeline) return { ok: false, blockers: [] };

  const blockers: CopyBlocker[] = [];
  if (!store) {
    blockers.push({
      fix: "crawl_store",
      message:
        "This workspace's website has not been read yet, so there is nothing to write an ad from. " +
        "Run the store crawl first — copy written without it would be guesswork.",
    });
  }
  if (keywords.length === 0) {
    blockers.push({
      fix: "enable_keywords",
      message:
        "No keywords are enabled for this campaign. Ad copy written without the searches it has to " +
        "match is guesswork, so nothing was generated.",
    });
  }
  if (blockers.length > 0) return { ok: false, blockers };

  const notes: string[] = [];
  const snapshot = store?.snapshot ?? null;
  const landingPage = findLandingPageInCrawl(pipeline.landingPageUrl, snapshot?.pages ?? []);

  if (pipeline.landingPageUrl && !landingPage) {
    notes.push(
      "This campaign's landing page is not in your last crawl, so its own wording could not be used " +
        "as evidence. The copy was written from the rest of your site instead.",
    );
  }

  const context = buildCopyContext({
    businessKind: workspace?.businessKind ?? "unknown",
    campaignType: pipeline.campaignType,
    objective: pipeline.objective,
    storeLabel: storeLabelFromUrl(store?.storeUrl ?? null),
    storeName: store?.storeName ?? null,
    niche: store?.niche ?? null,
    promptBlock: store?.promptBlock ?? null,
    brandTone: store?.brandTone ?? null,
    brandVoice: store?.brandVoice ?? null,
    targetAudience: store?.targetAudience ?? null,
    products: snapshot?.extractedProducts ?? [],
    pages: snapshot?.pages ?? [],
    // The connected account's currency. Absent means UNKNOWN, which suppresses
    // every price rather than guessing a denomination — see `facts.ts`.
    currencyCode: connection?.currencyCode ?? null,
    keywords: keywords.map((row) => ({
      text: row.text,
      funnelStage: row.funnelStage ?? null,
      priorityLabel: row.priorityLabel ?? null,
      adGroupName: row.adGroupName ?? null,
    })),
    adGroups: adGroups.map((group) => ({ name: group.name, finalUrl: group.finalUrl ?? null })),
    negatives: negatives.map((row) => row.text),
    landingPage,
  });

  const candidates = buildSitelinkCandidates({
    baseUrl: store?.storeUrl ?? "",
    snapshot,
    landingPageUrl: pipeline.landingPageUrl ?? null,
    landingPage,
  });

  return { ok: true, loaded: { context, candidates, notes, snapshot } };
}

// ─────────────────────────────────────────────────────────────────────────────
// THE SAME CONTEXT, NARROWED TO ONE AD GROUP.
//
// Everything above runs unchanged — one crawl, one set of facts, one set of
// trust signals — and then `scopeContextToAdGroup` swaps in this group's own
// keywords, its own landing page and what its siblings already say. No second
// evidence pool, no second prompt builder, and still nothing fetched.
// ─────────────────────────────────────────────────────────────────────────────

export interface LoadedAdGroupCopyContext {
  context: CopyContext;
  group: PipelineAdGroupAttrs;
  /** Non-blocking notes, the campaign's plus this group's own. */
  notes: string[];
  /**
   * Every line the OTHER ad groups already use, flat and per field.
   *
   * The same siblings the prompt is shown, handed to the generator separately
   * so they are enforced rather than merely requested — see `prepareDraft`'s
   * `unavailable`. One source, so what the writer is told and what the drafter
   * drops cannot disagree.
   */
  siblingLines: { headlines: string[]; descriptions: string[] };
}

export type LoadAdGroupCopyContextResult =
  | { ok: true; loaded: LoadedAdGroupCopyContext }
  | { ok: false; reason: "group_not_found" }
  | { ok: false; reason: "blocked"; blockers: CopyBlocker[] };

/**
 * Everything the writer may know about ONE ad group.
 *
 * ── THE GROUP'S KEYWORDS COME FROM THE SHARED GROUPING RULE ──
 *
 * `groupKeywordsForLaunch` decides which keyword lands in which ad group, and
 * `assembleLaunchPlan` calls the same function to build the mutate. So the
 * keywords this ad is written for are, by construction, the keywords the ad
 * group will actually contain — rather than a second reading of `adGroupName`
 * that could disagree with what launches.
 *
 * Refuses rather than writing from nothing: an ad group the shared rule puts no
 * keywords in has no searches to answer, and an ad written for it would be
 * guesswork with a group name on top.
 */
export async function loadAdGroupCopyContext(
  workspaceId: string,
  pipelineId: string,
  adGroupId: string,
): Promise<LoadAdGroupCopyContextResult> {
  // THE GROUP FIRST, and scoped — an id from another workspace or another
  // campaign simply is not in this list, so it is never fetched and then
  // compared against something a caller could forget to check.
  const groups = await listAdGroupPlan(workspaceId, pipelineId);
  const group = groups.find((row) => String(row._id) === adGroupId);
  if (!group) return { ok: false, reason: "group_not_found" };

  const base = await loadCopyContext(workspaceId, pipelineId);
  if (!base.ok) return { ok: false, reason: "blocked", blockers: base.blockers };

  const [launchable, siblingCopy] = await Promise.all([
    listLaunchableKeywords(workspaceId, pipelineId),
    listAdGroupCopy(workspaceId, pipelineId),
  ]);

  const buckets = groupKeywordsForLaunch(
    launchable.map((row) => ({
      text: row.text,
      adGroupName: row.adGroupName ?? null,
      funnelStage: row.funnelStage ?? null,
      priorityLabel: row.priorityLabel ?? null,
    })),
  );
  const mine = buckets.find(([name]) => name === group.name)?.[1] ?? [];

  if (mine.length === 0) {
    return {
      ok: false,
      reason: "blocked",
      blockers: [
        {
          fix: "group_keywords",
          message:
            `No enabled keyword belongs to the ad group "${group.name}", so there are no searches ` +
            "for its ad to answer and nothing was written. Assign keywords to it on the keywords " +
            "step, or remove the group.",
        },
      ],
    };
  }

  const notes = [...base.loaded.notes];

  // The group's OWN destination, looked up in the crawl already loaded. Absent
  // when the group has no page of its own, which is not an error: the campaign's
  // landing page block carries through untouched.
  const groupLandingPage = group.finalUrl
    ? findLandingPageInCrawl(group.finalUrl, base.loaded.snapshot?.pages ?? [])
    : null;

  if (group.finalUrl && !groupLandingPage) {
    notes.push(
      `The landing page for "${group.name}" is not in your last crawl, so its own wording could ` +
        "not be used as evidence. This ad group's copy was written from the rest of your site instead.",
    );
  }

  const namesById = new Map(groups.map((row) => [String(row._id), row.name]));
  const siblings = siblingCopy
    .filter((row) => row.adGroupId !== adGroupId)
    .map((row) => ({
      name: namesById.get(String(row.adGroupId)) ?? "Another ad group",
      headlines: row.headlines,
      descriptions: row.descriptions,
    }));

  return {
    ok: true,
    loaded: {
      context: scopeContextToAdGroup(base.loaded.context, {
        groupName: group.name,
        keywords: mine,
        landingPage: groupLandingPage,
        siblings,
      }),
      group,
      notes,
      siblingLines: {
        headlines: siblings.flatMap((sibling) => [...sibling.headlines]),
        descriptions: siblings.flatMap((sibling) => [...sibling.descriptions]),
      },
    },
  };
}
