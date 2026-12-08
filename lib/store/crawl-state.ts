// ─────────────────────────────────────────────────────────────────────────────
// Store crawl state machine — PURE.
//
// No I/O, no clock, no DB, no provider, and no "@/" VALUE imports (jiti, which
// runs `npm test`, does not resolve the alias for values). The only import is
// the shared vocabulary, which is itself dependency-free.
//
// WHY THE ACTIVATION DECISION LIVES HERE AND NOT IN A ROUTE
//
// "Is this crawl good enough to become this Workspace's active one" is the
// single safety property of the whole architecture: activating a half-built
// crawl would silently replace working store knowledge with knowledge that
// produces nothing. It is a decision over DATA, so it belongs in a function
// testable against every partial shape, not inside a route handler where it can
// only be exercised by running a real crawl.
//
// THE ONE RULE THE REST OF THE SYSTEM DEPENDS ON
//
// `store_profiles.activeCrawlId` is written in exactly one place — the end of a
// fully successful run — and only when `canActivate` returns true. Everything
// else (retry, recrawl, partial failure) leaves it alone, which is what makes
// "the previous active crawl survives a failed replacement" true BY
// CONSTRUCTION rather than by care.
// ─────────────────────────────────────────────────────────────────────────────

import {
  BRAND_TONE_VALUES,
  STORE_CRAWL_STATUS_VALUES,
  type BrandTone,
  type NicheDerivation,
  type NicheSource,
  type StoreCrawlStatus,
} from "../domain/vocabulary";

// ── Shapes ───────────────────────────────────────────────────────────────────

/**
 * Store identity read off the crawl. Every field is nullable and `null` means
 * NOT SOURCED — never "this store has none". A missing logo must degrade to
 * nothing, never to a placeholder.
 */
export interface StoreExtract {
  storeName: string | null;
  logoUrl: string | null;
  faviconUrl: string | null;
  ogImageUrl: string | null;
  brandTone: BrandTone | null;
  brandVoice: string | null;
  targetAudience: string | null;
}

/** The niche, and — separately — who said so. */
export interface NicheResolution {
  niche: string;
  source: NicheSource;
  /** Which tier computed it. Null when the merchant supplied it directly. */
  derivation: NicheDerivation | null;
}

/**
 * The reusable seed context — the store knowledge later features read.
 *
 * `promptBlock` is the catalogue grounding a keyword classifier or an ad-copy
 * generator uses; `hasContext` is the refusal flag. Stored as separate fields
 * because they have separate readers, exactly as the reference found.
 */
export interface StoredSeedContext {
  promptBlock: string;
  hasContext: boolean;
  category: string | null;
  categorySource: string | null;
  themes: Array<{ label: string; productCount: number }>;
  exampleSource: string | null;
  /**
   * How many products the prompt block describes.
   *
   * Optional because absent means "not recorded" — a reader reports null rather
   * than 0, which would claim the block describes nothing.
   */
  productsUsed?: number | null;
}

/**
 * A crawl's activation-relevant surface. STRUCTURAL on purpose — it is satisfied
 * by a lean Mongoose document, a `.toObject()` result and a test literal alike,
 * so nothing here needs a live model to exercise.
 */
export interface ActivationCandidate {
  status: StoreCrawlStatus;
  snapshot?: unknown;
  extracted?: Partial<StoreExtract> | null;
  niche?: string | null;
  nicheSource?: NicheSource | null;
  seeds?: string[] | null;
  seedContext?: Partial<StoredSeedContext> | null;
}

// ── Steps ────────────────────────────────────────────────────────────────────

/**
 * The pipeline stages, in order. These are LOGICAL stages, not a one-to-one map
 * onto HTTP endpoints — the crawl endpoint produces both `snapshot` and
 * `extracted`, because branding arrives in the same Firecrawl response as the
 * markdown (it is a FORMAT on the same request, not a second call).
 *
 * ONE STAGE SHORTER THAN THE REFERENCE'S, and the difference is recorded rather
 * than absorbed: `google-adsPilot` has a fifth stage, `expand`, which spends
 * DataForSEO to turn the seeds into a stored keyword pool. That is keyword
 * research, which this project has not built. When it arrives it appends a stage
 * here and a requirement below — see ACTIVATION_REQUIREMENTS.
 */
export const STORE_CRAWL_STEPS = ["crawl", "extract", "niche", "seeds", "expand"] as const;
export type StoreCrawlStep = (typeof STORE_CRAWL_STEPS)[number];

/**
 * What must be present before a crawl may be activated, and which step produces
 * each one. ORDER MATTERS: `resumeStepFor` returns the first unmet requirement,
 * so this array IS the resume order.
 *
 * WHAT IS NOT HERE, AND WHY IT IS NOT AN OVERSIGHT. The reference carries a
 * fifth entry, `seedPool` (produced by its `expand` step), and this project does
 * not — because nothing in it writes or reads a keyword pool yet. Requiring a
 * field no code path can produce would make EVERY crawl un-activatable and every
 * Workspace permanently stuck at a step with no control, which is the exact
 * failure the reference hit with `extracted` and had to undo (its 2026-08-27
 * entry). The requirement is added WITH the step that produces it.
 */
export const ACTIVATION_REQUIREMENTS = [
  { key: "snapshot", step: "crawl" },
  { key: "niche", step: "niche" },
  { key: "seeds", step: "seeds" },
  { key: "seedContext", step: "seeds" },
] as const;

/**
 * `extracted` (branding) is ADVISORY, never blocking — the reference's own
 * measured conclusion, adopted here rather than rediscovered.
 *
 * Firecrawl derives `branding` with a model and simply omits it for some sites.
 * The reference test-crawled live:
 *
 *     https://thefabcode.com/                  20 pages, 50 items, branding ABSENT
 *     https://shopifyexpert.thefabcode.com/     1 page,   0 items, branding ABSENT
 *
 * With `extracted` required, both produce `resumeStep: "extract"` — and there is
 * no UI control for that step, because there is nothing a user could do. The
 * store could never be activated and re-reading it produced the same null every
 * time: a permanent loop with nothing to click.
 *
 * So BRANDING IS NICE-TO-HAVE, NOT LOAD-BEARING. Every field it feeds is
 * optional and null-safe, while the things later features genuinely cannot work
 * without (the page snapshot, the niche, the seeds, the seed context) are all
 * still required. It stays registered here so a missing brand identity is
 * REPORTED rather than silently accepted.
 */
export const ADVISORY_REQUIREMENTS = [
  { key: "extracted", step: "extract" },
  // ── `seedPool`, and WHY IT IS ADVISORY HERE AND BLOCKING IN THE REFERENCE ──
  //
  // The reference requires a keyword pool before a store may be activated,
  // because in that product the pool is the ONLY keyword source — a store
  // without one has nothing to build a campaign from, so activating it would
  // strand the user one screen later with no explanation.
  //
  // Here it is one of FOUR sources. A Workspace can build a perfectly good
  // campaign from a Keyword Planner CSV, from a pasted list, or from a
  // per-campaign generated set, and a merchant who intends to upload their own
  // export should not be blocked at store setup waiting for research they will
  // never use. Requiring it would be the `extracted` mistake in a new hat:
  // a requirement whose absence the user cannot act on.
  //
  // Registered so a store with no pool is REPORTED — the keywords screen says
  // the pool is empty and offers to build it — rather than silently offering a
  // "your store's keywords" source that would return nothing.
  { key: "seedPool", step: "expand" },
] as const;

/** True when the crawl produced no brand identity. Reported, never blocking. */
export function storeExtractIsMissing(candidate: ActivationCandidate): boolean {
  return !(candidate.extracted != null && typeof candidate.extracted === "object");
}

export type ActivationRequirement = (typeof ACTIVATION_REQUIREMENTS)[number]["key"];

// ── Document size budget ─────────────────────────────────────────────────────

/** MongoDB's hard per-document ceiling. Not a tunable — it is the server's limit. */
export const MONGO_DOC_LIMIT_BYTES = 16_777_216;

/**
 * The size a StoreCrawl row is allowed to reach, at a quarter of Mongo's ceiling.
 *
 * Not a guess at a comfortable number. The reference measured a raw DataForSEO
 * 5-seed payload at 19.4 MB across 5,389 items, which EXCEEDS the 16 MB document
 * limit outright — a row holding raw provider output could not be inserted at
 * all. A compacted snapshot for a 20-page site is three orders of magnitude
 * under this bar, so the budget exists to catch a REGRESSION — someone storing
 * raw provider output on this row — while it is still cheap to notice, rather
 * than to police normal writes.
 */
export const STORE_CRAWL_DOC_SOFT_LIMIT_BYTES = 4_000_000;

/**
 * Byte length of a document once serialised. `TextEncoder` rather than
 * `Buffer.byteLength` so this module stays usable from a client bundle if a
 * component ever needs `isCompleteActiveCrawl`.
 */
export function estimateDocBytes(doc: unknown): number {
  return new TextEncoder().encode(JSON.stringify(doc ?? null)).length;
}

export interface DocBudgetVerdict {
  ok: boolean;
  bytes: number;
  limit: number;
  /** Present when `ok` is false — states the size and the limit it broke. */
  reason: string | null;
}

export function checkDocBudget(
  doc: unknown,
  limit: number = STORE_CRAWL_DOC_SOFT_LIMIT_BYTES,
): DocBudgetVerdict {
  const bytes = estimateDocBytes(doc);
  if (bytes <= limit) return { ok: true, bytes, limit, reason: null };
  return {
    ok: false,
    bytes,
    limit,
    reason:
      `Document is ${bytes.toLocaleString()} bytes, over the ${limit.toLocaleString()}-byte ` +
      `budget (MongoDB's hard limit is ${MONGO_DOC_LIMIT_BYTES.toLocaleString()}). ` +
      `Store a compacted representation, never raw provider output.`,
  };
}

// ── Seed selection ───────────────────────────────────────────────────────────

/**
 * Seed candidates the model is asked for.
 *
 * FIFTEEN, and the number is a product choice rather than a research one:
 * generating more candidates than will be researched is the whole point, because
 * the merchant knows which of their product lines they want to advertise first
 * and the model does not. Fifteen gives a real choice while staying ONE model
 * call and a short list a person can read at a glance.
 */
export const SEED_CANDIDATE_COUNT = 15;

/** How many candidates are selected when the list first appears. */
export const SEED_DEFAULT_SELECTED = 10;

/**
 * The most seeds a merchant may pick.
 *
 * Its own constant rather than a reused research cap, because the two answer
 * different questions: how many a research API can expand in one run, versus how
 * many a person is allowed to choose. When keyword research arrives, THAT cap is
 * its own constant in its own module and this one does not move to match it.
 */
export const SEED_MAX_SELECTED = 10;

/**
 * The fewest seeds worth storing.
 *
 * FIVE, and it SOFTENS to the number of candidates when fewer were generated — a
 * business with three service lines must not be blocked by a floor written for
 * one with ten. `effectiveMinSelected` is the ONE place that resolves it, so a
 * route's refusal and the UI's hint cannot disagree about what the floor is.
 */
export const SEED_MIN_SELECTED = 5;

export function effectiveMinSelected(candidateCount: number): number {
  return Math.max(1, Math.min(SEED_MIN_SELECTED, candidateCount));
}

/**
 * The candidates selected by default: the FIRST `SEED_DEFAULT_SELECTED`, in the
 * order the model returned them.
 *
 * That order is not arbitrary and is NOT re-sorted here. The seed prompt asks for
 * the widest spread of product lines "starting with the largest", so model order
 * IS a priority order over the merchant's own themes. Re-ranking it by anything
 * computable locally — length, alphabetical, word count — would replace a reading
 * of the catalogue with a property of the string.
 */
export function defaultSelectedSeeds(
  candidates: readonly string[],
  max: number = SEED_DEFAULT_SELECTED,
): string[] {
  return candidates.slice(0, Math.max(0, max));
}

export type SeedSelectionOutcome =
  | { ok: true; seeds: string[] }
  | { ok: false; reason: string };

/**
 * Validates a merchant's seed choice against the candidates they were shown.
 *
 * FOUR REFUSALS, each for a concrete failure it prevents:
 *
 *   • empty — `seeds` is a hard activation requirement, and saving an empty set
 *     would take a crawl that was ready back to un-activatable with no
 *     explanation.
 *   • more than `max` — a bound on how much later research one selection can
 *     commit a Workspace to.
 *   • not among the candidates — the alternative is accepting arbitrary strings
 *     from the client, which is how an unresearchably narrow term ("god wall art
 *     frames" returned exactly 1 idea, measured by the reference) gets into a
 *     Workspace's permanent knowledge without passing the seed prompt's rules.
 *   • duplicates — DEDUPED rather than refused, because two ticks of the same
 *     value is not a mistake worth an error message. Case-insensitive.
 *
 * Order follows the CANDIDATE list, not the order the client sent, so the stored
 * seeds read the same way as the list the merchant chose from.
 */
export function resolveSeedSelection(
  requested: readonly unknown[],
  candidates: readonly string[],
  max: number = SEED_MAX_SELECTED,
): SeedSelectionOutcome {
  const byKey = new Map(candidates.map((c) => [c.trim().toLowerCase(), c]));

  const chosen = new Set<string>();
  const unknown: string[] = [];
  for (const item of requested) {
    if (typeof item !== "string") continue;
    const key = item.replace(/\s+/g, " ").trim().toLowerCase();
    if (!key) continue;
    const match = byKey.get(key);
    if (!match) {
      unknown.push(item.trim());
      continue;
    }
    chosen.add(match);
  }

  if (unknown.length > 0) {
    return {
      ok: false,
      reason: `These are not among the suggested seed terms: ${unknown.join(", ")}. Pick from the list, or work out the seed terms again.`,
    };
  }
  const min = effectiveMinSelected(candidates.length);
  if (chosen.size < min) {
    return {
      ok: false,
      reason:
        min === 1
          ? "Pick at least one seed term — keyword research needs something to expand."
          : `Pick at least ${min} seed terms. Each one covers a different part of what this business sells, and the ones you leave out get no keywords at all.`,
    };
  }
  if (chosen.size > max) {
    return {
      ok: false,
      reason: `Pick at most ${max} seed terms. Each one is researched separately, and more than ${max} does not finish in time.`,
    };
  }

  return { ok: true, seeds: candidates.filter((c) => chosen.has(c)) };
}

// ── Normalisation ────────────────────────────────────────────────────────────

/** Trimmed, or null. Empty and whitespace-only strings are NOT SOURCED. */
export function cleanOptional(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * A brand tone the closed union recognises, or null.
 *
 * Anything unrecognised becomes null rather than being coerced or stored raw:
 * the value is rendered to the user, and an unrecognised string there is worse
 * than an absent one. Keeping this on the WRITER'S side is also what makes the
 * Mongoose enum on `brandTone` safe — it can then only fire on a writer bug.
 */
export function normalizeBrandTone(value: unknown): BrandTone | null {
  const cleaned = cleanOptional(value)?.toLowerCase();
  if (!cleaned) return null;
  return (BRAND_TONE_VALUES as readonly string[]).includes(cleaned)
    ? (cleaned as BrandTone)
    : null;
}

/** Whether a value is one of the five known lifecycle states. */
export function isStoreCrawlStatus(value: unknown): value is StoreCrawlStatus {
  return (
    typeof value === "string" &&
    (STORE_CRAWL_STATUS_VALUES as readonly string[]).includes(value)
  );
}

// ── The state machine ────────────────────────────────────────────────────────

/**
 * Whether a row may still be written to.
 *
 * MUTABLE UNTIL "active", FROZEN AFTER. This is what resolves the tension
 * between "history is append-only" and "a retry must not repeat a successful
 * multi-minute crawl": a pre-activation row is a work-in-progress attempt, not
 * history.
 */
export function isMutable(status: StoreCrawlStatus): boolean {
  return status !== "active";
}

function hasRequirement(
  candidate: ActivationCandidate,
  key: ActivationRequirement,
): boolean {
  switch (key) {
    case "snapshot":
      return candidate.snapshot != null;
    case "niche":
      // BOTH HALVES, deliberately. A niche with no recorded source is exactly the
      // state that lets a derived value be rendered as merchant-stated.
      return cleanOptional(candidate.niche) !== null && candidate.nicheSource != null;
    case "seeds":
      return Array.isArray(candidate.seeds) && candidate.seeds.length > 0;
    case "seedContext":
      // `hasContext: false` is a REFUSAL, not a value — the context builder
      // returns it when a business has neither a category nor a single product.
      // Activating on it would move that refusal from setup (where it can be
      // acted on) to every future campaign.
      return (
        candidate.seedContext != null &&
        candidate.seedContext.hasContext === true &&
        cleanOptional(candidate.seedContext.promptBlock) !== null
      );
  }
}

export interface ActivationReadiness {
  ready: boolean;
  /** Unmet requirements, in ACTIVATION_REQUIREMENTS order. */
  missing: ActivationRequirement[];
  /** The step that would produce the first missing requirement, or null. */
  resumeStep: StoreCrawlStep | null;
  /** Human-readable, for a retry screen and for a refused activation. */
  reason: string | null;
}

/**
 * What this crawl still needs before it can become the Workspace's active one.
 *
 * Derived from the DATA, not from `status` or `failedStep`. Those are recorded
 * for diagnostics and CAN DISAGREE WITH REALITY — a step that failed after
 * writing its output would otherwise be re-run, and a status set optimistically
 * would let an incomplete row through. What is actually present is the only
 * trustworthy answer.
 */
export function activationReadiness(candidate: ActivationCandidate): ActivationReadiness {
  const missing = ACTIVATION_REQUIREMENTS.filter(
    (r) => !hasRequirement(candidate, r.key),
  ).map((r) => r.key);

  if (missing.length === 0) {
    return { ready: true, missing: [], resumeStep: null, reason: null };
  }

  const first = ACTIVATION_REQUIREMENTS.find((r) => r.key === missing[0])!;
  return {
    ready: false,
    missing,
    resumeStep: first.step,
    reason: `Not activatable — missing ${missing.join(", ")}. Resume at the "${first.step}" step.`,
  };
}

/**
 * Whether the activation pointer may be moved to this crawl.
 *
 * Requires the "seeded" status ON TOP OF the data being complete. The two are
 * not redundant: the data check says the row holds everything, and the status
 * says the run that produced it reached its end rather than being abandoned
 * mid-write. A row already "active" returns false — activating twice is a no-op
 * a caller should not silently perform.
 */
export function canActivate(candidate: ActivationCandidate): boolean {
  return candidate.status === "seeded" && activationReadiness(candidate).ready;
}

/**
 * Whether a crawl the profile points at is a valid, complete active crawl.
 *
 * `activeCrawlId != null` ALONE IS NOT ENOUGH — a pointer can be stale (its row
 * removed by a cascade or a retention prune) or point at a row that never
 * finished, and treating either as usable store knowledge would hand a later
 * feature a snapshot with nothing in it.
 */
export function isCompleteActiveCrawl(
  candidate: ActivationCandidate | null | undefined,
): boolean {
  if (!candidate) return false;
  return candidate.status === "active" && activationReadiness(candidate).ready;
}

/**
 * Where a retry should pick up, or null when there is nothing left to do.
 *
 * "crawling" restarts at the beginning regardless of what is present: a crawl
 * interrupted mid-flight has no resumable position inside Firecrawl's job, so
 * the honest answer is to run it again.
 */
export function resumeStepFor(candidate: ActivationCandidate): StoreCrawlStep | null {
  if (candidate.status === "active") return null;
  if (candidate.status === "crawling") return "crawl";
  return activationReadiness(candidate).resumeStep;
}

/**
 * The status a row should carry, given WHAT IT NOW HOLDS rather than what the
 * caller thinks it finished.
 *
 * Derived and never passed in: a caller that could set `status` could mark an
 * incomplete row "seeded" and make it activatable.
 */
export function statusAfterWrite(
  current: StoreCrawlStatus,
  candidate: ActivationCandidate,
): StoreCrawlStatus {
  if (activationReadiness({ ...candidate, status: "seeded" }).ready) return "seeded";
  if (current === "crawling" && candidate.snapshot == null) return "crawling";
  // Anything past the crawl itself, still incomplete: the crawl landed and the
  // derivation has not finished.
  return "crawled";
}
