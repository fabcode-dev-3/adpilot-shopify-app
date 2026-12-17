import mongoose, { Schema, type InferSchemaType } from "mongoose";
import {
  APP_STORE_VALUES,
  CAMPAIGN_TYPE_VALUES,
  CAMPAIGN_OBJECTIVE_VALUES,
  PIPELINE_STAGE_VALUES,
  POLICY_STATUS_VALUES,
} from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// ONE CAMPAIGN BUILD, for one Workspace.
//
// A Pipeline is the unit a merchant works through: pick a type and an
// objective, get keywords, get ad copy, launch. Its `stage` is what makes the
// build RESUMABLE — CLAUDE.md's "status is updated before and after every async
// operation" rule — and `lib/db/repo/pipelines.ts` refuses to move it backwards.
//
// `campaignType` IS NOT DERIVED FROM `businessKind`, and that is the §1 rule
// rather than an implementation detail: what a Workspace can build comes from
// what is CONNECTED to it (`lib/google-ads/availability.ts`), never from a hint
// derived from a crawl. A `businessKind` branch deciding a campaign type would
// be a bug.
//
// `landingPageUrl` IS USER-SUPPLIED AND THEREFORE DANGEROUS. It is fetched by
// the copy layer and sent to Google as a Final URL, so it passes
// `assertPublicHttpUrl` before it is persisted AND before every fetch (§3.7) —
// "before every persist" is why the validation is not only in the fetcher.
//
// WHAT THIS DOCUMENT DOES NOT HOLD: any Google-authored value. No campaign
// object, no metrics, no raw GAQL row (§3.5.2 classes those AVOID/TRANSIENT).
// The ids of things WE created live on `Campaign`; the settings WE sent live
// here. That split is the whole of §3.5.1's "prefer derived application state
// over stored platform objects".
// ─────────────────────────────────────────────────────────────────────────────

const pipelineSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  /** Tenancy invariant 1. Required and indexed on every workspace-owned row. */
  workspaceId: { type: String, required: true, ref: "Workspace", index: true },

  /** Merchant-facing label. Defaults from the campaign type at creation. */
  name: { type: String, required: true },

  campaignType: { type: String, enum: CAMPAIGN_TYPE_VALUES, required: true },
  objective: { type: String, enum: CAMPAIGN_OBJECTIVE_VALUES, required: true },
  stage: { type: String, enum: PIPELINE_STAGE_VALUES, required: true, default: "draft" },

  /**
   * Daily budget in the ACCOUNT'S currency, in micros (1 unit = 1_000_000).
   *
   * Micros because that is what Google Ads takes, and converting at the
   * transport boundary would put rounding between what a merchant typed and
   * what their account received. Integer, so it cannot drift.
   *
   * The CURRENCY is not stored here: it is the connected account's
   * `currencyCode`, cached on `GoogleAdsConnection`. Storing a second copy is
   * how a budget ends up displayed in one currency and spent in another.
   */
  budgetDailyMicros: { type: Number, required: true },

  /**
   * The Final URL for the ad, validated by `assertPublicHttpUrl` before it was
   * written. Optional: it defaults to the Workspace's own `websiteUrl`.
   */
  landingPageUrl: { type: String, default: undefined },

  /**
   * The geo target, as a Google `geo_target_constant` id.
   *
   * REQUIRED AT LAUNCH AND NEVER DEFAULTED. The reference shipped
   * `?? DATAFORSEO_LOCATION_CODE ?? 2840`, and because its launch route never
   * passed a location, EVERY Search campaign was geo-targeted at whatever
   * country that env var named — regardless of the market the merchant chose.
   * Here it is optional on the document and `requireGeoTarget` raises at launch
   * rather than guessing. See lib/google-ads/geo.ts.
   */
  locationCode: { type: Number, default: undefined },

  /**
   * ADDITIONAL geo targets, beyond `locationCode`.
   *
   * `locationCode` stays the PRIMARY one and is what `requireGeoTarget` checks,
   * so every path written in Step 5 keeps working unchanged and a pipeline with
   * an empty array behaves exactly as it did. This field is additive because the
   * alternative — replacing the scalar with an array — would make "no target"
   * and "targets not migrated yet" the same value on every existing row, and
   * that is the state the geo refusal exists to make impossible.
   */
  additionalLocationCodes: { type: [Number], required: true, default: () => [] },

  /**
   * Google `language_constant` ids. EMPTY MEANS ALL LANGUAGES, which is Google's
   * own default and a real setting rather than an absence — see
   * `lib/google-ads/languages.ts` for why this is defaulted-and-stated rather
   * than required the way the geo target is.
   */
  languageCodes: { type: [Number], required: true, default: () => [] },

  /**
   * The market as a NAME, when the merchant gave one rather than picking a code.
   *
   * Kept alongside `locationCode` rather than derived from it because the two
   * answer different questions: the code is what Google targets, the name is what
   * the keyword classifier prompt quotes ("searchers in India") and what a
   * Keyword Planner CSV was exported for. A name that no longer resolves to the
   * stored code is a real disagreement worth being able to see, and deriving the
   * name would hide it.
   */
  targetMarketName: { type: String, default: undefined },

  // ── Shopping / Performance Max ───────────────────────────────────────────

  /**
   * The Merchant Center account this campaign's products come from.
   *
   * ON THE PIPELINE AND NOT ONLY ON THE CONNECTION, because one Workspace may
   * have several Merchant Center accounts linked to one Google Ads account and a
   * Shopping campaign names exactly one. Copied from the connection at creation
   * and then frozen: changing which feed a launched campaign draws from is not an
   * edit, it is a different campaign.
   *
   * Entered manually — register item **V5**. A failed or unavailable auto-detect
   * degrades to `unknown`, which blocks nothing.
   */
  merchantCenterId: { type: String, default: undefined },

  /**
   * The Merchant Center `feed_label` this campaign is scoped to.
   *
   * Google requires it on a Shopping campaign whenever the account has more than
   * one feed label, and rejects the campaign without it. It is NOT defaulted to
   * the country code even though that is what it usually equals — a merchant with
   * a custom label would get a campaign scoped to a feed containing nothing,
   * which serves no ads and reports no error.
   */
  feedLabel: { type: String, default: undefined },

  /**
   * App campaigns: where the app is published, and its id there (a Play
   * package name, or the Apple numeric id). Merchant-entered CONFIG, not data a
   * platform returned. Google makes both IMMUTABLE once the campaign exists, so
   * they are set at creation and the edit route does not change them.
   */
  appStore: { type: String, enum: APP_STORE_VALUES, default: undefined },
  appId: { type: String, default: undefined },

  /**
   * Local store visits (Performance Max): the business name Google shows on the
   * generated ad formats, up to 25 characters. Merchant-entered config.
   */
  businessName: { type: String, default: undefined },

  /**
   * YouTube campaigns: the merchant's own video on YouTube, by its 11-character
   * id (parsed from the link they pasted). Merchant-entered config.
   */
  youtubeVideoId: { type: String, default: undefined },

  // ── settings the merchant chose, which we send ───────────────────────────

  /**
   * Whether the Search Network partners are included. Google defaults this ON;
   * this project defaults it ON TOO so a campaign built here matches what the
   * merchant would get in the Google Ads UI, and makes it visible in review
   * rather than leaving it as an invisible inherited default.
   *
   * The Display Network on a Search campaign is NOT a setting here and is always
   * false — see `campaign-plan.ts`. A merchant who asked for Search did not ask
   * to spend a Search budget on display inventory with Search ad copy.
   */
  targetSearchNetwork: { type: Boolean, required: true, default: true },

  /**
   * Optional schedule. Both are dates in the ACCOUNT's timezone, which is why
   * they are stored as the `YYYY-MM-DD` strings Google takes rather than as
   * `Date`s: a `Date` here would be an instant, and converting an instant to a
   * calendar day requires a timezone we would have to guess at read time.
   */
  startDate: { type: String, default: undefined },
  endDate: { type: String, default: undefined },

  /**
   * A manual CPC ceiling in micros, when the merchant set one.
   *
   * ONLY MEANINGFUL UNDER A STRATEGY THAT TAKES ONE. `MAXIMIZE_CONVERSIONS`
   * rejects a bid ceiling outright, so the plan builder refuses to send it rather
   * than silently dropping it — a ceiling the merchant set and we discarded is
   * worse than one we refused, because they would believe it was in force.
   */
  bidCapMicros: { type: Number, default: undefined },

  // ── figures the budget check reasons from. OURS, never sent to Google. ────

  /**
   * Average order value in micros, and target ROAS / cost-per-lead.
   *
   * These are INPUTS TO OUR OWN ADVICE, not campaign settings: nothing here is
   * ever put in a mutate. `targetCpaMicros` in particular is deliberately absent
   * from every payload — see `objectives.ts`. They are stored so the budget
   * check's verdict is reproducible and so the merchant can see what it reasoned
   * from.
   */
  aovMicros: { type: Number, default: undefined },
  targetRoas: { type: Number, default: undefined },
  targetCplMicros: { type: Number, default: undefined },

  /**
   * The ad-copy policy review's verdict, and when it ran.
   *
   * `unknown` is the default and BLOCKS NOTHING: copy that has not been reviewed
   * is not copy that failed review. Stored on the pipeline rather than on
   * `AdCopy` because the review covers the assets too (sitelinks, callouts,
   * snippets), which are their own documents.
   */
  policyStatus: { type: String, enum: POLICY_STATUS_VALUES, required: true, default: "unknown" },
  policyCheckedAt: { type: Date, default: null },

  /** Set when a launch attempt fails, as a CLASSIFIED code — never a payload. */
  lastErrorCode: { type: String, default: null },
  /** OUR sentence for that failure (Google's reason by enum name, never a payload). Capped. */
  lastErrorMessage: { type: String, default: null },
  lastErrorAt: { type: Date, default: null },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

// "This workspace's pipelines, newest first" — the only list query there is.
pipelineSchema.index({ workspaceId: 1, createdAt: -1 });

export type PipelineAttrs = InferSchemaType<typeof pipelineSchema>;

export const Pipeline =
  (mongoose.models.Pipeline as mongoose.Model<PipelineAttrs>) ||
  mongoose.model<PipelineAttrs>("Pipeline", pipelineSchema, "pipelines");
