import {
  findLatestMutableStoreCrawl,
  findStoreCrawl,
  findStoreProfile,
  listStoreCrawls,
} from "../db/repo/store";
import type { StoreCrawlAttrs, StoreProfileAttrs } from "../db/models";
import {
  isCompleteActiveCrawl,
  resumeStepFor,
  storeExtractIsMissing,
  type ActivationCandidate,
} from "./crawl-state";
import { toCrawlSnapshot } from "../crawl/extract";
import type { CompactCrawlSnapshot, CrawlSnapshot } from "../crawl/types";

// ─────────────────────────────────────────────────────────────────────────────
// READING a Workspace's store knowledge, and the ONE serializer that shapes it
// for a response.
//
// This module writes nothing. Every write is in `lib/db/repo/store.ts`, which is
// also the only place the activation pointer moves — so a page or a route can
// call anything here on a page load without spending a provider call or
// changing state.
//
// WHY `loadStoreKnowledge` IS THE ONLY WAY TO READ THE ACTIVE CRAWL
//
// `activeCrawlId != null` is NOT taken as proof of anything. The pointer is
// resolved and the row behind it is checked with `isCompleteActiveCrawl`,
// because a STALE pointer (its row removed by a retention prune) or an
// UNFINISHED one would otherwise read as working store knowledge and hand a
// later feature a snapshot with nothing in it. `activeCrawlIssue` names WHICH of
// those three situations it is, rather than flattening them into one null.
// ─────────────────────────────────────────────────────────────────────────────

export interface StoreKnowledge {
  profile: StoreProfileAttrs;
  /** Present ONLY when the pointer resolves to a valid, complete active crawl. */
  activeCrawl: StoreCrawlAttrs | null;
  /**
   * Why `activeCrawl` is null, when it is. Distinguishes "no pointer" from
   * "pointer resolves to nothing" from "pointer resolves to an unfinished row" —
   * three different situations, and only the middle one is a fault.
   */
  activeCrawlIssue: "none_set" | "unresolved" | "incomplete" | null;
}

export async function loadStoreKnowledge(
  workspaceId: string,
): Promise<StoreKnowledge | null> {
  const profile = await findStoreProfile(workspaceId);
  if (!profile) return null;

  if (!profile.activeCrawlId) {
    return { profile, activeCrawl: null, activeCrawlIssue: "none_set" };
  }

  const crawl = await findStoreCrawl(workspaceId, profile.activeCrawlId);
  if (!crawl) return { profile, activeCrawl: null, activeCrawlIssue: "unresolved" };
  if (!isCompleteActiveCrawl(crawl as ActivationCandidate)) {
    return { profile, activeCrawl: null, activeCrawlIssue: "incomplete" };
  }

  return { profile, activeCrawl: crawl, activeCrawlIssue: null };
}

/** Whether this Workspace has usable store knowledge. */
export async function hasStoreKnowledge(workspaceId: string): Promise<boolean> {
  const knowledge = await loadStoreKnowledge(workspaceId);
  return knowledge?.activeCrawl != null;
}

/**
 * THE STORE KNOWLEDGE OTHER FEATURES READ.
 *
 * Keyword research, ad copy and campaign building all want the same four things
 * and should not each resolve the activation pointer, widen the snapshot and
 * decide what a null means. This is that one reader, and it is deliberately a
 * narrow shape rather than the whole crawl row: a consumer handed the row would
 * be handed `status`, `failedStep` and `trigger` too, none of which is a fact
 * about the business.
 *
 * Returns null when there is no usable knowledge — NOT an empty object. "This
 * business has not been read yet" and "this business was read and sells nothing"
 * are different, and a caller must be able to tell them apart to refuse rather
 * than to generate from nothing.
 */
export interface StoreContext {
  storeUrl: string;
  storeName: string | null;
  niche: string;
  /** The reusable catalogue grounding block. Non-empty by construction. */
  promptBlock: string;
  /** The head terms keyword research expands. Non-empty by construction. */
  seeds: string[];
  /** Pages, products and discovered URLs, widened from storage. */
  snapshot: CrawlSnapshot | null;
  brandTone: string | null;
  brandVoice: string | null;
  targetAudience: string | null;
  crawledAt: Date | null;
  /** True when the crawl produced no brand identity. Reported, never blocking. */
  brandIdentityMissing: boolean;
}

export async function loadStoreContext(
  workspaceId: string,
): Promise<StoreContext | null> {
  const knowledge = await loadStoreKnowledge(workspaceId);
  const crawl = knowledge?.activeCrawl;
  if (!knowledge || !crawl) return null;

  // Guaranteed non-null by `isCompleteActiveCrawl`, which is what
  // `loadStoreKnowledge` already checked — the fallbacks exist to satisfy the
  // type, not to paper over a missing value.
  const niche = crawl.niche ?? "";
  const promptBlock = crawl.seedContext?.promptBlock ?? "";
  if (niche.length === 0 || promptBlock.length === 0) return null;

  const compact = (crawl.snapshot ?? null) as CompactCrawlSnapshot | null;

  return {
    storeUrl: crawl.storeUrl,
    storeName: crawl.extracted?.storeName ?? null,
    niche,
    promptBlock,
    seeds: crawl.seeds ?? [],
    snapshot: compact ? toCrawlSnapshot(compact) : null,
    brandTone: crawl.extracted?.brandTone ?? null,
    brandVoice: crawl.extracted?.brandVoice ?? null,
    targetAudience: crawl.extracted?.targetAudience ?? null,
    crawledAt: crawl.crawledAt ?? null,
    brandIdentityMissing: storeExtractIsMissing(crawl as ActivationCandidate),
  };
}

// ── The response shape ───────────────────────────────────────────────────────

/**
 * A history row.
 *
 * Carries NO snapshot and NO seed context — a list needs counts, not a
 * megabyte of page markdown per row.
 */
export interface PublicStoreCrawlRow {
  id: string;
  /**
   * ISO 8601, NOT a `Date`.
   *
   * This shape crosses the wire and is ALSO passed straight to the panel as a
   * prop by the settings page. `NextResponse.json` would stringify a `Date`
   * anyway, so a `Date` here would make the two paths carry different types for
   * the same field while both appearing to work — and the client would be typed
   * against whichever one its author happened to look at.
   */
  crawledAt: string;
  trigger: string;
  status: string;
  /**
   * Whether this is the row the activation pointer names.
   *
   * `status: "active"` is KEPT on a superseded row (it is frozen, and the status
   * records that its own attempt fully succeeded), so the pointer — not the
   * status — is what says which one is current.
   */
  isCurrent: boolean;
  failedStep: string | null;
  error: string | null;
  niche: string | null;
  seedCount: number;
  pageCount: number | null;
  productCount: number | null;
  durationMs: number | null;
}

export function toPublicStoreCrawlRow(
  crawl: StoreCrawlAttrs,
  activeCrawlId: string | null,
): PublicStoreCrawlRow {
  return {
    id: crawl._id,
    crawledAt: crawl.crawledAt.toISOString(),
    trigger: crawl.trigger,
    status: crawl.status,
    isCurrent: crawl._id === activeCrawlId,
    failedStep: crawl.failedStep ?? null,
    error: crawl.error ?? null,
    niche: crawl.niche ?? null,
    seedCount: crawl.seeds?.length ?? 0,
    pageCount: crawl.meta?.pageCount ?? null,
    productCount: crawl.meta?.productCount ?? null,
    durationMs: crawl.meta?.durationMs ?? null,
  };
}

export interface PublicStoreKnowledge {
  profile: {
    id: string;
    storeUrl: string;
    storeName: string | null;
    logoUrl: string | null;
    faviconUrl: string | null;
    ogImageUrl: string | null;
    niche: string | null;
    nicheSource: string | null;
    nicheDerivation: string | null;
    brandTone: string | null;
    brandVoice: string | null;
    targetAudience: string | null;
    /** ISO 8601 — see `PublicStoreCrawlRow.crawledAt`. */
    crawledAt: string | null;
    activeCrawlIssue: string | null;
  } | null;
  /** What is LIVE — what every later feature reads right now. */
  active: {
    id: string;
    /** ISO 8601 — see `PublicStoreCrawlRow.crawledAt`. */
    crawledAt: string;
    seeds: string[];
    pageCount: number | null;
    productCount: number | null;
    discoveredUrlCount: number | null;
    promptBlockChars: number;
    productsUsed: number | null;
    brandIdentityMissing: boolean;
  } | null;
  /**
   * An attempt in flight or stalled, and where a retry would pick up.
   *
   * PRESENT ALONGSIDE `active`, and that is the whole point: during a recrawl
   * both exist, and a failed recrawl leaves both — the previous knowledge still
   * serving, the failed attempt still resumable.
   */
  pending: {
    id: string;
    status: string;
    failedStep: string | null;
    error: string | null;
    resumeStep: string | null;
    hasSnapshot: boolean;
    niche: string | null;
    seedCandidates: string[];
    seeds: string[];
  } | null;
  history: PublicStoreCrawlRow[];
  /** The Workspace's own declared address, so a divergence is visible. */
  websiteUrl: string;
  /**
   * The Workspace's stored business-type hint, echoed for display.
   *
   * ECHOED, NOT DERIVED HERE. It is re-derived in exactly one place — the
   * activate route, from the crawl it has just made live — because that is the
   * only moment new evidence exists. Recomputing it on a read would let a
   * settings page and an activation disagree about the same business.
   *
   * It NEVER GATES ANYTHING (spec §1); it is a hint for copy vocabulary.
   */
  businessKind: string;
  /**
   * True when the Workspace's website has been edited since the live knowledge
   * was read. Reported rather than acted on: re-crawling on a URL edit would
   * spend a merchant's allowance without being asked.
   */
  websiteUrlChanged: boolean;
}

/**
 * The one assembler for the store-knowledge response. Read-only.
 *
 * Reads the profile, the resolved active crawl, the latest MUTABLE crawl and the
 * history in that order. Four index-only queries, all workspace-scoped, no
 * provider call — safe on a page load, which is what makes it correct for a
 * settings screen (§3.6.5's rule that a page load never spends).
 */
export async function loadPublicStoreKnowledge(
  workspaceId: string,
  websiteUrl: string,
  businessKind: string,
): Promise<PublicStoreKnowledge> {
  const knowledge = await loadStoreKnowledge(workspaceId);

  if (!knowledge) {
    return {
      profile: null,
      active: null,
      pending: null,
      history: [],
      websiteUrl,
      businessKind,
      websiteUrlChanged: false,
    };
  }

  const { profile, activeCrawl, activeCrawlIssue } = knowledge;
  const pending = await findLatestMutableStoreCrawl(workspaceId);
  const history = await listStoreCrawls(workspaceId);

  return {
    profile: {
      id: profile._id,
      storeUrl: profile.storeUrl,
      storeName: profile.storeName ?? null,
      logoUrl: profile.logoUrl ?? null,
      faviconUrl: profile.faviconUrl ?? null,
      ogImageUrl: profile.ogImageUrl ?? null,
      niche: profile.niche ?? null,
      nicheSource: profile.nicheSource ?? null,
      nicheDerivation: profile.nicheDerivation ?? null,
      brandTone: profile.brandTone ?? null,
      brandVoice: profile.brandVoice ?? null,
      targetAudience: profile.targetAudience ?? null,
      crawledAt: profile.crawledAt?.toISOString() ?? null,
      activeCrawlIssue,
    },
    active: activeCrawl
      ? {
          id: activeCrawl._id,
          crawledAt: activeCrawl.crawledAt.toISOString(),
          seeds: activeCrawl.seeds ?? [],
          pageCount: activeCrawl.meta?.pageCount ?? null,
          productCount: activeCrawl.meta?.productCount ?? null,
          discoveredUrlCount: activeCrawl.meta?.discoveredUrlCount ?? null,
          promptBlockChars: activeCrawl.seedContext?.promptBlock?.length ?? 0,
          productsUsed: activeCrawl.seedContext?.productsUsed ?? null,
          brandIdentityMissing: storeExtractIsMissing(activeCrawl as ActivationCandidate),
        }
      : null,
    pending: pending
      ? {
          id: pending._id,
          status: pending.status,
          failedStep: pending.failedStep ?? null,
          error: pending.error ?? null,
          resumeStep: resumeStepFor(pending as ActivationCandidate),
          hasSnapshot: pending.snapshot != null,
          niche: pending.niche ?? null,
          seedCandidates: pending.seedCandidates ?? pending.seeds ?? [],
          seeds: pending.seeds ?? [],
        }
      : null,
    history: history.map((c) => toPublicStoreCrawlRow(c, profile.activeCrawlId ?? null)),
    websiteUrl,
    businessKind,
    // Compared on the stored ORIGIN, which is what `ensureStoreProfile` records.
    websiteUrlChanged:
      activeCrawl != null && originOf(activeCrawl.storeUrl) !== originOf(websiteUrl),
  };
}

/** The origin, or the raw string when it is not a parseable URL. */
function originOf(raw: string): string {
  try {
    return new URL(raw).origin;
  } catch {
    return raw;
  }
}

// ── The in-flight crawl a setup step writes to ───────────────────────────────

export type WorkingCrawlTarget =
  | { ok: true; profile: StoreProfileAttrs; crawl: StoreCrawlAttrs }
  | { ok: false; status: 404 | 409; error: string };

/**
 * The crawl row a step route (niche, seeds, activate) may write to.
 *
 * Every step needs the SAME refusals, and duplicating them per route is how they
 * drift:
 *
 *   • a Workspace with no store profile is told to read its website first;
 *   • an ACTIVE crawl is NEVER handed back, because it is frozen. This is what
 *     makes "a recrawl never touches the live knowledge" true by construction
 *     rather than by each route remembering to check — and it holds for a
 *     SUPERSEDED row too, which also carries status "active".
 *
 * DELIBERATELY NOT GATED ON "already set up". A recrawl is a fully-configured
 * Workspace starting a NEW attempt, and refusing it here would force a second
 * copy of every step. Instead the refusal is narrowed to its real meaning: a
 * configured Workspace with nothing in progress has nothing for these routes to
 * write to, and is pointed at Recrawl, which is the thing that creates an
 * attempt.
 *
 * READ-ONLY, like everything else in this module — it resolves a target and the
 * caller does the writing through the repository.
 */
export async function loadWorkingCrawl(
  workspaceId: string,
): Promise<WorkingCrawlTarget> {
  const profile = await findStoreProfile(workspaceId);
  if (!profile) {
    return {
      ok: false,
      status: 404,
      error: "Start by reading this business's website.",
    };
  }

  const crawl = await findLatestMutableStoreCrawl(workspaceId);
  if (!crawl) {
    const configured = await hasStoreKnowledge(workspaceId);
    return configured
      ? {
          ok: false,
          status: 409,
          error:
            'This business\'s website has already been read. Use "Recrawl store" to read ' +
            "it again — the current information stays live until the new read succeeds.",
        }
      : { ok: false, status: 404, error: "Start by reading this business's website." };
  }

  return { ok: true, profile, crawl };
}
