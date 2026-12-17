import { checkMetaAssets, type AssetCheck } from "./asset-check";
import type { AssetFinding } from "./asset-compatibility";
import {
  createMetaObject,
  findMetaObjectByName,
  type MetaApiResult,
  type MetaCreateResult,
  type MetaNamedObject,
} from "./api";
import { selectedMetaPixel } from "./pixel";
import {
  buildMetaLaunchPlan,
  isSendableMetaPlan,
  creativeCounts,
  type MetaLaunchPlan,
  type MetaPlanProblem,
  type MetaPlanStep,
  type MetaStepKind,
} from "./campaign-plan";
import { findMetaPipeline, markMetaPipelineLaunchFailed, advanceMetaPipelineStage } from "../db/repo/meta-pipelines";
import { findMetaAdSetPlan } from "../db/repo/meta-ad-set-plans";
import { findMetaAdPlan } from "../db/repo/meta-ad-plans";
import { adPlanFromRow, isAdWritten } from "./ad-plan";
import { adFormatFromRow, validateAdFormat, type AdCard } from "./ad-format";
import { resolveCarouselCardsForLaunch, resolveSingleImageForLaunch } from "./carousel-launch";
import type { CarouselResolution } from "./carousel-cards";
import type { CarouselCardInput } from "./ad-creative";
import {
  findMetaCampaignForPipeline,
  findMetaCampaignByMetaId,
  findMetaAdSetForCampaign,
  findMetaAdForCampaign,
  recordMetaCampaign,
  recordMetaAdSet,
  recordMetaAd,
  recordMetaChange,
} from "../db/repo/meta-campaigns";
import { findMetaConnection } from "../db/repo/connections";
import { findSelectedCreativeAsset } from "../db/repo/creative";
import { assertPublicHttpUrl } from "../security/url";
import type { MetaCampaignAttrs } from "../db/models";
import type { CreativeInput } from "./ad-creative";

// ─────────────────────────────────────────────────────────────────────────────
// THE META LAUNCH. Four separate creates, checkpointed, reconciled at each one.
//
// ── WHY THIS IS STRUCTURALLY DIFFERENT FROM `lib/google-ads/launch.ts` ──
//
// Google's launch is ONE atomic mutate (D36): a failure leaves nothing behind,
// so the reconcile runs once at the start and guards a single edge case —
// "Google succeeded and our write failed".
//
// **Meta has no atomic multi-object create.** Campaign, ad set, ad creative and
// ad are four separate `POST`s, each needing the real id the previous returned.
// So partial success is the NORMAL failure mode, not an edge case, and the
// design follows from that:
//
//   1. RECONCILE BEFORE EVERY STEP, not once. Each object is looked up by its
//      deterministic name; if Meta already has it, it is ADOPTED and the step
//      is skipped. That is what makes a retry resume rather than duplicate.
//   2. CHECKPOINT AFTER EVERY STEP. Each confirmed Meta id is written to the
//      database immediately, before the next call starts — so a crash between
//      steps loses nothing and the next attempt knows exactly how far it got.
//   3. VALIDATE BEFORE EACH REAL CREATE, using Meta's own
//      `execution_options: ["validate_only"]`. A payload Meta would reject
//      fails before anything is created.
//   4. THE PIPELINE IS MARKED `launched` ONLY AFTER THE AD EXISTS AND IS
//      RECORDED. A campaign with no ad spends nothing and serves nothing, so
//      calling it launched would be a lie a merchant would act on.
//
// ── PORTS ARE INJECTABLE, WHICH IS HOW THIS IS TESTED ──
//
// Every Graph call and every database write goes through `MetaLaunchPorts`,
// defaulting to the real implementations. That is what lets the whole
// four-step, reconcile-and-checkpoint flow be exercised with fixtures — no
// token, no network, no database — which is the only way to test the partial-
// failure paths that matter most here. The Google launch has no equivalent
// because its single atomic call had far less to go wrong between steps.
//
// ── WHAT NEVER HAPPENS HERE ──
//
// No credential is resolved, held, logged or returned: every call goes through
// `lib/meta-ads/api.ts` → the credential boundary. No provider payload
// survives — failures arrive pre-classified. Everything is created PAUSED, and
// **nothing in this file ever activates or auto-pauses anything (D1).**
// ─────────────────────────────────────────────────────────────────────────────

export type MetaLaunchRefusal =
  | { code: "pipeline_missing"; message: string }
  | { code: "already_launched"; message: string; campaign: MetaCampaignAttrs }
  | { code: "no_connection"; message: string }
  | { code: "no_account"; message: string }
  | { code: "no_creative"; message: string }
  | { code: "bad_link_url"; message: string }
  | { code: "plan_invalid"; message: string; problems: MetaPlanProblem[] }
  | { code: "platform"; message: string; step: MetaStepKind; classifiedCode: string; retryable: boolean }
  /**
   * What Meta reports about the saved ad account and Page BEFORE anything is
   * created: an unsettled/disabled account, or a Page this account cannot run
   * ads from (`asset-compatibility.ts`). Distinct from `platform`, which is
   * Meta refusing an object it was actually asked to validate or create.
   */
  | { code: "assets"; message: string; findings: AssetFinding[] };

export interface MetaLaunchOutcome {
  ok: boolean;
  campaign?: MetaCampaignAttrs;
  /** Which steps were newly created vs adopted from a previous attempt. */
  created: MetaStepKind[];
  adopted: MetaStepKind[];
  refusal?: MetaLaunchRefusal;
}

export interface MetaLaunchRequest {
  workspaceId: string;
  metaPipelineId: string;
  /** Null for a queued launch. Recorded on the change log. */
  actorUserId: string | null;
  /** The Workspace's own site, used when the pipeline names no landing page. */
  workspaceWebsiteUrl: string;
  /**
   * BUILD THE PLAN, SEND NOTHING. The readiness check assembles exactly what
   * the launch would send, by the launch's own code, with every picture judged
   * sendable or not but none read back or uploaded. Never set by the launch.
   */
  dryRun?: boolean;
}

/**
 * Everything the launch touches, injectable.
 *
 * The default set is the real one. A test supplies fakes and gets to drive
 * every partial-failure path deterministically.
 */
export interface MetaLaunchPorts {
  /**
   * The ad account / Page check, read live from Meta before anything is sent.
   * Optional so a fixture can leave it out; the production ports ALWAYS
   * supply it (asserted by test).
   */
  checkAssets?: (input: { workspaceId: string; adAccountId: string; pageId: string }) => Promise<AssetCheck>;
  findPipeline: typeof findMetaPipeline;
  findConnection: typeof findMetaConnection;
  /**
   * Step 6d. The image the merchant chose for this ad, if any.
   *
   * READ AT LAUNCH, NOT CACHED ON THE PIPELINE — the same "capability is
   * checked live" rule the campaign-type picker follows: an image attached
   * after the creative text was written must reach the ad, and one that was
   * never uploaded to Meta must not be claimed. Only its `metaImageHash` is
   * used; the bytes never enter this path.
   */
  findSelectedAsset: typeof findSelectedCreativeAsset;
  /**
   * The single-image ad's picture from the Ad images step — the approved image
   * for the ad's own slot, resolved by the carousel's own sendability rule.
   */
  resolveSingleImage: typeof resolveSingleImageForLaunch;
  /**
   * Step 6e. The ad set the merchant configured, if they have.
   *
   * READ AT LAUNCH, NOT CACHED ON THE PIPELINE — the same rule the selected
   * image follows, and for the same reason: an ad set edited after the creative
   * was written must be the one that goes out. `null` is a campaign whose ad
   * set has never been opened, and the plan builder falls back to Step 6c's
   * fixed shape for it rather than refusing.
   */
  findAdSetPlan: typeof findMetaAdSetPlan;
  /**
   * Step 6g. The ad's own row, when the merchant has saved one.
   *
   * READ AT LAUNCH, like the ad set and the selected image, and for the same
   * reason: the text edited last must be the text that goes out. `null` is a
   * campaign written before the Ad had its own row, and `adPlanFromRow` falls
   * back to the campaign's frozen creative fields for it — so a pre-6g build
   * launches with exactly the copy it always would have.
   */
  findAdPlan: typeof findMetaAdPlan;
  findCampaignForPipeline: typeof findMetaCampaignForPipeline;
  findCampaignByMetaId: typeof findMetaCampaignByMetaId;
  findAdSetForCampaign: typeof findMetaAdSetForCampaign;
  findAdForCampaign: typeof findMetaAdForCampaign;
  recordCampaign: typeof recordMetaCampaign;
  recordAdSet: typeof recordMetaAdSet;
  recordAd: typeof recordMetaAd;
  recordChange: typeof recordMetaChange;
  markLaunchFailed: typeof markMetaPipelineLaunchFailed;
  advanceStage: typeof advanceMetaPipelineStage;
  createObject: typeof createMetaObject;
  findObjectByName: typeof findMetaObjectByName;
  validateUrl: (url: string) => Promise<{ url: string }>;
  /**
   * A CAROUSEL'S CARDS, RESOLVED AND UPLOADED.
   *
   * Returns one `child_attachment` per card, or the problems that stop this
   * carousel being sent. Injected like every other read here, so the executor
   * makes no Graph call of its own and a fixture can drive the whole path.
   *
   * A SINGLE-IMAGE AD NEVER CALLS IT — it is only reached when the ad has cards
   * and the format says carousel, so nothing about an existing build changes.
   */
  resolveCards: (input: {
    workspaceId: string;
    metaPipelineId: string;
    adAccountId: string;
    cards: readonly AdCard[];
    dryRun?: boolean;
  }) => Promise<CarouselResolution>;
}

export function defaultMetaLaunchPorts(): MetaLaunchPorts {
  return {
    checkAssets: (input) => checkMetaAssets(input),
    findPipeline: findMetaPipeline,
    findConnection: findMetaConnection,
    findAdSetPlan: findMetaAdSetPlan,
    findAdPlan: findMetaAdPlan,
    findSelectedAsset: findSelectedCreativeAsset,
    resolveSingleImage: resolveSingleImageForLaunch,
    resolveCards: resolveCarouselCardsForLaunch,
    findCampaignForPipeline: findMetaCampaignForPipeline,
    findCampaignByMetaId: findMetaCampaignByMetaId,
    findAdSetForCampaign: findMetaAdSetForCampaign,
    findAdForCampaign: findMetaAdForCampaign,
    recordCampaign: recordMetaCampaign,
    recordAdSet: recordMetaAdSet,
    recordAd: recordMetaAd,
    recordChange: recordMetaChange,
    markLaunchFailed: markMetaPipelineLaunchFailed,
    advanceStage: advanceMetaPipelineStage,
    createObject: createMetaObject,
    findObjectByName: findMetaObjectByName,
    validateUrl: async (url) => assertPublicHttpUrl(url),
  };
}

interface Assembled {
  plan: MetaLaunchPlan;
  adAccountId: string;
  pageId: string;
  currencyCode: string;
  /** Carried so the ad checkpoint can record REAL asset counts, not zeros. */
  creative: CreativeInput;
}

/**
 * Assemble the plan for a Meta pipeline.
 *
 * SEPARATE FROM SENDING IT, so the pre-launch check a merchant sees and the
 * launch itself are provably the same plan — a check that built its own view
 * would be a second implementation free to disagree.
 */
export async function assembleMetaLaunchPlan(
  request: MetaLaunchRequest,
  ports: MetaLaunchPorts = defaultMetaLaunchPorts(),
): Promise<{ ok: true; assembled: Assembled } | { ok: false; refusal: MetaLaunchRefusal }> {
  const pipeline = await ports.findPipeline(request.workspaceId, request.metaPipelineId);
  if (!pipeline) {
    return {
      ok: false,
      refusal: { code: "pipeline_missing", message: "This Meta ad build no longer exists." },
    };
  }

  const connection = await ports.findConnection(request.workspaceId);
  if (!connection || !connection.accessTokenEnc) {
    return {
      ok: false,
      refusal: {
        code: "no_connection",
        message:
          "This workspace has no usable Meta connection. Connect or reconnect it, then " +
          "launch again. Nothing was created.",
      },
    };
  }
  if (!connection.adAccountId || !connection.pageId) {
    return {
      ok: false,
      refusal: {
        code: "no_account",
        message:
          "This workspace needs both a Meta ad account and a Facebook Page selected " +
          "before an ad can be built. Choose them in workspace settings.",
      },
    };
  }

  // THE AD (Step 6g). Its own row when there is one, the campaign's frozen
  // legacy fields when there is not — so this gate asks the same question it
  // always did, of whichever row actually holds the answer.
  const adRow = await ports.findAdPlan(request.workspaceId, pipeline._id);
  const ad = adPlanFromRow(adRow, pipeline);

  if (!isAdWritten(ad)) {
    return {
      ok: false,
      refusal: {
        code: "no_creative",
        message: "This Meta ad has no creative text yet, so there is nothing to launch.",
      },
    };
  }

  // THE LINK IS RE-VALIDATED HERE, not trusted from the database. §3.7 says
  // "before every fetch and before every persist" — and sending a URL to Meta
  // as an ad's destination is a THIRD use, which is exactly why it needs
  // saying: an internal address reaching a merchant's live ad is its own
  // problem.
  const rawUrl = pipeline.landingPageUrl ?? request.workspaceWebsiteUrl;
  let linkUrl: string;
  try {
    linkUrl = (await ports.validateUrl(rawUrl)).url;
  } catch {
    return {
      ok: false,
      refusal: {
        code: "bad_link_url",
        message:
          "This ad's landing page is not a public https address, so it was not launched. " +
          "Nothing was created.",
      },
    };
  }

  // The attached image, if this workspace has one. A selected asset that has
  // NOT been uploaded to Meta yet carries no hash, and the absence is passed
  // through honestly rather than substituted — `validateCreative` turns it into
  // the stated missing-image warning, which blocks nothing.
  const selectedAsset = await ports.findSelectedAsset(request.workspaceId, pipeline._id);

  // The merchant's ad set. Absent is not empty — see the port's own note.
  const adSet = await ports.findAdSetPlan(request.workspaceId, pipeline._id);

  // ── THE CAROUSEL'S CARDS ────────────────────────────────────────────────
  //
  // Resolved BEFORE the plan is built, because the plan's shape depends on
  // them: cards present → `child_attachments`; none → the single-image spec.
  // A carousel whose cards cannot be resolved is REFUSED HERE, with the card
  // named — sending it as a single-image ad would spend a merchant's budget on
  // an ad they never approved.
  const adFormat = adFormatFromRow(adRow);
  let carouselCards: CarouselCardInput[] = [];

  // A CAROUSEL IS JUDGED AS A CAROUSEL — never quietly sent as a single image
  // because it has too few cards. `validateAdFormat` is the format's own rule,
  // the one the ad's save uses.
  if (adFormat.format === "carousel") {
    const formatProblems = validateAdFormat(adFormat);
    if (formatProblems.length > 0) {
      return {
        ok: false,
        refusal: {
          code: "plan_invalid",
          message: "This carousel is not ready to send. Nothing was created on your Meta account.",
          problems: formatProblems.map((problem) => ({
            kind: "carousel_card_invalid" as const,
            message: problem.message,
            field: problem.field === "headline" || problem.field === "description" ? ("headline" as const) : undefined,
          })),
        },
      };
    }
  }

  if (adFormat.format === "carousel" && adFormat.cards.length > 0) {
    const resolution = await ports.resolveCards({
      workspaceId: request.workspaceId,
      metaPipelineId: pipeline._id,
      adAccountId: connection.adAccountId,
      cards: adFormat.cards,
      dryRun: request.dryRun,
    });
    if (!resolution.ok) {
      return {
        ok: false,
        refusal: {
          code: "plan_invalid",
          message:
            "This carousel is not ready to send. Nothing was created on your Meta " +
            "account.",
          // Each problem keeps the FIELD it is about, so readiness can send the
          // merchant to the step that fixes it.
          problems: (resolution.issues ?? resolution.problems.map((message: string) => ({ field: undefined, message }))).map(
            (issue) => ({
              kind: "carousel_card_invalid" as const,
              message: issue.message,
              field: issue.field,
            }),
          ),
        },
      };
    }
    carouselCards = resolution.cards;
  }

  // ── THE SINGLE-IMAGE AD'S PICTURE ──────────────────────────────────────
  //
  // The image APPROVED on the Ad images step wins — it is what the screen and
  // the preview show. The legacy "selected" asset is only a fallback for a
  // build made before that step existed. An approved image that cannot be sent
  // is REFUSED here, never dropped: launching without the picture the merchant
  // approved is a silent downgrade.
  let singleImageHash: string | null = null;
  if (adFormat.format !== "carousel" || adFormat.cards.length === 0) {
    const single = await ports.resolveSingleImage({
      workspaceId: request.workspaceId,
      metaPipelineId: pipeline._id,
      adAccountId: connection.adAccountId,
      scopeRef: adFormat.cards[0]?.shopifyProductRef ?? null,
      dryRun: request.dryRun,
    });
    if (!single.ok) {
      return {
        ok: false,
        refusal: {
          code: "plan_invalid",
          message: "This ad's image cannot be sent. Nothing was created on your Meta account.",
          problems: single.problems.map((message: string) => ({
            kind: "image_invalid" as const,
            message,
          })),
        },
      };
    }
    singleImageHash = single.hash;
    // THE SCREEN SHOWS THE PRODUCT'S PHOTO, AND THE LAUNCH CANNOT SEND IT: a
    // Shopify URL this app never stored. Refused with that reason, never sent
    // as an ad with no picture.
    if (single.source === "product_photo" && !selectedAsset?.metaImageHash) {
      return {
        ok: false,
        refusal: {
          code: "plan_invalid",
          message: "This ad's image cannot be sent. Nothing was created on your Meta account.",
          problems: [
            {
              kind: "image_invalid" as const,
              message:
                "The ad shows the product's own photo, which AutoAds AI has not stored, so it " +
                "cannot be sent to Meta. On the Ad images step, approve an image for it.",
            },
          ],
        },
      };
    }
  }

  const creative: CreativeInput = {
    primaryText: ad.primaryText,
    headline: ad.headline,
    description: ad.description,
    callToAction: ad.callToAction,
    linkUrl,
    imageHash: singleImageHash ?? selectedAsset?.metaImageHash ?? null,
  };

  const plan = buildMetaLaunchPlan({
    adAccountId: connection.adAccountId,
    pageId: connection.pageId,
    currencyCode: connection.currencyCode ?? null,
    metaPipelineId: pipeline._id,
    pipelineName: pipeline.name,
    relaunchCount: pipeline.previousMetaCampaignIds?.length ?? 0,
    objective: pipeline.objective,
    budgetDailyMicros: pipeline.budgetDailyMicros,
    locationCode: pipeline.locationCode,
    creative,
    adSet,
    carouselCards,
    // Only a Pixel still verified for THIS ad account counts; Sales is refused
    // by the plan without one.
    pixelId: selectedMetaPixel(connection)?.pixelId ?? null,
  });

  return {
    ok: true,
    assembled: {
      plan,
      adAccountId: connection.adAccountId,
      pageId: connection.pageId,
      currencyCode: connection.currencyCode ?? "",
      creative,
    },
  };
}

/**
 * Ask Meta whether every step of this plan would be accepted. Creates nothing.
 *
 * VALIDATES ONLY THE STEPS THAT CAN BE VALIDATED IN ISOLATION — the campaign
 * and the ad creative. The ad set and the ad reference ids that do not exist
 * yet, and Meta cannot validate a reference to a campaign that has not been
 * created; asking it to would produce a failure about a missing parent rather
 * than about the merchant's own settings. Those two are validated at launch
 * time, immediately before their real create, where their parent id is real.
 *
 * This is stated because a check that silently validated less than it appeared
 * to would be worse than one that validated nothing.
 */
export async function checkMetaLaunch(
  request: MetaLaunchRequest,
  ports: MetaLaunchPorts = defaultMetaLaunchPorts(),
): Promise<
  | { ok: true; plan: MetaLaunchPlan; validatedSteps: MetaStepKind[]; unvalidatedSteps: MetaStepKind[]; assetWarnings: string[] }
  | { ok: false; refusal: MetaLaunchRefusal }
> {
  const assembled = await assembleMetaLaunchPlan(request, ports);
  if (!assembled.ok) return assembled;

  const { plan, adAccountId } = assembled.assembled;

  if (!isSendableMetaPlan(plan)) {
    return {
      ok: false,
      refusal: { code: "plan_invalid", message: "This Meta ad is not ready to launch.", problems: plan.problems },
    };
  }

  // ── 1. WHAT META REPORTS ABOUT THE ACCOUNT AND THE PAGE ────────────────
  // Before any validate-only call, so an unsettled account or a Page this
  // account cannot use is named as itself — not as a creative "permission".
  const assets = await assetGate(request, ports, adAccountId, assembled.assembled.pageId);
  if (assets.refusal) return { ok: false, refusal: assets.refusal };

  const validated: MetaStepKind[] = [];

  for (const step of plan.steps) {
    if (!PREFLIGHT_STEPS.includes(step.kind)) continue;
    const result = await ports.createObject({
      workspaceId: request.workspaceId,
      adAccountId,
      edge: step.edge,
      params: step.params,
      validateOnly: true,
    });
    if (!result.ok) {
      return {
        ok: false,
        refusal: {
          code: "platform",
          message: result.message,
          step: step.kind,
          classifiedCode: result.classified.code,
          retryable: result.classified.retryable,
        },
      };
    }
    validated.push(step.kind);
  }

  return {
    ok: true,
    plan,
    validatedSteps: validated,
    unvalidatedSteps: ["ad_set", "ad"],
    assetWarnings: assets.warnings,
  };
}

/**
 * The asset check, as a gate. Blocking findings refuse; the rest are warnings.
 * A check whose account read FAILED is not a finding — it passes through, and
 * Meta's own validate-only pass (which follows) is still the judge.
 */
async function assetGate(
  request: MetaLaunchRequest,
  ports: MetaLaunchPorts,
  adAccountId: string,
  pageId: string,
): Promise<{ refusal: Extract<MetaLaunchRefusal, { code: "assets" }> | null; warnings: string[] }> {
  if (!ports.checkAssets) return { refusal: null, warnings: [] };
  const check = await ports.checkAssets({ workspaceId: request.workspaceId, adAccountId, pageId });
  if (!check.ok) return { refusal: null, warnings: [] };
  const warnings = check.findings.filter((f) => !f.blocking).map((f) => f.problem);
  if (check.blockers.length === 0) return { refusal: null, warnings };
  return { refusal: { code: "assets", message: check.blockers[0].problem, findings: check.blockers }, warnings };
}

/**
 * The steps Meta can validate before anything exists — the same two
 * `checkMetaLaunch` ("Validate with Meta") sends. One list, so the button and
 * the launch's own preflight cannot check different things.
 */
export const PREFLIGHT_STEPS: readonly MetaStepKind[] = ["campaign", "ad_creative"];

/** Which Graph field each step's reconcile filters on. */
const FILTER_FIELD: Readonly<Record<MetaStepKind, string>> = {
  campaign: "campaign.name",
  ad_set: "adset.name",
  ad_creative: "adcreative.name",
  ad: "ad.name",
};

/**
 * Launch. Reconcile → validate → create → checkpoint, four times.
 *
 * Every exit path either records what exists or records why it stopped, and the
 * change log carries both — `outcome: "failed"` exists so a failed attempt is
 * distinguishable from one never made.
 */
export async function launchMetaCampaign(
  request: MetaLaunchRequest,
  ports: MetaLaunchPorts = defaultMetaLaunchPorts(),
): Promise<MetaLaunchOutcome> {
  const created: MetaStepKind[] = [];
  const adopted: MetaStepKind[] = [];

  // ── our own record first: is this pipeline fully launched already? ──────
  const existing = await ports.findCampaignForPipeline(request.workspaceId, request.metaPipelineId);
  if (existing) {
    const ad = await ports.findAdForCampaign(request.workspaceId, existing._id);
    if (ad) {
      return {
        ok: false,
        created,
        adopted,
        refusal: {
          code: "already_launched",
          message:
            "This Meta ad has already been launched. Launching again would create a " +
            "second campaign spending the same budget.",
          campaign: existing,
        },
      };
    }
    // A campaign exists but no ad does — a PARTIAL launch. Resuming is the
    // correct behaviour, and it is why this is not treated as "already done".
  }

  const assembledResult = await assembleMetaLaunchPlan(request, ports);
  if (!assembledResult.ok) return { ok: false, created, adopted, refusal: assembledResult.refusal };

  const { plan, adAccountId, pageId, currencyCode, creative } = assembledResult.assembled;

  if (!isSendableMetaPlan(plan)) {
    await ports.markLaunchFailed(request.workspaceId, request.metaPipelineId, "plan_invalid");
    return {
      ok: false,
      created,
      adopted,
      refusal: { code: "plan_invalid", message: "This Meta ad is not ready to launch.", problems: plan.problems },
    };
  }

  const ids: Partial<Record<MetaStepKind, string>> = {};
  // A PREVIOUS ATTEMPT'S CHECKPOINT IS THE FIRST RECONCILE. The name lookup
  // below can miss (Meta's filter lags, and a failed read is allowed to
  // proceed — D45), so a retry that relied on it alone could create a second
  // campaign on the same budget. The id we recorded is the stronger evidence.
  let campaignRow: MetaCampaignAttrs | undefined = existing ?? undefined;

  // ── PREFLIGHT: META'S OWN ANSWER, BEFORE THE FIRST CREATE ───────────────
  //
  // Each step used to be validated only immediately before ITS create — so a
  // refusal of the ad creative (a Page permission, #200/1487194, measured
  // 2026-09-24) arrived after the campaign and the ad set already existed.
  // Every LATER step Meta can judge without a parent id — the ad creative — is
  // validated here, validate-only, before anything is created. The campaign
  // needs no preflight: it is the first create, so its own validate in the loop
  // already precedes every mutation. The ad set and the ad reference ids that
  // do not exist yet, so they are validated in the loop, right before creating.
  // The account and Page first — before the creative's validate and before the
  // first create — so a blocker Meta can state about them stops the launch
  // with nothing (further) created.
  const assets = await assetGate(request, ports, adAccountId, pageId);
  if (assets.refusal) {
    await ports.markLaunchFailed(request.workspaceId, request.metaPipelineId, "assets");
    return { ok: false, created, adopted, refusal: assets.refusal };
  }

  const preflighted = new Set<MetaStepKind>();
  for (const step of plan.steps) {
    if (step.kind !== "ad_creative") continue;
    const validation = await ports.createObject({
      workspaceId: request.workspaceId,
      adAccountId,
      edge: step.edge,
      params: injectParentIds(step, ids),
      validateOnly: true,
    });
    if (!validation.ok) {
      return failStep(request, ports, step, validation, campaignRow, created, adopted);
    }
    preflighted.add(step.kind);
  }

  for (const step of plan.steps) {
    const stored = await storedMetaId(request, ports, step.kind, campaignRow);
    if (stored !== null) {
      // Already created AND recorded — adopt it; nothing to validate, create
      // or checkpoint again.
      adopted.push(step.kind);
      ids[step.kind] = stored;
      continue;
    }

    // ── 1. RECONCILE: does Meta already have this object, by name? ────────
    const found = await ports.findObjectByName({
      workspaceId: request.workspaceId,
      adAccountId,
      edge: step.edge,
      filterField: FILTER_FIELD[step.kind],
      name: step.name,
    });

    // A FAILED RECONCILE READ DOES NOT BLOCK THE LAUNCH, and that is a
    // deliberate, uncomfortable trade — the same one the Google side makes. If
    // the read fails we cannot know whether the object exists, so proceeding
    // risks a duplicate and refusing blocks every launch during a Meta outage.
    // It proceeds, because a validate-only call also has to succeed first and
    // the far likelier state is that there is nothing to find.
    let metaId: string | null = found.ok && found.value ? found.value.id : null;

    if (metaId !== null) {
      adopted.push(step.kind);
    } else {
      // ── 2. VALIDATE, then 3. CREATE ────────────────────────────────────
      const params = injectParentIds(step, ids);

      // Already validated by the preflight, with the same payload — not sent twice.
      if (!preflighted.has(step.kind)) {
        const validation = await ports.createObject({
          workspaceId: request.workspaceId,
          adAccountId,
          edge: step.edge,
          params,
          validateOnly: true,
        });
        if (!validation.ok) {
          return failStep(request, ports, step, validation, campaignRow, created, adopted);
        }
      }

      const createResult = await ports.createObject({
        workspaceId: request.workspaceId,
        adAccountId,
        edge: step.edge,
        params,
      });
      if (!createResult.ok) {
        return failStep(request, ports, step, createResult, campaignRow, created, adopted);
      }

      metaId = createResult.value.id;
      created.push(step.kind);
    }

    ids[step.kind] = metaId;

    // ── 4. CHECKPOINT: record the confirmed id before the next call ───────
    campaignRow = await checkpoint({
      request,
      ports,
      step,
      metaId,
      ids,
      plan,
      pageId,
      currencyCode,
      creative,
      campaignRow,
    });
  }

  // Only now, with the ad confirmed and recorded, is this launched.
  await ports.advanceStage(request.workspaceId, request.metaPipelineId, "launched");

  return { ok: true, campaign: campaignRow, created, adopted };
}

/**
 * Inject the real ids earlier steps returned.
 *
 * The pure plan cannot contain them — they do not exist until Meta answers —
 * so this is the one place a plan step becomes a concrete payload.
 */
function injectParentIds(
  step: MetaPlanStep,
  ids: Partial<Record<MetaStepKind, string>>,
): Record<string, unknown> {
  switch (step.kind) {
    case "ad_set":
      return { ...step.params, campaign_id: ids.campaign };
    case "ad":
      return {
        ...step.params,
        adset_id: ids.ad_set,
        creative: { creative_id: ids.ad_creative },
      };
    default:
      return step.params;
  }
}

/** Record the confirmed id for this step, and change-log it. */
async function checkpoint(args: {
  request: MetaLaunchRequest;
  ports: MetaLaunchPorts;
  step: MetaPlanStep;
  metaId: string;
  ids: Partial<Record<MetaStepKind, string>>;
  plan: MetaLaunchPlan;
  pageId: string;
  currencyCode: string;
  creative: CreativeInput;
  campaignRow: MetaCampaignAttrs | undefined;
}): Promise<MetaCampaignAttrs | undefined> {
  const { request, ports, step, metaId, ids, plan, pageId, currencyCode, creative } = args;
  let campaignRow = args.campaignRow;

  if (step.kind === "campaign") {
    campaignRow = await ports.recordCampaign(request.workspaceId, {
      metaPipelineId: request.metaPipelineId,
      metaCampaignId: metaId,
      campaignName: plan.summary.campaignName,
      objective: plan.summary.objective,
      budgetDailyMinorUnits: plan.summary.budgetDailyMinorUnits ?? 0,
      currencyCode,
      locationCode: plan.summary.locationCode,
    });
    await ports.recordChange(request.workspaceId, {
      campaignId: campaignRow._id,
      metaPipelineId: request.metaPipelineId,
      kind: "campaign_created",
      outcome: "applied",
      metaResourceId: metaId,
      actorUserId: request.actorUserId,
      detail: {
        objective: plan.summary.objective,
        budgetDailyMinorUnits: plan.summary.budgetDailyMinorUnits,
        currencyCode,
        createdPaused: true,
      },
    });
    return campaignRow;
  }

  if (!campaignRow) return campaignRow;

  if (step.kind === "ad_set") {
    const adSet = await ports.recordAdSet(request.workspaceId, {
      campaignId: campaignRow._id,
      metaAdSetId: metaId,
      name: plan.summary.adSetName,
      optimizationGoal: plan.summary.optimizationGoal,
      billingEvent: plan.summary.billingEvent,
      budgetDailyMinorUnits: plan.summary.budgetDailyMinorUnits ?? 0,
      targetingSummary: {
        countryCode: plan.summary.countryCode ?? "",
        ageMin: plan.summary.ageMin,
        ageMax: plan.summary.ageMax,
      },
    });
    ids.ad_set = metaId;
    await ports.recordChange(request.workspaceId, {
      campaignId: campaignRow._id,
      metaPipelineId: request.metaPipelineId,
      kind: "ad_set_created",
      outcome: "applied",
      metaResourceId: metaId,
      actorUserId: request.actorUserId,
      detail: {
        adSetId: adSet._id,
        optimizationGoal: plan.summary.optimizationGoal,
        countryCode: plan.summary.countryCode,
        createdPaused: true,
      },
    });
    return campaignRow;
  }

  if (step.kind === "ad_creative") {
    await ports.recordChange(request.workspaceId, {
      campaignId: campaignRow._id,
      metaPipelineId: request.metaPipelineId,
      kind: "ad_creative_created",
      outcome: "applied",
      metaResourceId: metaId,
      actorUserId: request.actorUserId,
      detail: { pageId },
    });
    return campaignRow;
  }

  // step.kind === "ad"
  const adSetRow = await args.ports.findAdSetForCampaign(request.workspaceId, campaignRow._id);
  // REAL counts, from the creative that was actually sent. The first version
  // of this called `creativeCounts` with empty strings and would have recorded
  // 0 for every ad ever launched.
  const counts = creativeCounts(creative);
  await ports.recordAd(request.workspaceId, {
    campaignId: campaignRow._id,
    adSetId: adSetRow?._id ?? "",
    metaAdId: metaId,
    metaAdCreativeId: ids.ad_creative ?? "",
    name: plan.summary.adName,
    pageId,
    callToAction: creative.callToAction,
    primaryTextChars: counts.primaryTextChars,
    headlineChars: counts.headlineChars,
  });
  await ports.recordChange(request.workspaceId, {
    campaignId: campaignRow._id,
    metaPipelineId: request.metaPipelineId,
    kind: "ad_created",
    outcome: "applied",
    metaResourceId: metaId,
    actorUserId: request.actorUserId,
    detail: { createdPaused: true },
  });
  return campaignRow;
}

/**
 * Record a failed step and stop.
 *
 * The CLASSIFIED code, never the provider's text. Anything already created
 * stays — it is recorded, findable by name, and the next attempt adopts it.
 * That is stated in the message, because "nothing was created" would be false
 * for any step after the first.
 */
/**
 * The Meta id a previous attempt created AND recorded for this step, if any.
 * Only the campaign and the ad set have rows before a launch completes; the
 * creative and the ad are recorded together with the ad, which ends a launch.
 */
async function storedMetaId(
  request: MetaLaunchRequest,
  ports: MetaLaunchPorts,
  kind: MetaStepKind,
  campaignRow: MetaCampaignAttrs | undefined,
): Promise<string | null> {
  if (!campaignRow) return null;
  if (kind === "campaign") return campaignRow.metaCampaignId || null;
  if (kind === "ad_set") {
    const adSet = await ports.findAdSetForCampaign(request.workspaceId, campaignRow._id);
    return adSet?.metaAdSetId || null;
  }
  return null;
}

async function failStep(
  request: MetaLaunchRequest,
  ports: MetaLaunchPorts,
  step: MetaPlanStep,
  failure: Extract<MetaApiResult<MetaCreateResult | MetaNamedObject | null>, { ok: false }>,
  campaignRow: MetaCampaignAttrs | undefined,
  created: MetaStepKind[],
  adopted: MetaStepKind[],
): Promise<MetaLaunchOutcome> {
  await ports.recordChange(request.workspaceId, {
    campaignId: campaignRow?._id ?? null,
    metaPipelineId: request.metaPipelineId,
    kind:
      step.kind === "campaign"
        ? "campaign_created"
        : step.kind === "ad_set"
          ? "ad_set_created"
          : step.kind === "ad_creative"
            ? "ad_creative_created"
            : "ad_created",
    outcome: "failed",
    errorCode: failure.classified.code,
    actorUserId: request.actorUserId,
    detail: { step: step.kind, partiallyCreated: created },
  });

  await ports.markLaunchFailed(request.workspaceId, request.metaPipelineId, failure.classified.code);

  // Something exists on Meta if THIS attempt created it OR an earlier one did
  // (a stored campaign row) — "Nothing was created" would be false on a retry.
  const partial = created.length > 0 || Boolean(campaignRow);
  return {
    ok: false,
    campaign: campaignRow,
    created,
    adopted,
    refusal: {
      code: "platform",
      step: step.kind,
      classifiedCode: failure.classified.code,
      retryable: failure.classified.retryable,
      message: partial
        ? `${failure.message} Part of this campaign was already created and is PAUSED, so ` +
          "nothing is spending. Trying again will continue from where it stopped rather " +
          "than creating a duplicate."
        : `${failure.message} Nothing was created.`,
    },
  };
}
