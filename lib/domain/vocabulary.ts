// ─────────────────────────────────────────────────────────────────────────────
// THE SHARED DOMAIN VOCABULARY. Plain string unions, exported as value arrays
// so Mongoose can validate and TypeScript can narrow from ONE definition.
//
// WHY THIS IS NOT IN `lib/db/models/`, WHICH IS WHERE IT STARTED.
//
// It lived at `lib/db/models/enums.ts` through Steps 2–4, and the tenancy lint
// rule (decision D9/D16) correctly refuses a VALUE import of anything under
// `lib/db/models/` from outside `lib/db/` — a value import of that directory
// hands the caller `Workspace.find()`.
//
// That rule fired three separate times on entirely legitimate use: Step 4's
// `retry.ts` test wanting the error-code list, and Step 5's campaign-type gate
// and its zod route schemas wanting the campaign-type list. Each time the
// available workarounds were a disable comment (after which the rule means
// nothing) or an exhaustive `Record` standing in for an array.
//
// Three occurrences is a design signal, not a run of bad luck: **this file
// contains no model, no schema and no mongoose import.** It is vocabulary that
// the models happen to be the first consumer of. So it moved out, the models
// import it like everyone else, and the lint rule goes back to meaning exactly
// what it says — nothing outside `lib/db/` may reach a Mongoose model.
//
// `lib/db/models/index.ts` still re-exports it, so `import { CampaignType }
// from "@/lib/db/models"` keeps working inside `lib/db/`.
//
// Every array here is APPEND-ONLY. Stored documents carry these strings, so
// adding a value is safe and changing the meaning of an existing one is not.
// ─────────────────────────────────────────────────────────────────────────────


export const BUSINESS_KIND_VALUES = ["ecommerce", "services", "unknown"] as const;
export type BusinessKind = (typeof BUSINESS_KIND_VALUES)[number];

export const WORKSPACE_STATUS_VALUES = ["onboarding", "active"] as const;
export type WorkspaceStatus = (typeof WORKSPACE_STATUS_VALUES)[number];

/**
 * A connection's own state. `absent` is NOT here: absent is the absence of a
 * document, which is a different fact from a document reporting a problem, and
 * conflating them is how "we could not read this" becomes "this account has
 * nothing".
 */
export const CONNECTION_STATUS_VALUES = ["connected", "error", "revoked"] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUS_VALUES)[number];

/** The Merchant half of a Google connection, which CAN legitimately be absent. */
export const MERCHANT_STATUS_VALUES = ["absent", "connected", "error", "revoked"] as const;
export type MerchantStatus = (typeof MERCHANT_STATUS_VALUES)[number];

/**
 * A CLOSED SET of classified error codes. Never a message, never a payload.
 *
 * `lastErrorCode` exists so the UI can explain a broken connection without the
 * app ever storing a provider's raw error — which may echo request fields. A
 * code the app has not seen before maps to `unknown`, and `unknown` blocks
 * nothing and diagnoses nothing (the "a failed read is not a finding" rule).
 */
export const CONNECTION_ERROR_CODE_VALUES = [
  "invalid_grant",
  "insufficient_scope",
  "unauthenticated",
  "permission_denied",
  "service_disabled",
  "rate_limited",
  "account_suspended",
  "network",
  "unknown",
  /**
   * The platform refused a SETTING in the request — an invalid parameter. The
   * connection is fine; the campaign needs changing. (Meta: Graph code 100.)
   */
  "invalid_request",
  /** A specific invalid setting: the budget is below the platform's minimum. */
  "budget_too_low",
  /**
   * Meta refused to create an ad creative from a Page post because OUR Meta app is still
   * in Development mode (Graph #100 / 1885183). Neither the merchant's settings nor their
   * connection are at fault — the app has to be switched to Live in Meta for Developers.
   */
  "app_in_development",
] as const;
export type ConnectionErrorCode = (typeof CONNECTION_ERROR_CODE_VALUES)[number];

/**
 * Audit actions. Append-only vocabulary — adding a value is fine, changing the
 * meaning of an existing one is not, because stored rows carry it.
 */
// Phase 3: the SaaS `WORKSPACE_MEMBER_ROLE_VALUES` is not ported — there are no teams
// (Rule 2, S6); Shopify staff permissions decide who opens the app.

export const AUDIT_ACTION_VALUES = [
  "workspace.created",
  "workspace.updated",
  "workspace.delete_requested",
  "workspace.deleted",
  "connection.connect_started",
  "connection.connected",
  "connection.account_selected",
  "connection.reconnected",
  "connection.disconnected",
  "connection.revoked",
  "connection.status_changed",
  /**
   * A merchant asked for a platform's data to be re-read — Phase 2's Shopify
   * product sync is the first. The REQUEST is audited rather than the run's
   * outcome: the run's own result lives on the connection row, and D30's rule
   * is that routine success does not get a row per job.
   */
  "connection.sync_requested",
  "connection.decrypt_failed",
  "platform.mutation",
  // ── Step 4 (the queue). Appended, never redefined: stored rows carry these
  // strings, so adding a value is safe and changing one's meaning is not.
  //
  // NOTE WHAT IS *NOT* HERE: there is no `job.succeeded`. A row per successful
  // job would flood the one collection that is retained for 24 months and
  // outlives its Workspace, and §3.6.4 does not ask for it — it asks for
  // authorization events, mutating platform operations, credential failures,
  // status transitions and deletions. So the queue audits REFUSALS, TERMINAL
  // FAILURES, QUOTA BREACHES, what a retention sweep DELETED, and one row per
  // cron run. Routine success is the absence of a row.
  "job.refused",
  "job.failed",
  "quota.exceeded",
  "cron.fan_out",
  "retention.swept",
  // ── Step 5 (the Google Ads path). Appended, never redefined.
  //
  // `platform.mutation` already existed and stays the generic one. These name
  // the operations that change a merchant's ACCOUNT, which §3.6.4 requires
  // individually ("every mutating platform operation"), because "something was
  // mutated" is not a useful record of a launch.
  "pipeline.created",
  "pipeline.deleted",
  "campaign.launch_requested",
  "campaign.fix_applied",
  "campaign.launched",
  "campaign.launch_failed",
  "campaign.paused",
  "campaign.resumed",
  "campaign.budget_changed",
  // Existing (not AutoAds AI-created) Google campaign: campaign-level negative keywords added or removed.
  "campaign.negatives_changed",
  "campaign.keywords_changed",
  "campaign.ad_copy_changed",
  "campaign.targeting_changed",
  "campaign.structure_status_changed",
  "campaign.reconciled",
  // Meta analysis: a merchant approved or dismissed a recommendation. Advisory —
  // nothing is applied to the ad account.
  "campaign.recommendation_decided",
  // ── Step 6d (AI creative). Appended, never redefined.
  //
  // Generation SPENDS a merchant's per-workspace allowance on a shared
  // third-party key and produces content that will carry their brand, so both
  // the request and its refusals are authorization-shaped events §3.6.4 asks
  // for. `creative.image_attached` additionally mutates the Meta ad account.
  "creative.generation_requested",
  "creative.generated",
  "creative.generation_refused",
  "creative.variant_selected",
  "creative.image_attached",
  /**
   * The merchant's OWN artwork, and their approval of a picture.
   *
   * An upload spends nothing and calls no provider, so §3.6.4 does not require
   * it — it is recorded because it is a merchant putting THEIR file into this
   * app's storage, and "when did that image get here" should be answerable from
   * the audit log rather than from an object's timestamp. The approval is the
   * decision about what the ad would actually show.
   */
  "creative.image_uploaded",
  "creative.image_approved",
  /**
   * Step 6h. A policy review of one Meta ad.
   *
   * It is neither an authorization event nor a platform mutation, so §3.6.4
   * does not require it — it is here because it SPENDS a merchant's allowance
   * on a shared third-party key and produces a verdict they will act on, which
   * is the same reason `creative.generation_requested` is. A SAVE still writes
   * no row (D30): a review is an event, an edit is not.
   */
  "creative.reviewed",
  // ── Step 5 (store knowledge). Appended, never redefined.
  //
  // A crawl ASKS A THIRD PARTY TO FETCH A MERCHANT'S OWN SITE and spends this
  // Workspace's share of a shared app-level Firecrawl and Anthropic allowance,
  // which is the same authorization-shaped event §3.6.4 covers for creative
  // generation. `store.knowledge_activated` is the one write that changes what
  // every later feature reads, so it is recorded even though it is a success:
  // it is a STATE TRANSITION, which §3.6.4 asks for by name.
  //
  // Routine per-step progress is NOT audited — a row per crawl step would
  // flood the one collection retained for 24 months for no authorization
  // question it could answer.
  "store.crawl_requested",
  "store.crawl_failed",
  "store.knowledge_activated",
  // Phase 3: the SaaS `auth.password_reset_*` and `team.*` actions are not ported —
  // this app has no password login (S13) and no teams (S6), so nothing could write them,
  // and no row in `adpilot_shopify` carries them.
  // ── Shopify app lifecycle (adpilot-shopify-app, Phase 2). Appended, never redefined.
  //
  // `app.installed` / `app.reinstalled` are STATE TRANSITIONS of the installation.
  // `app.uninstalled` records that credentials were destroyed (S5). The compliance topics
  // record THAT Shopify asked, never who the customer was (no customer data is held).
  // Routine token refreshes are NOT audited (D30); only a refresh that ends the
  // credential (`shopify.reauth_required`) is.
  //
  // NOTE: `shop/redact` deletes this workspace's audit rows (S5), so there is no
  // `shop.redacted` action: its record is the non-identifying deletion receipt.
  "app.installed",
  "app.reinstalled",
  "app.uninstalled",
  "app.scopes_updated",
  "compliance.customers_data_request",
  "compliance.customers_redact",
  /** shop/redact arrived for a shop that has REINSTALLED since: refused, nothing deleted. */
  "compliance.shop_redact_skipped",
  "shopify.reauth_required",
] as const;
export type AuditAction = (typeof AUDIT_ACTION_VALUES)[number];

export const AUDIT_OUTCOME_VALUES = ["success", "failure", "refused"] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOME_VALUES)[number];

export const AD_PLATFORM_VALUES = ["google", "meta"] as const;
export type AdPlatform = (typeof AD_PLATFORM_VALUES)[number];

/**
 * The platforms the AUDIT LOG can record an event against.
 *
 * A SUPERSET OF `AD_PLATFORM_VALUES`, AND A SEPARATE CONSTANT ON PURPOSE.
 * Shopify is a commerce platform, not an advertising one: this app never
 * creates a campaign, an ad set or an ad on it. So adding `"shopify"` to
 * `AD_PLATFORM_VALUES` would have made that name false and — worse — would have
 * widened `CampaignChangeLog.platform`, which is the 24-month record of what we
 * CHANGED on a merchant's ad account. A Shopify row could never belong there.
 *
 * The audit log is different in kind: it records authorizations, connections and
 * revocations, and a merchant connecting their store is exactly the sort of
 * event it exists for. Splitting the two is what lets the change log stay
 * narrow while the audit log covers everything a workspace connects.
 */
export const AUDIT_PLATFORM_VALUES = [...AD_PLATFORM_VALUES, "shopify"] as const;
export type AuditPlatform = (typeof AUDIT_PLATFORM_VALUES)[number];


// ─────────────────────────────────────────────────────────────────────────────
// STEP 5 — the Google Ads campaign vocabulary.
//
// Every value here is a stored discriminator, so this file is append-only in
// the same way the audit actions are.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The campaign types this product can build.
 *
 * `rsa` is Search (a Responsive Search Ad), and it is the ONE type that never
 * needs Merchant Center — which is why the Search-only Workspace shape works
 * with nothing but an `adwords` grant. `shopping` and `pmax` are gated on a
 * Merchant Center id AND the separate `content` consent (D3), and the gate is
 * `lib/google-ads/availability.ts`.
 *
 * Names match the reference's `CampaignTypeForCreation` so the ported gating
 * logic reads identically.
 */
export const CAMPAIGN_TYPE_VALUES = ["rsa", "shopping", "pmax", "app", "local", "youtube"] as const;
export type CampaignType = (typeof CAMPAIGN_TYPE_VALUES)[number];

/**
 * What the merchant is buying, which becomes a Google bidding strategy.
 *
 * `leads` and `sales` deliberately produce the SAME mutate payload — the Google
 * Ads API has no lead-specific bidding strategy, so a second branch would be
 * two spellings of one behaviour, free to drift. What differs is which
 * conversion actions the account counts, which is a property of the account.
 * See `lib/google-ads/objectives.ts`.
 */
export const CAMPAIGN_OBJECTIVE_VALUES = [
  "sales",
  "leads",
  "website_traffic",
  "app_promotion",
  "local_store_visits",
  "youtube_reach",
] as const;
export type CampaignObjective = (typeof CAMPAIGN_OBJECTIVE_VALUES)[number];

/**
 * Where an App campaign's app is published. Our vocabulary; mapped to Google's
 * `AppCampaignAppStore` once, in `lib/google-ads/app-campaign.ts`.
 */
export const APP_STORE_VALUES = ["google_play", "apple_app_store"] as const;
export type AppStore = (typeof APP_STORE_VALUES)[number];

/**
 * A keyword's match type. Lowercase here, mapped to Google's enum at the
 * transport boundary — this project's stored vocabulary is its own.
 */
export const KEYWORD_MATCH_TYPE_VALUES = ["exact", "phrase", "broad"] as const;
export type KeywordMatchType = (typeof KEYWORD_MATCH_TYPE_VALUES)[number];

/**
 * WHERE a keyword row came from. Provenance, not quality.
 *
 * The four sources are the four things a merchant can actually do, and each has
 * its own delete scope in `lib/keywords/keyword-source.ts` — the scopes are
 * MUTUALLY DISJOINT, which is what lets all four coexist on one pipeline. The
 * reference learned this the hard way: before provenance existed, a fresh CSV
 * import ran `deleteMany({ pipelineId, isImported: true })`, which also matched
 * generated rows, so uploading a CSV silently wiped an AI research run.
 *
 *   `store`     — drawn from the Workspace's own researched keyword pool, which
 *                 belongs to the STORE and is reused across every pipeline built
 *                 for it. This is the source `adpilot-shopify` added and the
 *                 reference does not have as a first-class value.
 *   `generated` — produced by the AI seed → expansion path for THIS pipeline.
 *   `planner`   — parsed out of a merchant-uploaded Keyword Planner CSV export.
 *                 Register item **V6** applies to these rows and only these.
 *   `manual`    — typed or pasted by the merchant.
 *
 * `seed` is retained from Step 5 for the rows that record what research was
 * BUILT FROM. A seed row is never launchable and never classified — see
 * `isSeed` on the model, and `launchableScope`.
 *
 * APPEND-ONLY: `planner`, `manual` and `seed` are the three Step-5 values and
 * are unchanged, so every row already written keeps its meaning.
 */
export const KEYWORD_SOURCE_VALUES = [
  "planner",
  "manual",
  "seed",
  "store",
  "generated",
] as const;
export type KeywordSource = (typeof KEYWORD_SOURCE_VALUES)[number];

/**
 * The classifier's verdict on one keyword.
 *
 * `processing` is a CLAIM, not a verdict, and it exists so an interrupted
 * analysis run can heal itself. The reference's claim query matched only
 * unclassified rows, so any row whose worker died mid-batch became permanently
 * unclaimable — and because its pending count still counted claimed rows, the
 * run's completion block never executed: no negatives, no budget refresh. Here
 * the claim carries `analysisClaimedAt` and a stale claim is reclaimable.
 *
 * Lowercase because this project's stored vocabulary is its own; the reference
 * stores `"INCLUDE"`/`"REVIEW"`/`"EXCLUDE"` as unvalidated free text.
 */
export const KEYWORD_VERDICT_VALUES = [
  "include",
  "review",
  "exclude",
  "processing",
] as const;
export type KeywordVerdict = (typeof KEYWORD_VERDICT_VALUES)[number];

/** Priority band. Ordered strongest-first; `low` never enters a launch set. */
export const KEYWORD_PRIORITY_VALUES = ["critical", "high", "medium", "low"] as const;
export type KeywordPriority = (typeof KEYWORD_PRIORITY_VALUES)[number];

/** Where in the funnel a query sits. Drives ad-group grouping and copy tone. */
export const KEYWORD_FUNNEL_VALUES = ["bofu", "mofu", "tofu"] as const;
export type KeywordFunnelStage = (typeof KEYWORD_FUNNEL_VALUES)[number];

/**
 * The LEVEL a negative keyword is attached at.
 *
 * Campaign-level negatives apply to every ad group; ad-group-level ones apply to
 * one. Both are real Google concepts with different resources
 * (`campaignCriterion` vs `adGroupCriterion`), so this is a transport
 * discriminator, not a UI preference.
 */
export const NEGATIVE_LEVEL_VALUES = ["campaign", "ad_group"] as const;
export type NegativeLevel = (typeof NEGATIVE_LEVEL_VALUES)[number];

/** Where a negative came from, so a generated one is never shown as merchant-authored. */
export const NEGATIVE_SOURCE_VALUES = ["manual", "generated", "analysis"] as const;
export type NegativeSource = (typeof NEGATIVE_SOURCE_VALUES)[number];

/**
 * The ad-extension ("asset") kinds this project builds.
 *
 * Google calls all three "assets" and attaches them by `campaignAsset` with a
 * `fieldType`. Kept as our own union because the three have genuinely different
 * SHAPES — a sitelink carries a link text, up to two descriptions and a URL; a
 * callout is one string; a structured snippet is a header plus values — and a
 * single free-text field for all of them is how an invalid asset reaches a
 * mutate.
 */
export const AD_ASSET_KIND_VALUES = ["sitelink", "callout", "structured_snippet"] as const;
export type AdAssetKind = (typeof AD_ASSET_KIND_VALUES)[number];

/**
 * Verdict of the ad-copy policy review.
 *
 * `needs_revision` is separate from `manual_review` and the distinction is one
 * the reference had to add after shipping without it: copy that is policy-CLEAN
 * but failed a performance-hygiene check (differentiation, CTA clarity, message
 * match) was stored as `passed` and rendered with a green badge. `manual_review`
 * stays reserved for actual policy CONTENT problems — a fabricated or banned
 * claim — which need a human to judge the claim, not a rewrite.
 *
 * `unknown` is first-class and BLOCKS NOTHING: copy that has not been reviewed
 * is not copy that failed review.
 */
export const POLICY_STATUS_VALUES = [
  "unknown",
  "pending",
  "passed",
  "needs_revision",
  "manual_review",
] as const;
export type PolicyStatus = (typeof POLICY_STATUS_VALUES)[number];

/**
 * How a Shopping ad group subdivides the merchant's feed.
 *
 * `all_products` is the single root listing group every Shopping ad group must
 * have; the others are Google's own `listing_group_filter` dimensions. Stored
 * because the subdivision WE sent is application state, unlike the products
 * themselves, which are Merchant Center's and are never persisted here.
 */
export const LISTING_DIMENSION_VALUES = [
  "all_products",
  "product_type",
  "brand",
  "custom_label_0",
  "custom_label_1",
  "custom_label_2",
  "custom_label_3",
  "custom_label_4",
] as const;
export type ListingDimension = (typeof LISTING_DIMENSION_VALUES)[number];

/**
 * A pipeline's position in the build.
 *
 * FORWARD ONLY. CLAUDE.md's rule: "Never advance a pipeline backwards — an
 * earlier step must not drag a later pipeline back; re-reading keywords is not
 * un-writing ad copy." `lib/db/repo/pipelines.ts` enforces the ordering with
 * `PIPELINE_STAGE_ORDER` rather than trusting call sites.
 */
export const PIPELINE_STAGE_VALUES = [
  "draft",
  "keywords_ready",
  "copy_ready",
  "launch_pending",
  "launched",
  "launch_failed",
] as const;
export type PipelineStage = (typeof PIPELINE_STAGE_VALUES)[number];

/**
 * A launched campaign's status AS WE LAST KNEW IT.
 *
 * Deliberately NOT presented as Google's live truth: it is what our last
 * successful read or our own mutate recorded. §3.5.2 classes live campaign
 * status as TRANSIENT, so anything user-facing that claims "this campaign is
 * live right now" must re-read rather than trust this field. `unknown` is a
 * first-class value for exactly that reason.
 */
export const CAMPAIGN_STATUS_VALUES = ["paused", "enabled", "removed", "unknown"] as const;
export type CampaignLocalStatus = (typeof CAMPAIGN_STATUS_VALUES)[number];

/** What a `CampaignChangeLog` row records. Append-only vocabulary. */
export const CHANGE_KIND_VALUES = [
  "campaign_created",
  "budget_created",
  "budget_updated",
  "geo_targeting_set",
  "ad_group_created",
  "keywords_added",
  "keywords_removed",
  "negatives_added",
  "ad_created",
  "ad_updated",
  "campaign_paused",
  "campaign_resumed",
  "campaign_removed",
  // ── Step 6c. Meta's hierarchy is campaign → ad SET → ad, so the ad-set
  // creation gets its own kind rather than reusing `ad_group_created`: the
  // change log is read by operators, and calling a Meta ad set an "ad group"
  // in the one record of what we changed on a merchant's account is the kind
  // of small lie that costs an hour during an incident.
  "ad_set_created",
  "ad_creative_created",
  // ── Step 6d. Uploading an image to a merchant's ad account IS a mutation of
  // that account — it creates a durable `AdImage` object there — so it belongs
  // in the 24-month record of what we changed, with the returned hash as its
  // resource id.
  "creative_image_uploaded",
] as const;
export type ChangeKind = (typeof CHANGE_KIND_VALUES)[number];


// ─────────────────────────────────────────────────────────────────────────────
// STEP 6c — the Meta campaign vocabulary.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What this project builds on Meta. ONE value today.
 *
 * A closed set rather than a bare string, and separate from
 * `CAMPAIGN_TYPE_VALUES` on purpose: adding `"meta_ad"` to the Google union
 * would force every Google-side exhaustive switch — `availability.ts`'s
 * Merchant Center gate, `campaign-plan.ts`'s type refusal — to grow a Meta
 * branch that means nothing to it. Two closed sets with a platform
 * discriminator keeps Step 5's verified code untouched.
 */
export const META_CAMPAIGN_TYPE_VALUES = ["meta_ad"] as const;
export type MetaCampaignType = (typeof META_CAMPAIGN_TYPE_VALUES)[number];

/**
 * A Meta pipeline's position in the build.
 *
 * SHORTER THAN THE GOOGLE ONE, because Meta has no keyword stage — audience
 * targeting replaces it, and for this step targeting is derived from the
 * chosen market rather than authored. `creative_ready` is the Meta equivalent
 * of `copy_ready`.
 *
 * FORWARD ONLY, enforced by `lib/db/repo/meta-pipelines.ts` with the same
 * conditional `findOneAndUpdate` Google's stage machine uses — and for the same
 * reason: two concurrent requests must not let an earlier step overwrite a
 * later one's progress.
 */
export const META_PIPELINE_STAGE_VALUES = [
  "draft",
  "creative_ready",
  "launch_pending",
  "launched",
  "launch_failed",
] as const;
export type MetaPipelineStage = (typeof META_PIPELINE_STAGE_VALUES)[number];

/**
 * Meta's own campaign objectives, as the Graph API names them (ODAX).
 *
 * STORED NOWHERE — this is a TRANSPORT vocabulary, mapped to from this
 * project's own shared `CAMPAIGN_OBJECTIVE_VALUES` at the boundary, exactly as
 * `googleMatchType` maps keyword match types and `biddingStrategyFor` maps
 * bidding strategies. The project's objective vocabulary stays one list shared
 * across platforms; each platform translates it.
 */
export const META_GRAPH_OBJECTIVE_VALUES = [
  "OUTCOME_TRAFFIC",
  "OUTCOME_LEADS",
  "OUTCOME_SALES",
  "OUTCOME_AWARENESS",
  "OUTCOME_ENGAGEMENT",
  "OUTCOME_APP_PROMOTION",
] as const;
export type MetaGraphObjective = (typeof META_GRAPH_OBJECTIVE_VALUES)[number];

/** A Meta object's status, as the Graph API names it. Transport vocabulary. */
export const META_ENTITY_STATUS_VALUES = ["ACTIVE", "PAUSED", "DELETED", "ARCHIVED"] as const;
export type MetaEntityStatus = (typeof META_ENTITY_STATUS_VALUES)[number];

/**
 * Who an ad set may be shown to, by gender.
 *
 * OUR vocabulary, not Meta's. Meta's targeting spec omits `genders` entirely for
 * everyone and sends `[1]` / `[2]` otherwise — three states expressed as a
 * present-or-absent array, which is exactly the shape that gets stored wrong.
 * `"all"` is a value a merchant CHOSE, and it must read back as a choice rather
 * than as a missing field; the translation to Meta's shape happens once, at the
 * transport boundary, in `lib/meta-ads/targeting.ts`.
 */
export const META_GENDER_VALUES = ["all", "male", "female"] as const;
export type MetaGenderTarget = (typeof META_GENDER_VALUES)[number];

/**
 * How an ad set's placements are decided.
 *
 * `advantage` sends NOTHING — that is Advantage+ Placements, and it is what
 * Meta does when the fields are absent. Storing it as a VALUE rather than as
 * the absence of one is the point: "the merchant chose to let Meta place these
 * ads" and "nobody has been asked yet" are different states, and a launch
 * summary that cannot tell them apart cannot report either honestly.
 */
export const META_PLACEMENT_MODE_VALUES = ["advantage", "manual"] as const;
export type MetaPlacementMode = (typeof META_PLACEMENT_MODE_VALUES)[number];


// ─────────────────────────────────────────────────────────────────────────────
// STEP 6d — the AI creative vocabulary.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A generated image asset's lifecycle.
 *
 * `queued` exists because the ROW IS THE REQUEST RECORD: the route writes it
 * before the job runs, so its `_id` is the job's idempotency key and a
 * regenerate is a new row rather than a second job on the same key. A failed
 * generation therefore leaves a `failed` row with a classified code rather than
 * nothing at all — the alternative is a merchant who clicked Generate, was
 * charged an operation against their ceiling, and has no record of why nothing
 * appeared.
 *
 * `attached` means Meta has an `image_hash` for these bytes. It is a strictly
 * later state than `ready`, and only one asset per pipeline is `selected`.
 */
export const CREATIVE_ASSET_STATUS_VALUES = [
  "queued",
  "ready",
  "attached",
  "failed",
] as const;
export type CreativeAssetStatus = (typeof CREATIVE_ASSET_STATUS_VALUES)[number];

/**
 * WHERE AN IMAGE CAME FROM — and it is provenance, never a capability.
 *
 * Both kinds are the same object once the bytes are stored: the same row, the
 * same S3 key, the same upload to Meta, the same `image_hash`. What differs is
 * what can honestly be said ABOUT them, and that is the whole reason this is a
 * stored field rather than something inferred:
 *
 *   `generated`       AutoAds AI asked a model for it, at a ratio it chose, from a
 *                     brief it fingerprinted. `placement`, `aspectRatio` and
 *                     `model` all describe that request.
 *   `shopify_product` the merchant's own photograph, copied from the product
 *                     they are advertising. Nothing asked for a shape, so those
 *                     three fields are NULL rather than filled in with the shape
 *                     somebody would have asked for — an imported image's ratio
 *                     is a measurement nobody took, and `checkAdMedia` says so
 *                     instead of guessing.
 */
// `upload` is the merchant's OWN artwork, given to us as a finished file. It is
// the one provenance where nothing about the pixels is ours or the model's: we
// store exactly the bytes they handed over, for exactly the shape they named,
// and never re-frame it — a design somebody made is not ours to crop.
export const CREATIVE_ASSET_SOURCE_VALUES = ["generated", "shopify_product", "upload"] as const;
export type CreativeAssetSource = (typeof CREATIVE_ASSET_SOURCE_VALUES)[number];

/**
 * WHAT SHAPE OF AD META IS ASKED TO BUILD.
 *
 * `single_image` is the default and what every ad written before this set
 * existed is — one product, one image, one headline.
 *
 * `carousel` is 2–10 products as swipeable cards, each with its own headline,
 * image and link, sharing one primary text. It became possible only once there
 * was a products model, a picker and product media to build a card FROM;
 * `ad-media.ts` refused it until then and said why.
 *
 * DYNAMIC CREATIVE IS DELIBERATELY ABSENT. It hands Meta every headline and
 * primary text and lets it test combinations, which needs a variant model this
 * project has not designed for the ad level — and a format that silently sends
 * only the first of them would be the failure D47 refuses.
 */
export const META_AD_FORMAT_VALUES = ["single_image", "carousel"] as const;
export type MetaAdFormat = (typeof META_AD_FORMAT_VALUES)[number];

/**
 * What happened to one generated copy variant.
 *
 * `blocked` is NOT `rejected`: a blocked variant failed a DETERMINISTIC check
 * (a policy claim with no evidence, an unsupported specific, a length the app
 * will not send) and the reason is recorded on the row. `rejected` is a human
 * declining one. Keeping them distinct is what makes "the model keeps inventing
 * discounts" answerable from the data rather than from memory.
 */
export const CREATIVE_VARIANT_STATUS_VALUES = [
  "proposed",
  "blocked",
  "selected",
  "rejected",
] as const;
export type CreativeVariantStatus = (typeof CREATIVE_VARIANT_STATUS_VALUES)[number];

/** What a generation was asked to produce. One job type, two targets. */
export const CREATIVE_TARGET_VALUES = ["copy", "image"] as const;
export type CreativeTarget = (typeof CREATIVE_TARGET_VALUES)[number];


// ─────────────────────────────────────────────────────────────────────────────
// STEP 5 (store knowledge) — the crawl vocabulary.
//
// Ported verbatim in MEANING from `google-adsPilot/lib/db/models/enums.ts`, so
// the state machine, the niche provenance and the brand tone read identically to
// the production reference. Every array is a stored discriminator, so this block
// is append-only in exactly the same way as the ones above.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One crawl attempt's lifecycle.
 *
 *   crawling — the row exists, the site has not been read yet
 *   crawled  — a snapshot landed; the derivation (niche, seeds) is incomplete
 *   seeded   — everything an activation needs is present
 *   active   — this attempt fully succeeded. FROZEN: the row is never edited again
 *   failed   — a step failed; `failedStep` and `error` say which and why
 *
 * `active` is NOT cleared when a later crawl supersedes the row: it records that
 * the attempt fully succeeded, not that it is current. Which crawl is current is
 * `store_profiles.activeCrawlId` and nothing else — see lib/store/crawl-state.ts.
 */
export const STORE_CRAWL_STATUS_VALUES = [
  "crawling",
  "crawled",
  "seeded",
  "active",
  "failed",
] as const;
export type StoreCrawlStatus = (typeof STORE_CRAWL_STATUS_VALUES)[number];

/** What started a crawl. Recorded so history is readable without inference. */
export const STORE_CRAWL_TRIGGER_VALUES = ["onboarding", "settings_recrawl"] as const;
export type StoreCrawlTrigger = (typeof STORE_CRAWL_TRIGGER_VALUES)[number];

/**
 * WHO the niche came from — the display-critical distinction.
 *
 * A derived niche must never be presented as one the merchant stated. This
 * project's own rule (CLAUDE.md, "Two voices, never mixed") is the same rule the
 * reference enforces with its ✨ derived / ⓘ assumed pattern, and this field is
 * what the UI reads to pick between them.
 *
 *   "merchant"       — typed by the merchant and not since re-derived
 *   "derived"        — computed from the catalogue; `nicheDerivation` says how
 *   "user_confirmed" — derived, then explicitly accepted or edited by the user,
 *                      which makes it the active value for the store context
 */
export const NICHE_SOURCE_VALUES = ["merchant", "derived", "user_confirmed"] as const;
export type NicheSource = (typeof NICHE_SOURCE_VALUES)[number];

/**
 * WHICH derivation tier answered, when `nicheSource` is "derived" (or was, before
 * the user confirmed it). Separate from NICHE_SOURCE_VALUES because the two answer
 * different questions and collapsing them loses one: "derived" is what the UI must
 * not misreport, and the tier is what tells a developer why the answer is what it
 * is.
 *
 * `product_type` is retained even though this project has no Shopify product sync
 * yet: the tier exists in the shared deriver, and a value stored today must not
 * change meaning when a feed arrives.
 */
export const NICHE_DERIVATION_VALUES = [
  "product_type",
  "product_name",
  "ai_catalogue",
] as const;
export type NicheDerivation = (typeof NICHE_DERIVATION_VALUES)[number];

/**
 * Brand tone, as Firecrawl's `branding` format reports it.
 *
 * The reference verified this against @mendable/firecrawl-js@4.25.0, where
 * `BrandingProfile.personality.tone` is declared as exactly this closed union.
 * Kept as a Mongoose enum as well as a TS union deliberately —
 * `normalizeBrandTone` maps anything outside the union to null before it is
 * written, so the validator can only fire on a writer bug, and failing loudly
 * there beats storing an unrecognised string in a field the UI renders.
 */
export const BRAND_TONE_VALUES = [
  "professional",
  "playful",
  "modern",
  "traditional",
  "minimalist",
  "bold",
] as const;
export type BrandTone = (typeof BRAND_TONE_VALUES)[number];

/**
 * What an optimizer run DID.
 *
 * ── `paused` IS IN THE UNION AND NOTHING WRITES IT ──
 *
 * Decision **D1**: no platform auto-pauses a campaign, on either platform. The
 * stop-loss condition is still evaluated and still reported in the run's own
 * reason, but nothing in this build applies it. The value is carried because the
 * reference records historical rows that hold it, and because a union that
 * cannot express what a human did in Google Ads would force the next feature to
 * invent a second vocabulary for the same fact.
 *
 * `reported` is what this build writes: the run looked, reached a conclusion,
 * and changed nothing.
 */
export const OPTIMIZER_ACTION_VALUES = ["reported", "paused", "budget_increased", "none"] as const;
export type OptimizerAction = (typeof OPTIMIZER_ACTION_VALUES)[number];
