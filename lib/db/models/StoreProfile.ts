import mongoose, { Schema } from "mongoose";
import {
  BRAND_TONE_VALUES,
  NICHE_DERIVATION_VALUES,
  NICHE_SOURCE_VALUES,
  type BrandTone,
  type NicheDerivation,
  type NicheSource,
} from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// ONE WORKSPACE'S STORE KNOWLEDGE. Read once, reused by every feature built for
// that business.
//
// WHY THIS IS ITS OWN COLLECTION AND NOT A `Pipeline` FIELD
//
// A logo, a niche, a brand tone and a seed set are properties of THE BUSINESS,
// not of any one campaign. Holding them on a pipeline means every new campaign
// for the same business re-crawls the same site and re-derives the same seeds
// from scratch — a second Firecrawl job, a second model call and a second round
// of keyword research for an answer a sibling pipeline computed minutes earlier.
// The reference paid that cost before splitting these out, and it is the reason
// this collection exists.
//
// ── THE KEY IS `workspaceId`, AND IT IS UNIQUE ──
//
// The reference keys on `{ userId, storeUrl }` and explains at length why a bare
// `storeUrl` key would be a cross-tenant read the moment a second merchant
// exists. In this project the tenant boundary is the WORKSPACE, not the user —
// one user owns several businesses — so `{ userId, storeUrl }` would be wrong in
// both directions: two Workspaces of the same owner pointed at the same site
// would collide on one profile and share their knowledge, which is exactly the
// cross-workspace leak §3.0 invariant 5 forbids.
//
// So: ONE PROFILE PER WORKSPACE, unique-indexed. A Workspace IS one business
// (CLAUDE.md, "A Workspace is one business: its own website..."), so "which
// store" is never a question that needs asking inside one.
//
// `storeUrl` is still stored HERE rather than only read off the Workspace,
// because the Workspace's `websiteUrl` is editable and this records the address
// the knowledge actually describes. When they diverge, a recrawl is what
// reconciles them — see `ensureStoreProfile`.
//
// NOT PART OF ANY PIPELINE CASCADE. Deleting a campaign must not delete the
// store knowledge its siblings rely on. It IS part of the workspace cascade —
// see lib/db/cascade.ts.
// ─────────────────────────────────────────────────────────────────────────────

export interface StoreProfileAttrs {
  _id: string;
  /** FK → workspaces._id. THE tenant key. Unique: one profile per Workspace. */
  workspaceId: string;
  /** The address the active knowledge describes, e.g. "https://example.com". */
  storeUrl: string;

  /**
   * Store identity, read off the crawl. EVERY ONE OF THESE MAY BE ABSENT, and
   * absent means NOT SOURCED — never "this business has none". A missing logo
   * must degrade to nothing rather than to a placeholder image; that is the same
   * "derive from real data or return null" rule the rest of this project runs on.
   */
  storeName?: string | null;
  logoUrl?: string | null;
  faviconUrl?: string | null;
  ogImageUrl?: string | null;

  /** What the business sells. See `nicheSource` for WHO said so. */
  niche?: string | null;
  /**
   * WHO the niche came from — "merchant", "derived", or "user_confirmed".
   *
   * Stored BESIDE the value rather than inferred, because this project draws
   * that distinction visibly ("two voices, never mixed") and a derived niche
   * rendered as merchant-stated is precisely the failure that rule exists to
   * prevent. A niche with no source does not count as resolved — see
   * `activationReadiness` in lib/store/crawl-state.ts.
   */
  nicheSource?: NicheSource | null;
  /** WHICH tier derived it. Null when a human supplied it directly. */
  nicheDerivation?: NicheDerivation | null;

  brandTone?: BrandTone | null;
  brandVoice?: string | null;
  targetAudience?: string | null;

  /**
   * THE SINGLE SOURCE OF TRUTH for which crawl is current.
   *
   * Written in exactly one place — `activateStoreCrawl`, at the end of a fully
   * successful run, and only when `canActivate` returns true. Every other path
   * (retry, recrawl, partial failure) leaves it alone, which is what makes "the
   * previous active crawl survives a failed replacement" true BY CONSTRUCTION
   * rather than by care.
   *
   * A READER MUST NOT TREAT A NON-NULL VALUE AS PROOF OF ANYTHING: the row it
   * points at can be missing (removed by a retention prune) or unfinished.
   * Resolve it and check `isCompleteActiveCrawl` — see `loadStoreKnowledge`.
   */
  activeCrawlId?: string | null;
  /** The active crawl's own timestamp, denormalised so freshness needs one read. */
  crawledAt?: Date | null;

  createdAt: Date;
  updatedAt: Date;
}

const storeProfileSchema = new Schema<StoreProfileAttrs>({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  // FK → workspaces._id, removed by deleteWorkspaceCascade.
  //
  // NO `index: true` HERE, deliberately, and this is not a style choice — it was
  // a bug that `npm run db:sync-indexes` caught on its first run. Declaring the
  // index BOTH ways produces two requests for the same auto-generated name
  // `workspaceId_1`: Mongo creates the non-unique one first, then refuses the
  // unique one with `IndexKeySpecsConflict` (code 86) — and the collection is
  // left with a NON-UNIQUE index, so "one profile per Workspace is a database
  // refusal" silently stops being true while the schema still says it is.
  //
  // The unique declaration below is the only one, because it is the one that
  // carries the guarantee. Every other model here uses `index: true` on
  // `workspaceId` and that is correct for them: none of theirs is unique.
  workspaceId: { type: String, required: true, ref: "Workspace" },
  storeUrl: { type: String, required: true },

  storeName: { type: String },
  logoUrl: { type: String },
  faviconUrl: { type: String },
  ogImageUrl: { type: String },

  niche: { type: String },
  nicheSource: { type: String, enum: NICHE_SOURCE_VALUES },
  nicheDerivation: { type: String, enum: NICHE_DERIVATION_VALUES },

  // Enum-validated as well as normalised on the WRITER'S side.
  // `normalizeBrandTone` maps anything outside the union to null before it is
  // written, so this validator can only fire on a writer bug — and failing
  // loudly there beats storing an unrecognised string in a field the UI renders.
  brandTone: { type: String, enum: BRAND_TONE_VALUES },
  brandVoice: { type: String },
  targetAudience: { type: String },

  // FK → store_crawls._id. Deliberately NOT `ref`-populated anywhere: the
  // pointer is resolved explicitly so a stale one is OBSERVABLE rather than
  // silently null.
  activeCrawlId: { type: String },
  crawledAt: { type: Date },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

// ONE PROFILE PER WORKSPACE. Unique, so a concurrent double crawl cannot create
// two profiles and split a business's knowledge across them — the database, not
// application logic, is what refuses the second.
//
// `workspaceId` alone is a safe unique key here, unlike the reference's bare
// `storeUrl`: it IS the tenant boundary rather than a value two tenants could
// share.
storeProfileSchema.index({ workspaceId: 1 }, { unique: true });

export const StoreProfile =
  (mongoose.models.StoreProfile as mongoose.Model<StoreProfileAttrs>) ||
  mongoose.model<StoreProfileAttrs>("StoreProfile", storeProfileSchema, "store_profiles");
