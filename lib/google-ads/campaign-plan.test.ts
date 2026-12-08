import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildLaunchPlan,
  asValidateOnly,
  isSendablePlan,
  defaultCampaignName,
  defaultBudgetName,
  defaultAdGroupName,
  MAX_KEYWORDS_PER_LAUNCH,
  type LaunchPlanInput,
  type PlanAdGroup,
} from "./campaign-plan";
import { prepareKeywords } from "../keywords/match-types";

const CUSTOMER = "1234567890";
const PIPELINE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const HEADLINES = ["Buy handmade candles", "Free shipping in India", "Shop soy candles"];
const DESCRIPTIONS = [
  "Hand-poured soy candles made in small batches. Free delivery over 999.",
  "Clean-burning, long-lasting scents. Shop the collection today.",
];

/** One ad group, so a test that does not care about structure can ignore it. */
function adGroup(overrides: Partial<PlanAdGroup> = {}): PlanAdGroup {
  return {
    name: defaultAdGroupName(PIPELINE),
    finalUrl: null,
    keywords: prepareKeywords([
      { text: "soy candles", matchType: "exact" },
      { text: "handmade candles", matchType: "phrase" },
    ]).accepted.map((keyword) => ({ ...keyword, adGroupName: defaultAdGroupName(PIPELINE) })),
    headlines: HEADLINES,
    descriptions: DESCRIPTIONS,
    ...overrides,
  };
}

function input(overrides: Partial<LaunchPlanInput> = {}): LaunchPlanInput {
  return {
    customerId: CUSTOMER,
    pipelineId: PIPELINE,
    campaignType: "rsa",
    objective: "website_traffic",
    campaignName: defaultCampaignName(PIPELINE, "Candles"),
    budgetName: defaultBudgetName(PIPELINE),
    budgetDailyMicros: 500_000_000,
    locationCode: 2356,
    adGroups: [adGroup()],
    finalUrl: "https://example.com/candles",
    ...overrides,
  };
}

/** Pull the one operation of a given kind out of the batch. */
function op(plan: ReturnType<typeof buildLaunchPlan>, key: string): Record<string, unknown> {
  const found = plan.body.mutateOperations.find((entry) => key in entry);
  assert.ok(found, `no ${key} in the batch`);
  return (found as Record<string, Record<string, unknown>>)[key].create as Record<string, unknown>;
}

// ── the batch is atomic ─────────────────────────────────────────────────────

test("THE BATCH IS ATOMIC — partialFailure is FALSE", () => {
  // `true` would apply whatever succeeded and report the rest, leaving exactly
  // the partial state (a budget with no campaign, a campaign with no ad) that
  // this design exists to prevent. The reference's sequential creates left an
  // orphaned budget in a real account.
  const plan = buildLaunchPlan(input());
  assert.equal(plan.body.partialFailure, false);
});

test("only resource NAMES come back — never mutable objects", () => {
  // `MUTABLE_RESOURCE` would return whole Google objects, which §3.5.2 classes
  // AVOID and which we have nowhere to put.
  assert.equal(buildLaunchPlan(input()).body.responseContentType, "RESOURCE_NAME_ONLY");
});

test("the operations are in dependency order and use temp resource names", () => {
  const plan = buildLaunchPlan(input());
  const keys = plan.body.mutateOperations.map((entry) => Object.keys(entry)[0]);

  assert.deepEqual(keys.slice(0, 4), [
    "campaignBudgetOperation",
    "campaignOperation",
    "campaignCriterionOperation",
    "adGroupOperation",
  ]);
  assert.equal(keys.at(-1), "adGroupAdOperation");

  // The campaign points at the budget's TEMP name, which is what lets one
  // atomic call create both.
  const budget = op(plan, "campaignBudgetOperation");
  const campaign = op(plan, "campaignOperation");
  assert.equal(campaign.campaignBudget, budget.resourceName);
  assert.match(String(budget.resourceName), /^customers\/1234567890\/campaignBudgets\/-\d+$/);
});

// ── the budget bug ──────────────────────────────────────────────────────────

test("THE BUDGET IS EXPLICITLY NOT SHARED — this is the maximize_conversions fix", () => {
  // Omitting the field makes Google default it to SHARED. A shared budget is
  // accepted under target_spend, which is why it went unnoticed in the
  // reference, and REJECTED under maximize_conversions ("Bidding strategy type
  // is incompatible with shared budget") — so every Sales and Leads launch
  // failed at campaign creation.
  for (const objective of ["sales", "leads", "website_traffic"] as const) {
    const budget = op(buildLaunchPlan(input({ objective })), "campaignBudgetOperation");
    assert.equal(budget.explicitlyShared, false, objective);
  }
});

test("the budget amount is sent as a STRING of micros, unrounded", () => {
  // Google's REST API takes int64 as a string; a JS number would lose precision
  // at large values and a float would be rejected.
  const budget = op(buildLaunchPlan(input({ budgetDailyMicros: 123_456_789 })), "campaignBudgetOperation");
  assert.equal(budget.amountMicros, "123456789");
});

// ── the campaign ────────────────────────────────────────────────────────────

test("THE CAMPAIGN IS CREATED PAUSED — money never moves as a side effect", () => {
  // Pausing the campaign alone guarantees zero serving and zero spend
  // regardless of ad group or ad status, so those stay ENABLED and one Resume
  // makes the whole thing live.
  const plan = buildLaunchPlan(input());
  assert.equal(op(plan, "campaignOperation").status, "PAUSED");
  assert.equal(op(plan, "adGroupOperation").status, "ENABLED");
  assert.equal(op(plan, "adGroupAdOperation").status, "ENABLED");
});

test("sales and leads send maximize_conversions and NO target CPA", () => {
  // A target CPA is a separate promise needing conversion history to keep.
  for (const objective of ["sales", "leads"] as const) {
    const campaign = op(buildLaunchPlan(input({ objective })), "campaignOperation");
    assert.deepEqual(campaign.maximizeConversions, {}, objective);
    assert.equal("targetSpend" in campaign, false, objective);
    const blob = JSON.stringify(campaign);
    assert.equal(/targetCpa/i.test(blob), false, `${objective} sent a target CPA`);
  }
});

test("sales and leads produce BYTE-IDENTICAL campaign operations", () => {
  // The strongest form of "they are the same path": not just the same strategy
  // name, the same payload.
  const sales = op(buildLaunchPlan(input({ objective: "sales" })), "campaignOperation");
  const leads = op(buildLaunchPlan(input({ objective: "leads" })), "campaignOperation");
  assert.deepEqual(sales, leads);
});

test("website_traffic sends target_spend", () => {
  const campaign = op(buildLaunchPlan(input({ objective: "website_traffic" })), "campaignOperation");
  assert.deepEqual(campaign.targetSpend, {});
  assert.equal("maximizeConversions" in campaign, false);
});

test("THE DISPLAY NETWORK IS OFF on a Search campaign", () => {
  // The Display Network on a Search campaign spends a Search budget on display
  // inventory using Search ad copy. A merchant who asked for Search did not
  // ask for that.
  const settings = op(buildLaunchPlan(input()), "campaignOperation").networkSettings as Record<
    string,
    unknown
  >;
  assert.equal(settings.targetGoogleSearch, true);
  assert.equal(settings.targetSearchNetwork, true);
  assert.equal(settings.targetContentNetwork, false);
  assert.equal(settings.targetPartnerSearchNetwork, false);
});

test("the EU political advertising declaration is present", () => {
  // Omitting it is a rejection for EEA-served campaigns.
  assert.equal(
    op(buildLaunchPlan(input()), "campaignOperation").containsEuPoliticalAdvertising,
    "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
  );
});

// ── the geo target ──────────────────────────────────────────────────────────

test("THE CHOSEN MARKET IS SENT, AND A MISSING ONE MAKES THE PLAN UNSENDABLE", () => {
  const withGeo = buildLaunchPlan(input({ locationCode: 2356 }));
  assert.equal(
    (op(withGeo, "campaignCriterionOperation").location as Record<string, unknown>).geoTargetConstant,
    "geoTargetConstants/2356",
  );
  assert.equal(isSendablePlan(withGeo), true);
  assert.deepEqual(withGeo.summary.locationCodes, [2356]);
});

test("NO GEO TARGET → a problem, no criterion, and NOT a default", () => {
  // The reference's bug in one assertion: an absent market must never become
  // a campaign that serves somewhere nobody chose.
  for (const missing of [null, undefined]) {
    const plan = buildLaunchPlan(input({ locationCode: missing }));
    assert.equal(isSendablePlan(plan), false);
    assert.ok(plan.problems.some((p) => p.kind === "no_geo_target"));
    assert.equal(
      plan.body.mutateOperations.some((entry) => "campaignCriterionOperation" in entry),
      false,
      "an untargeted campaign must not carry a criterion operation",
    );
    assert.equal(plan.summary.locationCodes[0] ?? null, null);
    // And no country appears anywhere in the batch.
    assert.equal(/geoTargetConstants/.test(JSON.stringify(plan.body)), false);
  }
});

// ── the keywords ────────────────────────────────────────────────────────────

test("every keyword becomes one criterion with Google's match-type enum", () => {
  const plan = buildLaunchPlan(input());
  const criteria = plan.body.mutateOperations.filter((e) => "adGroupCriterionOperation" in e);
  assert.equal(criteria.length, 2);

  const first = (criteria[0] as Record<string, Record<string, unknown>>)
    .adGroupCriterionOperation.create as Record<string, unknown>;
  assert.deepEqual(first.keyword, { text: "soy candles", matchType: "EXACT" });
  assert.equal(first.status, "ENABLED");
  // Attached to the ad group's temp name.
  assert.equal(first.adGroup, op(plan, "adGroupOperation").resourceName);
});

test("no keywords makes the plan unsendable — a campaign that cannot serve", () => {
  const plan = buildLaunchPlan(input({ adGroups: [adGroup({ keywords: [] })] }));
  assert.equal(isSendablePlan(plan), false);
  assert.ok(plan.problems.some((p) => p.kind === "no_keywords"));
});

test("NO AD GROUPS AT ALL is its own refusal, not an empty success", () => {
  // A campaign with no ad group is accepted by Google and can never show an ad,
  // so it is refused here rather than created and left silently inert.
  const plan = buildLaunchPlan(input({ adGroups: [] }));
  assert.equal(isSendablePlan(plan), false);
  assert.ok(plan.problems.some((p) => p.kind === "no_ad_groups"));
});

test("too many keywords is refused with the count and the limit", () => {
  const many = prepareKeywords(
    Array.from({ length: MAX_KEYWORDS_PER_LAUNCH + 1 }, (_, i) => ({
      text: `keyword number ${i}`,
      matchType: "broad" as const,
    })),
  ).accepted;

  const plan = buildLaunchPlan(input({ adGroups: [adGroup({ keywords: many.map((k) => ({ ...k, adGroupName: defaultAdGroupName(PIPELINE) })) })] }));
  assert.equal(isSendablePlan(plan), false);
  const problem = plan.problems.find((p) => p.kind === "too_many_keywords");
  assert.ok(problem && problem.kind === "too_many_keywords");
  assert.equal(problem.count, MAX_KEYWORDS_PER_LAUNCH + 1);
  assert.equal(problem.max, MAX_KEYWORDS_PER_LAUNCH);
});

// ── the ad ──────────────────────────────────────────────────────────────────

test("the RSA carries the assets and the final URL", () => {
  const ad = op(buildLaunchPlan(input()), "adGroupAdOperation").ad as Record<string, unknown>;
  assert.deepEqual(ad.finalUrls, ["https://example.com/candles"]);
  const rsa = ad.responsiveSearchAd as { headlines: unknown[]; descriptions: unknown[] };
  assert.equal(rsa.headlines.length, 3);
  assert.equal(rsa.descriptions.length, 2);
  assert.deepEqual(rsa.headlines[0], { text: "Buy handmade candles" });
});

test("BAD ASSETS MAKE THE PLAN UNSENDABLE, with the merchant-facing sentence", () => {
  // Reported through the SAME `describeProblem` the copy form uses, so the two
  // cannot word it differently.
  const plan = buildLaunchPlan(
    input({ adGroups: [adGroup({ headlines: ["a".repeat(40), "b", "c"] })] }),
  );
  assert.equal(isSendablePlan(plan), false);
  const problem = plan.problems.find((p) => p.kind === "rsa_asset");
  assert.ok(problem && problem.kind === "rsa_asset");
  assert.match(problem.message, /Headline 1 is 40 characters; Google allows 30/);
  // NAMED BY AD GROUP, because a multi-group campaign has several RSAs and
  // "a headline is too long" without saying which group is not actionable.
  assert.match(problem.message, /Ad group \[pipeline/);
});

// ── the budget gate ─────────────────────────────────────────────────────────

test("a missing, fractional or below-minimum budget is refused, never defaulted", () => {
  for (const bad of [0, -1, 500.5, Number.NaN]) {
    const plan = buildLaunchPlan(input({ budgetDailyMicros: bad }));
    assert.equal(isSendablePlan(plan), false, String(bad));
    assert.ok(plan.problems.some((p) => p.kind === "bad_budget"), String(bad));
  }
});

// ── the type gate ───────────────────────────────────────────────────────────

test("A SHOPPING REQUEST NEVER QUIETLY BUILDS A SEARCH CAMPAIGN", () => {
  // The worst possible outcome would be succeeding on the wrong campaign type:
  // it would spend. Now that Shopping and Performance Max ARE built, the
  // guarantee is stronger than a refusal — the channel type in the batch is the
  // one that was asked for, and it is asserted per type rather than assumed.
  const channels = { rsa: "SEARCH", shopping: "SHOPPING", pmax: "PERFORMANCE_MAX" } as const;
  for (const [campaignType, channel] of Object.entries(channels)) {
    const plan = buildLaunchPlan(
      input({
        campaignType: campaignType as keyof typeof channels,
        merchantCenterId: "555555",
        adGroups: [campaignType === "rsa" ? adGroup() : adGroup({ keywords: [] })],
      }),
    );
    assert.equal(op(plan, "campaignOperation").advertisingChannelType, channel, campaignType);
  }
});

test("SHOPPING AND PERFORMANCE MAX ARE REFUSED WITHOUT MERCHANT CENTER", () => {
  // Both source their products from a feed. Without one the campaign is created,
  // serves nothing, and reports no error — so it is refused before it exists.
  for (const campaignType of ["shopping", "pmax"] as const) {
    const plan = buildLaunchPlan(
      input({ campaignType, merchantCenterId: null, adGroups: [adGroup({ keywords: [] })] }),
    );
    assert.equal(isSendablePlan(plan), false, campaignType);
    const problem = plan.problems.find((p) => p.kind === "no_merchant_center");
    assert.ok(problem, campaignType);
    assert.match(problem.message, /Nothing was created/i);
  }
});

test("SEARCH NEVER REQUIRES MERCHANT CENTER — the Search-only Workspace shape", () => {
  const plan = buildLaunchPlan(input({ merchantCenterId: null }));
  assert.equal(
    plan.problems.some((p) => p.kind === "no_merchant_center"),
    false,
  );
  assert.equal(isSendablePlan(plan), true);
});

// ── validate-only ───────────────────────────────────────────────────────────

test("VALIDATE-ONLY IS THE SAME BODY WITH ONE FLAG FLIPPED", () => {
  // So the pre-launch check is Google's own answer about the exact batch that
  // will be sent, not our guess about a similar one.
  const plan = buildLaunchPlan(input());
  const dry = asValidateOnly(plan.body);

  assert.equal(plan.body.validateOnly, false);
  assert.equal(dry.validateOnly, true);
  assert.deepEqual(dry.mutateOperations, plan.body.mutateOperations);
  assert.equal(dry.partialFailure, false);
  // The original is not mutated — the same plan is used twice.
  assert.equal(plan.body.validateOnly, false);
});

// ── determinism, which the reconcile depends on ─────────────────────────────

test("NAMES ARE DETERMINISTIC — the reconcile finds a previous attempt by name", () => {
  // A timestamped name would make every retry unfindable and turn the atomic
  // batch's one weakness (Google succeeded, our write failed) into a guaranteed
  // double-spend.
  assert.equal(defaultCampaignName(PIPELINE, "Candles"), defaultCampaignName(PIPELINE, "Candles"));
  assert.equal(defaultBudgetName(PIPELINE), defaultBudgetName(PIPELINE));
  assert.equal(defaultAdGroupName(PIPELINE), defaultAdGroupName(PIPELINE));
  assert.match(defaultCampaignName(PIPELINE), new RegExp(PIPELINE));

  // Two builds of the same input produce the same batch, byte for byte.
  assert.deepEqual(buildLaunchPlan(input()).body, buildLaunchPlan(input()).body);
});

test("names are capped at Google's 255-character limit", () => {
  const long = "x".repeat(400);
  assert.ok(defaultCampaignName(PIPELINE, long).length <= 255);
  assert.ok(defaultBudgetName(PIPELINE).length <= 255);
});

test("two pipelines never produce the same campaign name", () => {
  const other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  assert.notEqual(defaultCampaignName(PIPELINE, "Same"), defaultCampaignName(other, "Same"));
});

// ── no credential, ever ─────────────────────────────────────────────────────

test("THE PLAN CONTAINS NO CREDENTIAL — it is data, built without one", () => {
  // The plan is JSON that gets persisted nowhere and sent once, but it is also
  // the thing a diagnostic would dump. It is built from a customer id and
  // nothing else secret.
  const blob = JSON.stringify(buildLaunchPlan(input()));
  for (const marker of [
    "refreshToken",
    "accessToken",
    "Bearer",
    "developer-token",
    "ciphertext",
    "1//",
    "ya29.",
  ]) {
    assert.equal(blob.includes(marker), false, `the plan contains "${marker}"`);
  }
});

test("the summary reports what will be created, for the change log", () => {
  const plan = buildLaunchPlan(input({ objective: "sales" }));
  assert.deepEqual(plan.summary, {
    campaignType: "rsa",
    campaignName: defaultCampaignName(PIPELINE, "Candles"),
    biddingStrategy: "MAXIMIZE_CONVERSIONS",
    budgetDailyMicros: 500_000_000,
    locationCodes: [2356],
    languageCodes: [],
    adGroups: [
      {
        name: defaultAdGroupName(PIPELINE),
        keywordCount: 2,
        headlineCount: 3,
        descriptionCount: 2,
      },
    ],
    keywordCount: 2,
    negativeCount: 0,
    assetCount: 0,
    // The metering figure (D37): a mutate batch costs N operations, not one.
    // Budget + campaign + geo criterion + ad group + 2 keywords + the RSA.
    operationCount: 7,
    merchantCenterId: null,
  });
});

test("a plan with problems still returns a body, for diagnostics", () => {
  // The caller refuses on `problems`; returning no body would make a failed
  // pre-launch check impossible to inspect.
  const plan = buildLaunchPlan(
    input({ locationCode: null, adGroups: [adGroup({ keywords: [] })] }),
  );
  assert.ok(plan.problems.length >= 2);
  assert.ok(plan.body.mutateOperations.length > 0);
});
