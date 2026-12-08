import { test } from "node:test";
import assert from "node:assert/strict";

import {
  launchMetaCampaign,
  checkMetaLaunch,
  assembleMetaLaunchPlan,
  defaultMetaLaunchPorts,
  type MetaLaunchPorts,
  type MetaLaunchRequest,
} from "./launch";
import { defaultMetaCampaignName, defaultMetaAdSetName } from "./campaign-plan";
import { MICROS_PER_UNIT } from "./budget";
import type { MetaApiResult, MetaCreateResult, MetaNamedObject } from "./api";
import type {
  MetaPipelineAttrs,
  MetaCampaignAttrs,
  MetaAdSetAttrs,
  MetaAdAttrs,
  MetaAdsConnectionAttrs,
} from "../db/models";

// ─────────────────────────────────────────────────────────────────────────────
// THE FOUR-STEP META LAUNCH, DRIVEN BY FIXTURES.
//
// `launchMetaCampaign` takes injectable ports, and this file is the reason:
// the paths that matter most here are the PARTIAL ones — a launch that stops
// after the campaign, a retry that must adopt what already exists rather than
// duplicate it — and none of them is reachable without being able to fail one
// specific Graph call on demand. No token, no network, no database.
//
// What each group asserts, in the order the design cares about:
//
//   · the ORDER — reconcile, validate, create, checkpoint, four times;
//   · RESUMPTION — a second attempt adopts every object that already exists;
//   · PARTIAL FAILURE — what is recorded, what is claimed, and what the
//     merchant is told about money;
//   · D1 — nothing here ever activates anything.
// ─────────────────────────────────────────────────────────────────────────────

const WORKSPACE = "11111111-2222-4333-8444-555555555555";
const PIPELINE_ID = "b1f3c2d4-0000-4000-8000-000000000001";

const REQUEST: MetaLaunchRequest = {
  workspaceId: WORKSPACE,
  metaPipelineId: PIPELINE_ID,
  actorUserId: "user-1",
  workspaceWebsiteUrl: "https://example.com",
};

function pipeline(overrides: Partial<MetaPipelineAttrs> = {}): MetaPipelineAttrs {
  return {
    _id: PIPELINE_ID,
    workspaceId: WORKSPACE,
    name: "Diwali wall art",
    campaignType: "meta_ad",
    objective: "website_traffic",
    stage: "creative_ready",
    budgetDailyMicros: 500 * MICROS_PER_UNIT,
    landingPageUrl: "https://example.com/wall-art",
    locationCode: 2356,
    primaryText: "Handmade wall art, framed and ready to hang.",
    headline: "Framed wall art",
    description: "Free delivery",
    callToAction: "SHOP_NOW",
    lastErrorCode: null,
    lastErrorAt: null,
    createdAt: new Date("2026-09-08T00:00:00.000Z"),
    updatedAt: new Date("2026-09-08T00:00:00.000Z"),
    ...overrides,
  } as MetaPipelineAttrs;
}

function connection(
  overrides: Partial<MetaAdsConnectionAttrs> = {},
): MetaAdsConnectionAttrs {
  return {
    _id: "conn-1",
    workspaceId: WORKSPACE,
    adAccountId: "act_1234567890",
    pageId: "9876543210",
    currencyCode: "INR",
    status: "connected",
    // Presence is all the launch checks; the transport is what decrypts.
    accessTokenEnc: { keyVersion: 1, iv: "aa", ct: "bb", tag: "cc" },
    connectedAt: new Date("2026-09-01T00:00:00.000Z"),
    connectedByUserId: "user-1",
    updatedAt: new Date("2026-09-01T00:00:00.000Z"),
    ...overrides,
  } as unknown as MetaAdsConnectionAttrs;
}

interface Recorded {
  calls: string[];
  changes: { kind: string; outcome: string; metaResourceId: string | null }[];
  campaign: MetaCampaignAttrs | null;
  adSet: MetaAdSetAttrs | null;
  ad: MetaAdAttrs | null;
  stages: string[];
  failures: string[];
  createBodies: { edge: string; validateOnly: boolean; params: Record<string, unknown> }[];
}

const FAILURE = (message: string): MetaApiResult<never> => ({
  ok: false,
  code: "http",
  classified: {
    // A real code from the closed set — the classifier never invents one.
    code: "rate_limited",
    message,
    requiresReconnect: false,
    retryable: true,
  },
  message,
});

interface HarnessOptions {
  pipelineDoc?: MetaPipelineAttrs | null;
  connectionDoc?: MetaAdsConnectionAttrs | null;
  /** Objects Meta already has, keyed by name — drives the reconcile. */
  existingByName?: Record<string, string>;
  /** Edges whose reconcile READ should fail. */
  reconcileFailsOn?: string[];
  /** Edge → the attempt at which the create should fail (1 = validate). */
  failCreateOn?: string;
  /** An existing local campaign row, for the resume paths. */
  localCampaign?: MetaCampaignAttrs | null;
  localAd?: MetaAdAttrs | null;
  urlThrows?: boolean;
  /** Step 6d: the image the merchant selected, already uploaded to Meta. */
  selectedAsset?: { metaImageHash: string | null } | null;
  /** Step 6e: the merchant's ad set. Absent = never opened. */
  adSetPlan?: Record<string, unknown> | null;
  /** The carousel's resolved cards, for the multi-product path. */
  resolveCards?: MetaLaunchPorts["resolveCards"];
  /** Step 6g: the merchant's ad. Absent = the pre-6g fallback. */
  adPlan?: Record<string, unknown> | null;
}

function harness(options: HarnessOptions = {}): { ports: MetaLaunchPorts; log: Recorded } {
  const log: Recorded = {
    calls: [],
    changes: [],
    campaign: options.localCampaign ?? null,
    adSet: null,
    ad: options.localAd ?? null,
    stages: [],
    failures: [],
    createBodies: [],
  };
  let idCounter = 0;

  const ports: MetaLaunchPorts = {
    // A SINGLE-IMAGE AD NEVER REACHES THIS. Every fixture here is one, so the
    // default refuses loudly rather than quietly returning no cards — a
    // carousel that resolved to an empty list would silently become a
    // single-image ad, which is the exact defect the port exists to prevent.
    resolveCards: options.resolveCards ??
      (async () => ({ ok: false, problems: ["no card resolver in this fixture"] })),
    findPipeline: async () =>
      options.pipelineDoc === undefined ? pipeline() : options.pipelineDoc,
    findConnection: async () =>
      options.connectionDoc === undefined ? connection() : options.connectionDoc,
    findSelectedAsset: async () =>
      (options.selectedAsset ?? null) as never,
    // No image approved on the Ad images step in these fixtures, so the legacy
    // selected asset above stays the source — every assertion is unchanged.
    resolveSingleImage: async () => ({ ok: true, hash: null, source: "none" }),
    // Step 6e. `null` is a campaign whose ad set has never been opened, which
    // is what every fixture in this file is — so the plan falls back to Step
    // 6c's fixed targeting and every assertion below is unchanged by it.
    findAdSetPlan: async () => (options.adSetPlan ?? null) as never,
    // Step 6g. `null` is a campaign written before the Ad had its own row —
    // which every fixture in this file is — so `adPlanFromRow` falls back to
    // the pipeline's own creative fields and every assertion below is
    // unchanged by the move.
    findAdPlan: async () => (options.adPlan ?? null) as never,
    findCampaignForPipeline: async () => log.campaign,
    findCampaignByMetaId: async () => log.campaign,
    findAdSetForCampaign: async () => log.adSet,
    findAdForCampaign: async () => log.ad,

    recordCampaign: async (workspaceId, input) => {
      assert.equal(workspaceId, WORKSPACE, "every write is workspace-scoped");
      log.calls.push("record:campaign");
      log.campaign = {
        _id: "local-campaign-1",
        workspaceId,
        metaPipelineId: input.metaPipelineId,
        metaCampaignId: input.metaCampaignId,
        campaignName: input.campaignName,
        objective: input.objective,
        budgetDailyMinorUnits: input.budgetDailyMinorUnits,
        currencyCode: input.currencyCode,
        locationCode: input.locationCode ?? null,
        localStatus: "paused",
        statusConfirmedAt: new Date(),
        launchedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      } as MetaCampaignAttrs;
      return log.campaign;
    },
    recordAdSet: async (workspaceId, input) => {
      log.calls.push("record:ad_set");
      log.adSet = {
        _id: "local-adset-1",
        workspaceId,
        campaignId: input.campaignId,
        metaAdSetId: input.metaAdSetId,
        name: input.name,
        optimizationGoal: input.optimizationGoal,
        billingEvent: input.billingEvent,
        budgetDailyMinorUnits: input.budgetDailyMinorUnits,
        targetingSummary: input.targetingSummary,
        localStatus: "paused",
        statusConfirmedAt: new Date(),
        createdAt: new Date(),
      } as MetaAdSetAttrs;
      return log.adSet;
    },
    recordAd: async (workspaceId, input) => {
      log.calls.push("record:ad");
      log.ad = {
        _id: "local-ad-1",
        workspaceId,
        campaignId: input.campaignId,
        adSetId: input.adSetId,
        metaAdId: input.metaAdId,
        metaAdCreativeId: input.metaAdCreativeId,
        name: input.name,
        pageId: input.pageId,
        callToAction: input.callToAction,
        primaryTextChars: input.primaryTextChars,
        headlineChars: input.headlineChars,
        localStatus: "paused",
        statusConfirmedAt: new Date(),
        createdAt: new Date(),
      } as MetaAdAttrs;
      return log.ad;
    },
    recordChange: async (_workspaceId, entry) => {
      log.changes.push({
        kind: entry.kind,
        outcome: entry.outcome,
        metaResourceId: entry.metaResourceId ?? null,
      });
    },
    markLaunchFailed: async (_workspaceId, _id, code) => {
      log.failures.push(code);
    },
    advanceStage: async (_workspaceId, _id, stage) => {
      log.stages.push(stage);
      return null;
    },

    findObjectByName: async ({ edge, name }): Promise<MetaApiResult<MetaNamedObject | null>> => {
      log.calls.push(`reconcile:${edge}`);
      if (options.reconcileFailsOn?.includes(edge)) return FAILURE("reconcile read failed");
      const id = options.existingByName?.[name];
      return { ok: true, value: id ? { id, name } : null };
    },

    createObject: async ({ edge, params, validateOnly }): Promise<MetaApiResult<MetaCreateResult>> => {
      log.calls.push(`${validateOnly ? "validate" : "create"}:${edge}`);
      log.createBodies.push({ edge, validateOnly: Boolean(validateOnly), params });
      if (options.failCreateOn === edge) return FAILURE("Meta refused this step.");
      if (validateOnly) return { ok: true, value: { id: "" } };
      idCounter += 1;
      return { ok: true, value: { id: `meta-${edge}-${idCounter}` } };
    },

    validateUrl: async (url) => {
      if (options.urlThrows) throw new Error("not a public https url");
      return { url };
    },
  };

  return { ports, log };
}

// ── the happy path, and the ORDER of it ─────────────────────────────────────

test("A COMPLETE LAUNCH IS reconcile → validate → create → checkpoint, FOUR TIMES", () => {
  return (async () => {
    const { ports, log } = harness();
    const outcome = await launchMetaCampaign(REQUEST, ports);

    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.created, ["campaign", "ad_set", "ad_creative", "ad"]);
    assert.deepEqual(outcome.adopted, []);

    // The exact sequence. A checkpoint that landed AFTER the next create would
    // lose the id on a crash between them, which is the whole failure mode
    // this design exists for — so the order is asserted, not just the set.
    assert.deepEqual(log.calls, [
      // THE PREFLIGHT: Meta judges the ad creative before anything is created.
      "validate:adcreatives",
      "reconcile:campaigns",
      "validate:campaigns",
      "create:campaigns",
      "record:campaign",
      "reconcile:adsets",
      "validate:adsets",
      "create:adsets",
      "record:ad_set",
      "reconcile:adcreatives",
      "create:adcreatives",
      "reconcile:ads",
      "validate:ads",
      "create:ads",
      "record:ad",
    ]);
  })();
});

test("A VALIDATE-ONLY CALL PRECEDES EVERY REAL CREATE, with the SAME payload", () => {
  return (async () => {
    const { ports, log } = harness();
    await launchMetaCampaign(REQUEST, ports);

    for (const edge of ["campaigns", "adsets", "adcreatives", "ads"]) {
      const forEdge = log.createBodies.filter((b) => b.edge === edge);
      assert.equal(forEdge.length, 2, `${edge}: one validate and one create`);
      assert.equal(forEdge[0].validateOnly, true, `${edge}: the validate comes first`);
      assert.equal(forEdge[1].validateOnly, false);
      // A dry run of a DIFFERENT payload is a dry run of nothing.
      assert.deepEqual(forEdge[0].params, forEdge[1].params, `${edge}: same body both times`);
    }
  })();
});

test("THE REAL PARENT IDS ARE INJECTED — the ad set names the campaign it got", () => {
  return (async () => {
    const { ports, log } = harness();
    await launchMetaCampaign(REQUEST, ports);

    const adSet = log.createBodies.find((b) => b.edge === "adsets" && !b.validateOnly);
    const ad = log.createBodies.find((b) => b.edge === "ads" && !b.validateOnly);
    assert.equal(adSet?.params.campaign_id, "meta-campaigns-1");
    assert.equal(ad?.params.adset_id, "meta-adsets-2");
    assert.deepEqual(ad?.params.creative, { creative_id: "meta-adcreatives-3" });

    // The campaign create carries no parent — nothing to inject.
    const campaign = log.createBodies.find((b) => b.edge === "campaigns");
    assert.equal(campaign?.params.campaign_id, undefined);
  })();
});

test("the pipeline is marked `launched` ONLY after the ad is recorded", () => {
  return (async () => {
    const { ports, log } = harness();
    await launchMetaCampaign(REQUEST, ports);
    assert.deepEqual(log.stages, ["launched"]);
    assert.equal(log.calls.indexOf("record:ad") < log.calls.length, true);
    assert.equal(log.calls[log.calls.length - 1], "record:ad");
  })();
});

test("EVERY STEP IS CHANGE-LOGGED AS APPLIED, with Meta's own id", () => {
  return (async () => {
    const { ports, log } = harness();
    await launchMetaCampaign(REQUEST, ports);
    assert.deepEqual(log.changes, [
      { kind: "campaign_created", outcome: "applied", metaResourceId: "meta-campaigns-1" },
      { kind: "ad_set_created", outcome: "applied", metaResourceId: "meta-adsets-2" },
      { kind: "ad_creative_created", outcome: "applied", metaResourceId: "meta-adcreatives-3" },
      { kind: "ad_created", outcome: "applied", metaResourceId: "meta-ads-4" },
    ]);
  })();
});

test("THE AD RECORDS REAL ASSET COUNTS, NOT ZEROS", () => {
  return (async () => {
    // The first version of the checkpoint counted empty strings and would have
    // recorded 0 for every ad ever launched — a stored number that looks
    // measured and is not.
    const { ports, log } = harness();
    await launchMetaCampaign(REQUEST, ports);
    assert.equal(log.ad?.primaryTextChars, 44);
    assert.equal(log.ad?.headlineChars, 15);
    assert.equal(log.ad?.callToAction, "SHOP_NOW");
    assert.equal(log.ad?.pageId, "9876543210");
    // The ad points at the creative object and its own ad set.
    assert.equal(log.ad?.metaAdCreativeId, "meta-adcreatives-3");
    assert.equal(log.ad?.adSetId, "local-adset-1");
  })();
});

test("the campaign checkpoint stores the settings WE SENT, in minor units", () => {
  return (async () => {
    const { ports, log } = harness();
    await launchMetaCampaign(REQUEST, ports);
    assert.equal(log.campaign?.budgetDailyMinorUnits, 50_000);
    assert.equal(log.campaign?.currencyCode, "INR");
    assert.equal(log.campaign?.objective, "OUTCOME_TRAFFIC");
    assert.equal(log.campaign?.campaignName, defaultMetaCampaignName(PIPELINE_ID, "Diwali wall art"));
    assert.equal(log.campaign?.localStatus, "paused");
  })();
});

test("D1: NOTHING IN A LAUNCH EVER SENDS `ACTIVE`", () => {
  return (async () => {
    const { ports, log } = harness();
    await launchMetaCampaign(REQUEST, ports);
    assert.doesNotMatch(JSON.stringify(log.createBodies), /ACTIVE/);
    for (const body of log.createBodies) {
      if (body.edge === "adcreatives") continue;
      assert.equal(body.params.status, "PAUSED", `${body.edge} must be created PAUSED`);
    }
  })();
});

// ── resumption: the reason the reconcile runs at every step ─────────────────

test("A RETRY ADOPTS WHAT EXISTS AND CREATES ONLY THE REST", () => {
  return (async () => {
    // Meta already has the campaign and the ad set from a previous attempt.
    const { ports, log } = harness({
      existingByName: {
        [defaultMetaCampaignName(PIPELINE_ID, "Diwali wall art")]: "existing-campaign",
        [defaultMetaAdSetName(PIPELINE_ID)]: "existing-adset",
      },
    });
    const outcome = await launchMetaCampaign(REQUEST, ports);

    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.adopted, ["campaign", "ad_set"]);
    assert.deepEqual(outcome.created, ["ad_creative", "ad"]);

    // NOT CREATED AGAIN — the property that stops a resumed launch from
    // becoming a second campaign spending the same budget.
    assert.equal(log.calls.includes("create:campaigns"), false);
    assert.equal(log.calls.includes("create:adsets"), false);
    // …and an adopted step still needs no validate call, because nothing is sent.
    assert.equal(log.calls.includes("validate:campaigns"), false);

    // The adopted ids are what the ad is built against.
    const ad = log.createBodies.find((b) => b.edge === "ads" && !b.validateOnly);
    assert.equal((ad?.params as { adset_id?: string }).adset_id, "existing-adset");
    assert.equal(log.campaign?.metaCampaignId, "existing-campaign");
  })();
});

test("a local campaign with NO ad is a PARTIAL launch and is resumed, not refused", () => {
  return (async () => {
    const { ports, log } = harness({
      localCampaign: {
        _id: "local-campaign-1",
        workspaceId: WORKSPACE,
        metaPipelineId: PIPELINE_ID,
        metaCampaignId: "existing-campaign",
      } as MetaCampaignAttrs,
      existingByName: {
        [defaultMetaCampaignName(PIPELINE_ID, "Diwali wall art")]: "existing-campaign",
      },
    });
    const outcome = await launchMetaCampaign(REQUEST, ports);
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.adopted, ["campaign"]);
    assert.deepEqual(outcome.created, ["ad_set", "ad_creative", "ad"]);
    assert.deepEqual(log.stages, ["launched"]);
  })();
});

test("A FULLY LAUNCHED PIPELINE IS REFUSED BEFORE ANY GRAPH CALL", () => {
  return (async () => {
    const { ports, log } = harness({
      localCampaign: { _id: "local-campaign-1", workspaceId: WORKSPACE } as MetaCampaignAttrs,
      localAd: { _id: "local-ad-1", workspaceId: WORKSPACE } as MetaAdAttrs,
    });
    const outcome = await launchMetaCampaign(REQUEST, ports);

    assert.equal(outcome.ok, false);
    assert.equal(outcome.refusal?.code, "already_launched");
    assert.match(outcome.refusal?.message ?? "", /second campaign spending the same budget/);
    // Nothing was read from or sent to Meta — the refusal costs no quota.
    assert.deepEqual(log.calls, []);
    assert.deepEqual(log.changes, []);
  })();
});

test("A FAILED RECONCILE READ DOES NOT BLOCK THE LAUNCH", () => {
  return (async () => {
    // The uncomfortable trade, stated in the module: a read failure means we
    // cannot know whether the object exists. Refusing would block every launch
    // during a Meta outage; the validate-only call still has to pass first.
    const { ports, log } = harness({ reconcileFailsOn: ["campaigns"] });
    const outcome = await launchMetaCampaign(REQUEST, ports);
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.adopted, []);
    assert.equal(log.calls.includes("create:campaigns"), true);
  })();
});

// ── partial failure: what is recorded, and what the merchant is told ────────

test("A FAILURE PART WAY STOPS, RECORDS THE STEP, AND SAYS PART EXISTS", () => {
  return (async () => {
    // The AD is the step no preflight can reach (it needs the ad set's real id),
    // so it is where a part-way failure can still happen.
    const { ports, log } = harness({ failCreateOn: "ads" });
    const outcome = await launchMetaCampaign(REQUEST, ports);

    assert.equal(outcome.ok, false);
    assert.equal(outcome.refusal?.code, "platform");
    assert.equal(outcome.refusal?.code === "platform" && outcome.refusal.step, "ad");
    assert.deepEqual(outcome.created, ["campaign", "ad_set", "ad_creative"]);

    // The merchant is told the truth about money: something exists, it is
    // PAUSED, and a retry continues rather than duplicating.
    const message = outcome.refusal?.message ?? "";
    assert.match(message, /Part of this campaign was already created and is PAUSED/);
    assert.match(message, /nothing is spending/);
    assert.match(message, /continue from where it stopped/);
    assert.doesNotMatch(message, /Nothing was created/);

    // The failed step is change-logged as FAILED, so an attempt that happened
    // is distinguishable from one that never did.
    assert.deepEqual(log.changes.at(-1), {
      kind: "ad_created",
      outcome: "failed",
      metaResourceId: null,
    });
    assert.deepEqual(log.failures, ["rate_limited"]);
    // NOT launched — a campaign with no ad serves nothing.
    assert.deepEqual(log.stages, []);
  })();
});

test("A FAILURE AT THE FIRST STEP SAYS NOTHING WAS CREATED, and that is true", () => {
  return (async () => {
    const { ports, log } = harness({ failCreateOn: "campaigns" });
    const outcome = await launchMetaCampaign(REQUEST, ports);
    assert.equal(outcome.ok, false);
    assert.deepEqual(outcome.created, []);
    assert.match(outcome.refusal?.message ?? "", /Nothing was created/);
    assert.equal(log.campaign, null);
    assert.deepEqual(log.changes, [
      { kind: "campaign_created", outcome: "failed", metaResourceId: null },
    ]);
  })();
});

test("a failure carries the CLASSIFIED code and its retryability, never a payload", () => {
  return (async () => {
    const { ports } = harness({ failCreateOn: "adsets" });
    const outcome = await launchMetaCampaign(REQUEST, ports);
    assert.equal(outcome.refusal?.code, "platform");
    if (outcome.refusal?.code !== "platform") return;
    assert.equal(outcome.refusal.classifiedCode, "rate_limited");
    assert.equal(outcome.refusal.retryable, true);
  })();
});

test("THE VALIDATE-ONLY PASS FAILING MEANS NOTHING WAS CREATED AT THAT STEP", () => {
  return (async () => {
    // `failCreateOn` fails both the validate and the create for that edge, so
    // the launch stops at the validate — before Meta creates anything.
    const { ports, log } = harness({ failCreateOn: "adsets" });
    await launchMetaCampaign(REQUEST, ports);
    assert.equal(log.calls.includes("validate:adsets"), true);
    assert.equal(log.calls.includes("create:adsets"), false);
    assert.equal(log.adSet, null);
  })();
});

// ── the refusals that never reach Meta at all ──────────────────────────────

test("a missing pipeline, connection, account or creative refuses BEFORE any call", () => {
  return (async () => {
    const cases: [string, HarnessOptions][] = [
      ["pipeline_missing", { pipelineDoc: null }],
      ["no_connection", { connectionDoc: null }],
      ["no_connection", { connectionDoc: connection({ accessTokenEnc: undefined }) }],
      ["no_account", { connectionDoc: connection({ adAccountId: undefined }) }],
      ["no_account", { connectionDoc: connection({ pageId: undefined }) }],
      ["no_creative", { pipelineDoc: pipeline({ headline: undefined }) }],
      ["bad_link_url", { urlThrows: true }],
    ];

    for (const [expected, options] of cases) {
      const { ports, log } = harness(options);
      const outcome = await launchMetaCampaign(REQUEST, ports);
      assert.equal(outcome.ok, false, expected);
      assert.equal(outcome.refusal?.code, expected);
      assert.deepEqual(log.calls, [], `${expected} must cost no Graph call`);
      assert.deepEqual(log.stages, [], `${expected} must not advance the pipeline`);
    }
  })();
});

test("a refusal with nothing created says so, in words a merchant can trust", () => {
  return (async () => {
    const { ports } = harness({ urlThrows: true });
    const outcome = await launchMetaCampaign(REQUEST, ports);
    assert.match(outcome.refusal?.message ?? "", /Nothing was created/);
  })();
});

test("AN UNSENDABLE PLAN IS REFUSED WITH EVERY PROBLEM, AND NOTHING IS SENT", () => {
  return (async () => {
    const { ports, log } = harness({
      pipelineDoc: pipeline({ locationCode: undefined, objective: "sales" }),
    });
    const outcome = await launchMetaCampaign(REQUEST, ports);

    assert.equal(outcome.refusal?.code, "plan_invalid");
    if (outcome.refusal?.code !== "plan_invalid") return;
    assert.deepEqual(
      outcome.refusal.problems.map((p) => p.kind).sort(),
      ["no_geo_target", "objective_unavailable"],
    );
    assert.deepEqual(log.calls, [], "an invalid plan costs no quota");
    // Recorded as a failed launch so the pipeline shows why.
    assert.deepEqual(log.failures, ["plan_invalid"]);
    assert.deepEqual(log.stages, []);
  })();
});

test("THE LINK IS RE-VALIDATED AT LAUNCH, not trusted from the database", () => {
  return (async () => {
    const seen: string[] = [];
    const { ports } = harness();
    const wrapped: MetaLaunchPorts = {
      ...ports,
      validateUrl: async (url) => {
        seen.push(url);
        return { url };
      },
    };
    await launchMetaCampaign(REQUEST, wrapped);
    assert.deepEqual(seen, ["https://example.com/wall-art"]);
  })();
});

test("a pipeline with no landing page falls back to the WORKSPACE's own site", () => {
  return (async () => {
    const { ports } = harness({ pipelineDoc: pipeline({ landingPageUrl: undefined }) });
    const assembled = await assembleMetaLaunchPlan(REQUEST, ports);
    assert.equal(assembled.ok, true);
    if (!assembled.ok) return;
    const spec = assembled.assembled.plan.steps[2].params.object_story_spec as {
      link_data: { link: string };
    };
    assert.equal(spec.link_data.link, "https://example.com");
  })();
});

// ── the pre-launch check ───────────────────────────────────────────────────

test("THE CHECK CREATES NOTHING — every call it makes is validate-only", () => {
  return (async () => {
    const { ports, log } = harness();
    const check = await checkMetaLaunch(REQUEST, ports);

    assert.equal(check.ok, true);
    for (const body of log.createBodies) {
      assert.equal(body.validateOnly, true, `${body.edge} must be validate-only in a check`);
    }
    assert.deepEqual(log.changes, [], "a check changes nothing, so it logs nothing");
    assert.equal(log.campaign, null);
    assert.deepEqual(log.stages, []);
  })();
});

test("THE CHECK SAYS WHICH STEPS IT COULD NOT VALIDATE", () => {
  return (async () => {
    // The ad set and the ad reference ids that do not exist yet. A check that
    // silently validated less than it appeared to would be worse than one that
    // validated nothing, so the response names both halves.
    const { ports, log } = harness();
    const check = await checkMetaLaunch(REQUEST, ports);
    assert.equal(check.ok, true);
    if (!check.ok) return;
    assert.deepEqual(check.validatedSteps, ["campaign", "ad_creative"]);
    assert.deepEqual(check.unvalidatedSteps, ["ad_set", "ad"]);
    assert.deepEqual(log.calls, ["validate:campaigns", "validate:adcreatives"]);
  })();
});

test("the check reports Meta's refusal of a validatable step, with the step named", () => {
  return (async () => {
    const { ports } = harness({ failCreateOn: "campaigns" });
    const check = await checkMetaLaunch(REQUEST, ports);
    assert.equal(check.ok, false);
    if (check.ok) return;
    assert.equal(check.refusal.code, "platform");
    assert.equal(check.refusal.code === "platform" && check.refusal.step, "campaign");
  })();
});

test("the check and the launch assemble THE SAME PLAN", () => {
  return (async () => {
    // A check that built its own view would be a second implementation free to
    // disagree with what is actually sent.
    const { ports } = harness();
    const check = await checkMetaLaunch(REQUEST, ports);
    const assembled = await assembleMetaLaunchPlan(REQUEST, ports);
    assert.equal(check.ok && assembled.ok, true);
    if (!check.ok || !assembled.ok) return;
    assert.deepEqual(check.plan, assembled.assembled.plan);
  })();
});

test("the check surfaces plan problems without calling Meta", () => {
  return (async () => {
    const { ports, log } = harness({ pipelineDoc: pipeline({ locationCode: undefined }) });
    const check = await checkMetaLaunch(REQUEST, ports);
    assert.equal(check.ok, false);
    if (check.ok) return;
    assert.equal(check.refusal.code, "plan_invalid");
    assert.deepEqual(log.calls, []);
  })();
});

// ── the attached image (Step 6d) ────────────────────────────────────────────

test("A SELECTED, UPLOADED IMAGE REACHES THE AD CREATIVE'S STORY SPEC", () => {
  return (async () => {
    const { ports, log } = harness({ selectedAsset: { metaImageHash: "hash-from-meta" } });
    const outcome = await launchMetaCampaign(REQUEST, ports);
    assert.equal(outcome.ok, true);

    const creativeCreate = log.createBodies.find(
      (b) => b.edge === "adcreatives" && !b.validateOnly,
    );
    const spec = creativeCreate?.params.object_story_spec as {
      link_data: Record<string, unknown>;
    };
    assert.equal(spec.link_data.image_hash, "hash-from-meta");
  })();
});

test("A SELECTED IMAGE WITH NO META HASH IS NOT CLAIMED — the key is omitted", () => {
  return (async () => {
    // An asset the merchant selected but never uploaded has no hash. Passing a
    // placeholder would make Meta resolve a nonexistent image; omitting it
    // leaves the stated missing-image warning instead.
    const { ports, log } = harness({ selectedAsset: { metaImageHash: null } });
    const outcome = await launchMetaCampaign(REQUEST, ports);
    assert.equal(outcome.ok, true);

    const creativeCreate = log.createBodies.find(
      (b) => b.edge === "adcreatives" && !b.validateOnly,
    );
    const spec = creativeCreate?.params.object_story_spec as {
      link_data: Record<string, unknown>;
    };
    assert.equal("image_hash" in spec.link_data, false);
  })();
});

test("NO IMAGE DOES NOT BLOCK A LAUNCH, and the check reports the warning", () => {
  return (async () => {
    const { ports } = harness({ selectedAsset: null });
    const check = await checkMetaLaunch(REQUEST, ports);
    assert.equal(check.ok, true);
    if (!check.ok) return;
    assert.equal(check.plan.problems.length, 0);
    assert.ok(
      check.plan.warnings.some((w) => w.field === "image"),
      "the merchant must be told there is no image",
    );
  })();
});

test("the launch reads the selected asset with THIS workspace's id", () => {
  return (async () => {
    const seen: string[] = [];
    const { ports } = harness();
    const wrapped: MetaLaunchPorts = {
      ...ports,
      findSelectedAsset: async (workspaceId) => {
        seen.push(workspaceId);
        return null;
      },
    };
    await launchMetaCampaign(REQUEST, wrapped);
    assert.deepEqual(seen, [WORKSPACE]);
  })();
});

// ── THE FINAL STATE AFTER A REAL RUN (2026-09-24: campaign created, ad set refused) ──

import { metaLaunchState } from "./launch-state";

/** What the screens would read back after this run — the shared state model over the rows it wrote. */
function finalState(
  log: Recorded,
  outcome: Awaited<ReturnType<typeof launchMetaCampaign>>,
) {
  const refusalStep = outcome.refusal && "step" in outcome.refusal ? outcome.refusal.step : null;
  return metaLaunchState({
    stage: log.failures.length > 0 ? "launch_failed" : log.stages.includes("launched") ? "launched" : "launch_pending",
    hasCampaign: Boolean(log.campaign),
    hasAdSet: Boolean(log.adSet),
    hasAd: Boolean(log.ad),
    lastErrorCode: log.failures.at(-1) ?? null,
    failedStep: refusalStep === "ad_creative" ? "ad" : (refusalStep as "campaign" | "ad_set" | "ad" | null),
    jobStatus: outcome.ok ? "succeeded" : "failed",
  });
}

test("1. CAMPAIGN SUCCEEDS, AD SET FAILS → FAILED, never launched", async () => {
  const { ports, log } = harness({ failCreateOn: "adsets" });
  const outcome = await launchMetaCampaign(REQUEST, ports);

  assert.equal(outcome.ok, false);
  assert.ok(log.campaign, "the campaign was created and recorded");
  assert.equal(log.adSet, null);
  assert.equal(log.ad, null);
  assert.ok(!log.stages.includes("launched"), "the pipeline is never marked launched");

  const state = finalState(log, outcome);
  assert.equal(state.state, "failed");
  assert.deepEqual(state.created, ["campaign"], "only what exists is claimed");
  assert.equal(state.failedStep, "ad_set");
  assert.equal(state.resumable, true);
  assert.match(state.failureMessage ?? "", /stopped at the ad set/);
  assert.match(state.failureMessage ?? "", /reuses it and creates only what is missing/);
});

test("2. CAMPAIGN + AD SET SUCCEED, AD FAILS → FAILED, never launched", async () => {
  const { ports, log } = harness({ failCreateOn: "ads" });
  const outcome = await launchMetaCampaign(REQUEST, ports);

  assert.equal(outcome.ok, false);
  assert.ok(log.campaign && log.adSet, "campaign and ad set exist");
  assert.equal(log.ad, null);
  assert.ok(!log.stages.includes("launched"));

  const state = finalState(log, outcome);
  assert.equal(state.state, "failed");
  assert.deepEqual(state.created, ["campaign", "ad_set"]);
  assert.equal(state.failedStep, "ad");
});

test("3. ALL THREE SUCCEED → LAUNCHED, and only then", async () => {
  const { ports, log } = harness();
  const outcome = await launchMetaCampaign(REQUEST, ports);

  assert.equal(outcome.ok, true);
  assert.ok(log.campaign && log.adSet && log.ad);
  assert.ok(log.stages.includes("launched"));
  const state = finalState(log, outcome);
  assert.equal(state.state, "launched");
  assert.deepEqual(state.created, ["campaign", "ad_set", "ad"]);
  assert.equal(state.failureMessage, null);
});

test("7. A RETRY AFTER A PARTIAL LAUNCH REUSES THE CAMPAIGN — nothing is created twice", async () => {
  // First run: campaign created, ad set refused.
  const first = harness({ failCreateOn: "adsets" });
  await launchMetaCampaign(REQUEST, first.ports);
  const campaign = first.log.campaign;
  assert.ok(campaign);

  // Retry with the stored campaign row present and nothing failing.
  const retry = harness({ localCampaign: campaign });
  const outcome = await launchMetaCampaign(REQUEST, retry.ports);
  assert.equal(outcome.ok, true);
  assert.ok(!outcome.created.includes("campaign"), "the campaign is adopted, not re-created");
  assert.equal(finalState(retry.log, outcome).state, "launched");
});

// ── 2026-09-24: the ad creative refused AFTER the campaign and ad set existed ──

test("PREFLIGHT: META REFUSING THE AD CREATIVE STOPS THE LAUNCH BEFORE ANY CREATE", () => {
  return (async () => {
    // Meta refuses the creative at validate time (#200/1487194 in the incident).
    const { ports, log } = harness({ failCreateOn: "adcreatives" });
    const outcome = await launchMetaCampaign(REQUEST, ports);

    assert.equal(outcome.ok, false);
    assert.equal(outcome.refusal?.code === "platform" && outcome.refusal.step, "ad_creative");
    // NOTHING was created — no campaign, no ad set.
    assert.deepEqual(outcome.created, []);
    assert.equal(log.calls.some((c) => c.startsWith("create:")), false, log.calls.join(","));
    // The only Meta call was the validate-only one.
    assert.deepEqual(log.calls, ["validate:adcreatives"]);
    assert.equal(log.createBodies.every((b) => b.validateOnly), true);
    assert.deepEqual(log.stages, []);
    assert.deepEqual(log.failures, ["rate_limited"]);
    assert.match(outcome.refusal?.message ?? "", /Nothing was created/);
  })();
});

test("PREFLIGHT: valid permissions pass, and the creative is not validated twice", () => {
  return (async () => {
    const { ports, log } = harness();
    const outcome = await launchMetaCampaign(REQUEST, ports);
    assert.equal(outcome.ok, true);
    assert.equal(log.calls.filter((c) => c === "validate:adcreatives").length, 1);
    // …and it runs before the FIRST mutation.
    assert.ok(log.calls.indexOf("validate:adcreatives") < log.calls.indexOf("create:campaigns"));
  })();
});

// ── the Page permission Meta refuses at the ad creative (#200/1487194) ──────

function refuseCreativeForPermission(ports: MetaLaunchPorts): MetaLaunchPorts {
  const inner = ports.createObject;
  return {
    ...ports,
    createObject: async (input) =>
      input.edge === "adcreatives"
        ? ({
            ok: false,
            code: "http",
            classified: {
              code: "permission_denied",
              message: "Meta will not let this ad account create ads for your Facebook Page.",
              requiresReconnect: false,
              retryable: false,
            },
            message: "Meta will not let this ad account create ads for your Facebook Page.",
          } as MetaApiResult<never>)
        : inner(input),
  };
}

test("1. VALIDATE WITH META: a refused ad-creative permission is reported, and nothing is created", () => {
  return (async () => {
    const { ports, log } = harness();
    const check = await checkMetaLaunch(REQUEST, refuseCreativeForPermission(ports));
    assert.equal(check.ok, false);
    if (check.ok) return;
    assert.equal(check.refusal.code === "platform" && check.refusal.step, "ad_creative");
    assert.equal(check.refusal.code === "platform" && check.refusal.classifiedCode, "permission_denied");
    // 3. no mutation: validate-only calls, nothing recorded.
    assert.equal(log.createBodies.every((b) => b.validateOnly), true);
    assert.equal(log.calls.some((c) => c.startsWith("create:") || c.startsWith("record:")), false);
    assert.deepEqual(log.changes, []);
  })();
});

test("4. THE LAUNCH ITSELF re-checks the creative permission before its FIRST create", () => {
  return (async () => {
    const { ports, log } = harness();
    const outcome = await launchMetaCampaign(REQUEST, refuseCreativeForPermission(ports));
    assert.equal(outcome.ok, false);
    assert.equal(outcome.refusal?.code === "platform" && outcome.refusal.classifiedCode, "permission_denied");
    // The incident created the campaign AND the ad set first. Now: nothing.
    assert.deepEqual(outcome.created, []);
    assert.equal(log.calls.includes("create:campaigns"), false);
    assert.equal(log.calls.includes("create:adsets"), false);
    assert.equal(log.campaign, null);
  })();
});

// ── THE ASSET PREFLIGHT (2026-09-25): the ad account and Page, before anything ──

function withAssets(
  ports: MetaLaunchPorts,
  findings: { kind: "account_status" | "page_relationship" | "page_not_available"; field: string; problem: string; blocking: boolean }[],
  seen: { calls: number } = { calls: 0 },
): MetaLaunchPorts {
  return {
    ...ports,
    checkAssets: async (input) => {
      seen.calls += 1;
      assert.equal(input.workspaceId, WORKSPACE, "the check is scoped to this workspace");
      assert.equal(input.pageId, "9876543210", "the SAVED Page is what is checked");
      return {
        ok: true,
        account: { id: "act_1234567890", accountId: "1234567890", name: "Ads", currencyCode: "INR", timeZone: "Asia/Kolkata", status: 3, disableReason: 0, business: { id: "111", name: "Biz" } },
        page: { id: "9876543210", name: "Page", business: { id: "111", name: "Biz" }, tasks: ["ADVERTISE"] },
        pair: null,
        findings,
        blockers: findings.filter((f) => f.blocking),
      };
    },
  };
}

const UNSETTLED = { kind: "account_status" as const, field: "Ad account status — Unsettled — unpaid balance", problem: "Meta reports this ad account as unsettled: it has an unpaid balance…", blocking: true };
const MISMATCH = { kind: "page_relationship" as const, field: "Facebook Page and ad account", problem: "\"Page\" belongs to another business and has not been shared with it.", blocking: true };

test("ASSETS: 'Validate with Meta' stops on an unsettled account BEFORE any validate-only call", async () => {
  const { ports, log } = harness();
  const check = await checkMetaLaunch(REQUEST, withAssets(ports, [UNSETTLED]));
  assert.equal(check.ok, false);
  if (check.ok) return;
  assert.equal(check.refusal.code, "assets");
  assert.deepEqual(log.createBodies, [], "not even a validate-only call was sent");
});

test("ASSETS: the LAUNCH stops on an incompatible Page before its first create — nothing is created", async () => {
  const { ports, log } = harness();
  const seen = { calls: 0 };
  const outcome = await launchMetaCampaign(REQUEST, withAssets(ports, [MISMATCH], seen));
  assert.equal(outcome.ok, false);
  assert.equal(outcome.refusal?.code, "assets");
  assert.equal(seen.calls, 1);
  assert.deepEqual(outcome.created, []);
  assert.deepEqual(log.createBodies, [], "no create and no validate reached Meta");
  assert.equal(log.calls.some((c) => c.startsWith("reconcile:")), false);
  assert.deepEqual(log.changes, []);
  assert.deepEqual(log.failures, ["assets"], "recorded as an asset failure, NOT as a token/permission failure");
});

test("ASSETS: a warning (e.g. a grace period) does not block, and the launch proceeds to Meta's own checks", async () => {
  const { ports, log } = harness();
  const check = await checkMetaLaunch(REQUEST, withAssets(ports, [{ ...UNSETTLED, blocking: false, problem: "grace period" }]));
  assert.equal(check.ok, true);
  if (!check.ok) return;
  assert.deepEqual(check.assetWarnings, ["grace period"]);
  assert.ok(log.createBodies.length > 0 && log.createBodies.every((b) => b.validateOnly));
});

test("ASSETS: the production ports always run the asset check", () => {
  assert.equal(typeof defaultMetaLaunchPorts().checkAssets, "function");
});
