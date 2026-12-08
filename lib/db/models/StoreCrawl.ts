import mongoose, { Schema } from "mongoose";
import {
  NICHE_DERIVATION_VALUES,
  NICHE_SOURCE_VALUES,
  STORE_CRAWL_STATUS_VALUES,
  STORE_CRAWL_TRIGGER_VALUES,
  type NicheDerivation,
  type NicheSource,
  type StoreCrawlStatus,
  type StoreCrawlTrigger,
} from "./enums";
import type {
  StoreCrawlStep,
  StoreExtract,
  StoredSeedContext,
} from "@/lib/store/crawl-state";
import type { CompactCrawlSnapshot } from "@/lib/crawl/types";

// ─────────────────────────────────────────────────────────────────────────────
// ONE CRAWL ATTEMPT, and the reusable store knowledge it produced.
//
// APPEND-ONLY HISTORY. A recrawl always INSERTS a new row; it never edits the
// active one. The pointer that says which row is current lives on
// `store_profiles.activeCrawlId`, and it moves only after a run has fully
// succeeded — so A FAILED RECRAWL LEAVES THE PREVIOUS KNOWLEDGE SERVING every
// feature exactly as before:
//
//     A (active, superseded) ─┐
//     B (active, superseded) ─┼─→ history, never edited
//     C (active) ─────────────┘   ← activeCrawlId points here
//     D (crawling → failed)       ← a failed recrawl. C is still live.
//
// MUTABLE UNTIL "active", FROZEN AFTER. That one rule resolves the tension
// between append-only history and cheap retries: a pre-activation row is a
// work-in-progress attempt rather than history, so a seed-generation failure
// resumes in place instead of costing the merchant another multi-minute crawl.
// Enforced by `isMutable` (lib/store/crawl-state.ts) and refused by
// `updateStoreCrawl` (lib/db/repo/store.ts).
//
// WHY status "active" IS NOT CLEARED WHEN A ROW IS SUPERSEDED. The row is
// frozen, and "active" records that the attempt fully succeeded — not that it is
// current. Adding a "superseded" value would mean editing a frozen history row.
//
// SEED DATA IS EMBEDDED HERE, NOT IN ITS OWN COLLECTION. Seeds are a derivation
// of ONE crawl — they only describe the catalogue that crawl saw. A separate
// collection would need its own activation pointer, and two pointers can
// disagree: "active crawl A, active seeds B" is a state nothing downstream can
// interpret and any partial failure can reach. Embedded, activation is a single
// field write.
//
// ── WHAT IS NOT HERE ──
//
// `seedPool` ARRIVED WITH KEYWORD RESEARCH, exactly as the earlier version of
// this note said it would. It is written by the expansion step and read by
// `lib/store/keyword-pool.ts`, so it is no longer a field nothing writes — which
// was the whole objection: a reader would one day have taken an empty one for
// "this business has no keywords" rather than "nothing has looked yet".
//
// It did NOT gain an entry in `ACTIVATION_REQUIREMENTS`, and that is a considered
// difference from the reference rather than an omission. See the note beside
// `ADVISORY_REQUIREMENTS`.
// ─────────────────────────────────────────────────────────────────────────────

export type { CompactCrawlSnapshot } from "@/lib/crawl/types";

/** Counts and timings, so a history row is readable without parsing the snapshot. */
export interface StoreCrawlMeta {
  pageCount: number;
  productCount: number;
  discoveredUrlCount: number;
  durationMs: number;
  /**
   * The page cap Firecrawl was called with. Recorded so a crawl that HIT the
   * ceiling is distinguishable from a site that simply has fewer pages —
   * otherwise a truncated crawl and a small site look identical in history.
   */
  firecrawlPageLimit: number;
  /** Kept markdown pages, so snapshot compaction is auditable per row. */
  markdownPagesKept?: number;
}

export interface StoreCrawlAttrs {
  _id: string;
  /** FK → workspaces._id. THE tenant key — every query filters on it. */
  workspaceId: string;
  /** FK → store_profiles._id. */
  storeProfileId: string;
  /**
   * The URL as it was crawled. Stored ON THE ROW, not read off the profile or
   * the Workspace, so history stays truthful after either is edited.
   */
  storeUrl: string;
  crawledAt: Date;
  trigger: StoreCrawlTrigger;
  status: StoreCrawlStatus;

  /**
   * Which stage failed. DIAGNOSTIC ONLY — `resumeStepFor` derives the resume
   * position from the DATA present, because a recorded step can disagree with
   * reality (a step that failed after writing its output would be re-run).
   */
  failedStep?: StoreCrawlStep | null;
  /** OUR sentence, shown on the retry notice. Never a provider's error body. */
  error?: string | null;

  /** Store identity read off the crawl. Null fields mean NOT SOURCED. */
  extracted?: StoreExtract | null;

  niche?: string | null;
  nicheSource?: NicheSource | null;
  nicheDerivation?: NicheDerivation | null;

  /**
   * Every seed term the model proposed — the list the merchant CHOOSES from,
   * not the list that gets used.
   *
   * Kept separately from `seeds` on purpose. `seeds` is what later research
   * expands and what `activationReadiness` requires, and it is capped by
   * `SEED_MAX_SELECTED`; the candidate list is deliberately longer than that cap
   * so the merchant has a real choice. Storing both is also what lets the choice
   * survive a reload without re-spending a model call.
   *
   * Absent means NOT SOURCED. A reader falls back to `seeds` as its own
   * candidate list, so a row seeded before this field existed still renders.
   */
  seedCandidates?: string[] | null;
  /** The head terms later research will be built from — the merchant's selection. */
  seeds?: string[] | null;
  /**
   * THE REUSABLE STORE KNOWLEDGE BLOCK. `promptBlock` + `hasContext` are what a
   * keyword classifier, an ad-copy generator and a campaign builder read as
   * their catalogue grounding — computed once here rather than on every click.
   */
  seedContext?: StoredSeedContext | null;

  /**
   * THE STORE'S RESEARCHED KEYWORD POOL — the expansion of `seeds` into real
   * keywords with real metrics, drawn from by every campaign built for this
   * store.
   *
   * IT BELONGS TO THE STORE AND NOT TO ANY ONE CAMPAIGN, which is the whole
   * argument for it living on this row: the research describes the CATALOGUE
   * this crawl saw, so a second campaign for the same store reuses it instead of
   * paying for the same expansion again.
   *
   * `Mixed`, so nothing may assume its shape on the way out —
   * `lib/store/keyword-pool.ts` validates every entry before it becomes a
   * keyword row. That is not defensive habit: these rows flow into `keywords`
   * documents and then into the budget check, so one malformed entry becomes a
   * keyword with an undefined bid that the budget check then averages.
   *
   * ADVISORY, NOT AN ACTIVATION REQUIREMENT. See the note beside
   * `ADVISORY_REQUIREMENTS` in `lib/store/crawl-state.ts` for why this project
   * differs from the reference here — a pool is one of FOUR keyword sources
   * available to a Workspace, so requiring it would strand a merchant who
   * intended to upload a CSV.
   */
  seedPool?: unknown;

  meta?: StoreCrawlMeta | null;
  snapshot?: CompactCrawlSnapshot | null;

  createdAt: Date;
  updatedAt: Date;
}

const storeCrawlSchema = new Schema<StoreCrawlAttrs>({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  storeProfileId: { type: String, required: true, ref: "StoreProfile", index: true },
  storeUrl: { type: String, required: true },
  crawledAt: { type: Date, required: true, default: Date.now },
  trigger: { type: String, enum: STORE_CRAWL_TRIGGER_VALUES, required: true },
  status: {
    type: String,
    enum: STORE_CRAWL_STATUS_VALUES,
    required: true,
    default: "crawling",
  },

  failedStep: { type: String },
  error: { type: String },

  // Mixed, and the shapes are declared as the interfaces above and cast at the
  // repository boundary. Nested sub-schemas would need a migration every time a
  // crawl gains a field, and the reference's own repeated bug —
  // HMR-cached strict models silently DROPPING a newly added path — is worse on
  // a deep sub-schema than on a Mixed one. Every write here goes through
  // `setAndVerify`-style read-back in lib/db/repo/store.ts for that reason.
  extracted: { type: Schema.Types.Mixed },

  niche: { type: String },
  nicheSource: { type: String, enum: NICHE_SOURCE_VALUES },
  nicheDerivation: { type: String, enum: NICHE_DERIVATION_VALUES },

  seedCandidates: { type: [String], default: undefined },
  seeds: { type: [String], default: undefined },
  seedContext: { type: Schema.Types.Mixed },
  seedPool: { type: Schema.Types.Mixed },

  meta: { type: Schema.Types.Mixed },
  snapshot: { type: Schema.Types.Mixed },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

// The read paths, all three tenant-scoped:
//   · this Workspace's history, newest first (the settings card, the prune)
//   · this Workspace's latest attempt for a profile (resume / recrawl)
//
// `{ workspaceId, storeProfileId, crawledAt }` covers both, because a Workspace
// has exactly one profile — the compound form is what keeps it correct if that
// ever stops being true.
storeCrawlSchema.index({ workspaceId: 1, crawledAt: -1 });
storeCrawlSchema.index({ workspaceId: 1, storeProfileId: 1, crawledAt: -1 });

// NO UNIQUE INDEX, deliberately. A recrawl IS a new row (that is the whole
// design), and "at most one mutable attempt" is enforced by
// `findLatestMutableStoreCrawl` reusing the row it finds rather than by a
// partial unique index on a status value — the reference's own recrawl route
// resumes for exactly that reason.

export const StoreCrawl =
  (mongoose.models.StoreCrawl as mongoose.Model<StoreCrawlAttrs>) ||
  mongoose.model<StoreCrawlAttrs>("StoreCrawl", storeCrawlSchema, "store_crawls");
