import mongoose, { Schema, type InferSchemaType } from "mongoose";
import {
  CAMPAIGN_OBJECTIVE_VALUES,
  META_CAMPAIGN_TYPE_VALUES,
  META_PIPELINE_STAGE_VALUES,
} from "../../domain/vocabulary";
import { CTA_VALUES } from "../../creative/concepts";

// ─────────────────────────────────────────────────────────────────────────────
// ONE META AD BUILD, for one Workspace. The Meta counterpart of `Pipeline`.
//
// ── WHY THIS IS A SEPARATE COLLECTION AND NOT A FLAG ON `Pipeline` ──
//
// `Pipeline` was built in Step 5 around Google Search: its `campaignType` is
// `rsa | shopping | pmax`, its keywords live in a `Keyword` collection with a
// unique index on `{workspaceId, pipelineId, text, matchType}`, and its copy is
// an RSA's 3–15 headlines and 2–4 descriptions. **None of that shape is Meta's.**
// Meta has no keywords (audience targeting replaces them) and one headline, one
// body and one description rather than sets.
//
// Overloading `Pipeline` would have meant widening `campaignType` into the
// Google-side exhaustive switches — `availability.ts`'s Merchant Center gate,
// `campaign-plan.ts`'s type refusal — so every one of them grew a Meta branch
// that means nothing to it, on code that is already verified. A parallel
// collection built with the SAME conventions (repository layer, `workspaceId`
// first argument, `toSetUnset`, a forward-only stage machine) reuses the
// architecture without disturbing Step 5.
//
// ── WHAT IT HOLDS, AND WHAT IT DELIBERATELY DOES NOT ──
//
// The settings WE chose, and the creative text a merchant authored. No Meta
// object, no metrics, no audience Meta computed — §3.5.2's rule that platform
// ids live on the launched-object documents and platform-authored data is not
// stored at all applies unchanged.
//
// `locationCode` REUSES GOOGLE'S GEO PICKER. It is a `geo_target_constant` id
// from `lib/google-ads/geo.ts`, whose `GEO_TARGET_OPTIONS` already carry the
// ISO country code Meta needs — so one picker serves both platforms and the
// merchant chooses a market once. Meta targeting derives its country from it at
// the transport boundary; see `countryCodeForGeoTarget`.
// ─────────────────────────────────────────────────────────────────────────────

const metaPipelineSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  /** Tenancy invariant 1. Required and indexed on every workspace-owned row. */
  workspaceId: { type: String, required: true, ref: "Workspace", index: true },

  name: { type: String, required: true },

  campaignType: {
    type: String,
    enum: META_CAMPAIGN_TYPE_VALUES,
    required: true,
    default: "meta_ad",
  },
  /** The SHARED objective vocabulary, gated by `metaObjectiveAvailability`. */
  objective: { type: String, enum: CAMPAIGN_OBJECTIVE_VALUES, required: true },
  stage: {
    type: String,
    enum: META_PIPELINE_STAGE_VALUES,
    required: true,
    default: "draft",
  },

  /**
   * Daily budget in INTEGER MICROS of the ad account's currency.
   *
   * Micros for consistency with the Google side; converted to Meta's minor
   * currency unit at the transport boundary by `lib/meta-ads/budget.ts`, which
   * derives the exponent from the account's `currencyCode` rather than
   * assuming two decimals.
   */
  budgetDailyMicros: { type: Number, required: true },

  /** Validated by `assertPublicHttpUrl` before it was written AND before use. */
  landingPageUrl: { type: String, default: undefined },

  /** A `geo_target_constant` id from the shared picker. See the header. */
  locationCode: { type: Number, default: undefined },

  /**
   * The ad's creative text. Merchant-authored at this step — AI generation is
   * Step 6d — and validated by `lib/meta-ads/ad-creative.ts`, which refuses
   * rather than truncating.
   */
  primaryText: { type: String, default: undefined },
  headline: { type: String, default: undefined },
  description: { type: String, default: undefined },
  /** From the shared creative vocabulary (D10). */
  callToAction: { type: String, enum: CTA_VALUES, default: "LEARN_MORE" },

  /**
   * The Meta campaign ids this build has already REPLACED by a relaunch, oldest
   * first (they were deleted on Meta). Its length is what makes the next
   * campaign's name distinct, so a name lookup can never adopt a dead one.
   *
   * Written through the native driver (`recordReplacedMetaCampaign`): a stale
   * compiled model silently drops a path it does not know, and losing this one
   * would let a relaunch reuse the old name. Reads use `.lean()`, which is not
   * affected.
   */
  previousMetaCampaignIds: { type: [String], default: [] },

  /** A CLASSIFIED code on a failed launch. Never a provider message. */
  lastErrorCode: { type: String, default: null },
  lastErrorAt: { type: Date, default: null },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

metaPipelineSchema.index({ workspaceId: 1, createdAt: -1 });

export type MetaPipelineAttrs = InferSchemaType<typeof metaPipelineSchema>;

export const MetaPipeline =
  (mongoose.models.MetaPipeline as mongoose.Model<MetaPipelineAttrs>) ||
  mongoose.model<MetaPipelineAttrs>("MetaPipeline", metaPipelineSchema, "meta_pipelines");
