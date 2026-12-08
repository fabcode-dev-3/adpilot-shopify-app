import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildMetaLaunchPlan,
  isSendableMetaPlan,
  creativeCounts,
  defaultMetaCampaignName,
  defaultMetaAdSetName,
  defaultMetaAdName,
  defaultMetaCreativeName,
  DEFAULT_AGE_MIN,
  DEFAULT_AGE_MAX,
  type MetaLaunchPlanInput,
} from "./campaign-plan";
import { MICROS_PER_UNIT } from "./budget";
import type { CreativeInput } from "./ad-creative";

// ─────────────────────────────────────────────────────────────────────────────
// THE META LAUNCH PLAN. Pure — no network, no credential, no clock.
//
// Four properties are load-bearing, and each has cost a reference project
// money or would have:
//
//   1. NO DEFAULT ANYWHERE. Not a geo target, not a currency exponent, not a
//      creative asset. The reference geo-targeted EVERY Search campaign at
//      whatever country an env var named; it did not fail, it spent.
//   2. EVERY OBJECT IS CREATED PAUSED. Money never moves as a side effect of
//      a build.
//   3. EVERY NAME IS DETERMINISTIC PER PIPELINE. Meta's launch is four
//      separate creates, so a half-built campaign is the ordinary consequence
//      of one failed request — and a timestamped name would make it
//      unfindable, turning that into a guaranteed duplicate.
//   4. NO `promoted_object`, EVER. The objectives that need one are refused,
//      and the plan must not smuggle one in behind that gate.
// ─────────────────────────────────────────────────────────────────────────────

const CREATIVE: CreativeInput = {
  primaryText: "Handmade wall art, framed and ready to hang.",
  headline: "Framed wall art",
  description: "Free delivery",
  callToAction: "SHOP_NOW",
  linkUrl: "https://example.com/wall-art",
  /** Step 6d. Absent, this adds a missing-image warning — asserted below. */
  imageHash: "abc123hash",
};

const INPUT: MetaLaunchPlanInput = {
  adAccountId: "act_1234567890",
  pageId: "9876543210",
  currencyCode: "INR",
  metaPipelineId: "b1f3c2d4-0000-4000-8000-000000000001",
  pipelineName: "Diwali wall art",
  objective: "website_traffic",
  budgetDailyMicros: 500 * MICROS_PER_UNIT,
  locationCode: 2356, // India
  creative: CREATIVE,
};

test("a complete input produces a sendable four-step plan, in order", () => {
  const plan = buildMetaLaunchPlan(INPUT);
  assert.deepEqual(plan.problems, []);
  assert.equal(isSendableMetaPlan(plan), true);
  assert.deepEqual(
    plan.steps.map((s) => s.kind),
    ["campaign", "ad_set", "ad_creative", "ad"],
  );
  // The order is the DEPENDENCY order — each step needs the id the previous
  // one returned, so a reordering is a broken launch, not a style change.
  assert.deepEqual(
    plan.steps.map((s) => s.edge),
    ["campaigns", "adsets", "adcreatives", "ads"],
  );
});

test("EVERY OBJECT IS CREATED PAUSED — money never moves as a side effect", () => {
  const plan = buildMetaLaunchPlan(INPUT);
  for (const step of plan.steps) {
    if (step.kind === "ad_creative") continue; // a creative has no status
    assert.equal(step.params.status, "PAUSED", `${step.kind} must be created PAUSED`);
  }
  // And nothing anywhere in the plan asks for ACTIVE.
  assert.doesNotMatch(JSON.stringify(plan.steps), /ACTIVE/);
});

test("THE CAMPAIGN CARRIES NO BUDGET — Meta rejects a budget at both levels", () => {
  const [campaign, adSet] = buildMetaLaunchPlan(INPUT).steps;
  assert.equal(campaign.params.daily_budget, undefined);
  assert.equal(campaign.params.lifetime_budget, undefined);
  // …and the flag Meta requires when a campaign carries none of its own.
  assert.equal(campaign.params.is_adset_budget_sharing_enabled, false);
  // The budget lives on the ad set, converted with the ACCOUNT'S exponent:
  // ₹500/day = 50,000 paise.
  assert.equal(adSet.params.daily_budget, 50_000);
});

test("the budget uses the account's currency exponent, not a flat ×100", () => {
  // ¥5,000/day on a JPY account is 5,000 minor units. A flat ×100 would send
  // 500,000 — the reference's bug, reaching the ad set this time.
  const plan = buildMetaLaunchPlan({
    ...INPUT,
    currencyCode: "JPY",
    budgetDailyMicros: 5_000 * MICROS_PER_UNIT,
  });
  assert.deepEqual(plan.problems, []);
  assert.equal(plan.steps[1].params.daily_budget, 5_000);
  assert.equal(plan.summary.budgetDailyMinorUnits, 5_000);
});

test("NO GEO DEFAULT AT ANY LAYER — an absent market is a stated problem", () => {
  for (const locationCode of [null, undefined]) {
    const plan = buildMetaLaunchPlan({ ...INPUT, locationCode });
    assert.equal(isSendableMetaPlan(plan), false);
    assert.deepEqual(
      plan.problems.map((p) => p.kind),
      ["no_geo_target"],
    );
    // Nothing invented a country to send.
    assert.equal(plan.summary.countryCode, null);
    const targeting = plan.steps[1].params.targeting as Record<string, unknown>;
    assert.equal(targeting.geo_locations, undefined);
  }
});

test("a market outside the offered list is refused rather than mapped by guess", () => {
  const plan = buildMetaLaunchPlan({ ...INPUT, locationCode: 999_999 });
  assert.deepEqual(
    plan.problems.map((p) => p.kind),
    ["unknown_country"],
  );
  assert.match(plan.problems[0].message, /will not guess one/);
});

test("the chosen market becomes a country code Meta recognises", () => {
  const plan = buildMetaLaunchPlan(INPUT);
  assert.equal(plan.summary.countryCode, "IN");
  assert.equal(plan.summary.locationCode, 2356);
  // `targeting_automation` JOINED THIS PAYLOAD IN STEP 6e, and its presence is
  // the point rather than an incidental addition: Meta's own default for a new
  // ad set is Advantage+ audience ON, so omitting the key would hand the
  // decision to Meta and widen past the targeting a merchant chose. Sending
  // `0` explicitly pins it — the same class as
  // `is_adset_budget_sharing_enabled: false` two lines up in the campaign step.
  assert.deepEqual(plan.steps[1].params.targeting, {
    geo_locations: { countries: ["IN"] },
    age_min: DEFAULT_AGE_MIN,
    age_max: DEFAULT_AGE_MAX,
    targeting_automation: { advantage_audience: 0 },
  });
  // And with no ad set saved, nothing else was added: no placement key, no
  // gender key and no schedule, which is what Step 6c sent.
  const adSetParams = plan.steps[1].params;
  assert.equal("start_time" in adSetParams, false);
  assert.equal("end_time" in adSetParams, false);
  assert.equal(
    (plan.steps[1].params.targeting as Record<string, unknown>).genders,
    undefined,
  );
  assert.equal(
    (plan.steps[1].params.targeting as Record<string, unknown>).publisher_platforms,
    undefined,
  );
  // One picker serves both platforms: the stored value is still Google's id.
  const us = buildMetaLaunchPlan({ ...INPUT, locationCode: 2840 });
  assert.equal(us.summary.countryCode, "US");
});

test("AN OBJECTIVE NEEDING A PROMOTED OBJECT IS A PROBLEM, AND NONE IS SENT", () => {
  for (const objective of ["sales", "leads"] as const) {
    const plan = buildMetaLaunchPlan({ ...INPUT, objective });
    assert.equal(isSendableMetaPlan(plan), false);
    assert.ok(plan.problems.some((p) => p.kind === "objective_unavailable"));
    // The gate is not the only defence: no step carries a promoted object even
    // in the refused plan, so a caller ignoring `problems` still cannot send
    // an ad set optimising against nothing.
    assert.doesNotMatch(JSON.stringify(plan.steps), /promoted_object|pixel_id/i);
  }
});

test("NO PLAN EVER CARRIES A PROMOTED OBJECT, FOR ANY OBJECTIVE", () => {
  for (const objective of ["website_traffic", "leads", "sales"] as const) {
    const plan = buildMetaLaunchPlan({ ...INPUT, objective });
    for (const step of plan.steps) {
      assert.equal(step.params.promoted_object, undefined, `${objective}/${step.kind}`);
    }
  }
});

test("a missing Page is a problem, and the creative spec is then not built", () => {
  const plan = buildMetaLaunchPlan({ ...INPUT, pageId: null });
  assert.ok(plan.problems.some((p) => p.kind === "no_page"));
  assert.match(plan.problems.find((p) => p.kind === "no_page")?.message ?? "", /runs from a Page/);
  assert.equal(plan.steps[2].params.object_story_spec, undefined);
  assert.equal(plan.summary.pageId, null);
});

test("creative problems arrive as plan problems, with the merchant's sentence", () => {
  const plan = buildMetaLaunchPlan({
    ...INPUT,
    creative: { ...CREATIVE, headline: "" },
  });
  assert.equal(isSendableMetaPlan(plan), false);
  const creativeProblems = plan.problems.filter((p) => p.kind === "creative");
  assert.equal(creativeProblems.length, 1);
  assert.match(creativeProblems[0].message, /Headline is blank/);
});

test("EVERY PROBLEM IS COLLECTED — one pass, not one at a time", () => {
  const plan = buildMetaLaunchPlan({
    ...INPUT,
    objective: "sales",
    pageId: null,
    locationCode: null,
    currencyCode: "ZZZ",
    creative: { ...CREATIVE, primaryText: "" },
  });
  assert.deepEqual(
    plan.problems.map((p) => p.kind).sort(),
    ["bad_budget", "creative", "no_geo_target", "no_page", "objective_unavailable"],
  );
});

test("A RENDERING WARNING NEVER BLOCKS A LAUNCH", () => {
  const plan = buildMetaLaunchPlan({
    ...INPUT,
    creative: { ...CREATIVE, headline: "h".repeat(60) },
  });
  assert.deepEqual(plan.problems, []);
  assert.equal(isSendableMetaPlan(plan), true);
  assert.equal(plan.warnings.length, 1);
});

test("steps are returned even for an unsendable plan — for diagnostics only", () => {
  const plan = buildMetaLaunchPlan({ ...INPUT, locationCode: null });
  assert.equal(plan.steps.length, 4, "a caller must still be able to show what was intended");
  assert.equal(isSendableMetaPlan(plan), false, "and it must not be sendable");
});

// ── the deterministic names ─────────────────────────────────────────────────

test("THE CAMPAIGN IS SENT UNDER EXACTLY ITS SAVED NAME — no id suffix", () => {
  const plan = buildMetaLaunchPlan({ ...INPUT, pipelineName: "Test-meta" });
  const campaign = plan.steps.find((s) => s.kind === "campaign");
  assert.equal(campaign?.params.name, "Test-meta");
  assert.equal(plan.summary.campaignName, "Test-meta");
});

test("EVERY OTHER NAME EMBEDS THE PIPELINE ID AND NOTHING TIME-VARYING", () => {
  const id = INPUT.metaPipelineId;
  assert.doesNotMatch(defaultMetaCampaignName(id, INPUT.pipelineName), /\[meta /);
  const names = [
    defaultMetaAdSetName(id),
    defaultMetaAdName(id),
    defaultMetaCreativeName(id),
  ];
  for (const name of names) {
    assert.ok(name.includes(id), `"${name}" must be findable by pipeline id`);
    assert.doesNotMatch(name, /\d{4}-\d{2}-\d{2}|\d{13}/, `"${name}" must carry no timestamp`);
  }
  // Distinct per object, so a reconcile filter cannot match the wrong one.
  assert.equal(new Set(names).size, 3);
});

test("names are STABLE across calls — the reconcile depends on it", () => {
  const first = buildMetaLaunchPlan(INPUT).steps.map((s) => s.name);
  const second = buildMetaLaunchPlan(INPUT).steps.map((s) => s.name);
  assert.deepEqual(first, second);
});

test("a step's `name` is the name actually sent, so the reconcile can find it", () => {
  for (const step of buildMetaLaunchPlan(INPUT).steps) {
    assert.equal(step.params.name, step.name, `${step.kind}'s sent name must match its key`);
  }
});

test("a long merchant label is truncated to Meta's cap", () => {
  const name = defaultMetaCampaignName(INPUT.metaPipelineId, "x".repeat(400));
  assert.equal(name, "x".repeat(200));
});

test("an absent or blank label gets a plain name, never the id", () => {
  const id = INPUT.metaPipelineId;
  assert.equal(defaultMetaCampaignName(id), "Meta campaign");
  assert.equal(defaultMetaCampaignName(id, "   "), "Meta campaign");
});

// ── the summary the checkpoint records ──────────────────────────────────────

test("the summary reports what will be sent, with no invented value", () => {
  const plan = buildMetaLaunchPlan(INPUT);
  assert.deepEqual(plan.summary, {
    campaignName: defaultMetaCampaignName(INPUT.metaPipelineId, INPUT.pipelineName),
    adSetName: defaultMetaAdSetName(INPUT.metaPipelineId),
    adName: defaultMetaAdName(INPUT.metaPipelineId),
    objective: "OUTCOME_TRAFFIC",
    optimizationGoal: "LINK_CLICKS",
    billingEvent: "IMPRESSIONS",
    budgetDailyMinorUnits: 50_000,
    currencyCode: "INR",
    countryCode: "IN",
    locationCode: 2356,
    ageMin: DEFAULT_AGE_MIN,
    ageMax: DEFAULT_AGE_MAX,
    pageId: "9876543210",
    // A Traffic plan names no Pixel, even when one is selected for the workspace.
    pixelId: null,
    // Step 6e. `countryCode` above is still the FIRST country, unchanged for
    // every existing reader; `countryCodes` is the whole list the ad set
    // targets, which is the one a multi-market ad set needs.
    countryCodes: ["IN"],
    genders: "all",
    advantageAudience: false,
    placements:
      "Automatic (Advantage+) — Meta places these ads across Facebook, Instagram, " +
      "Reels and Stories and moves budget toward whatever performs",
    startTime: null,
    endTime: null,
  });
});

test("an unknown currency leaves the budget NULL rather than zero", () => {
  // "Unset is never zero": a `0` here would be a real budget of nothing, and
  // a checkpoint recording 0 would read as a deliberate setting.
  const plan = buildMetaLaunchPlan({ ...INPUT, currencyCode: null });
  assert.equal(plan.summary.budgetDailyMinorUnits, null);
  assert.equal(plan.summary.currencyCode, null);
  assert.ok(plan.problems.some((p) => p.kind === "bad_budget"));
});

test("creativeCounts counts the collapsed text in code points", () => {
  const counts = creativeCounts({
    ...CREATIVE,
    primaryText: "Two  words\n\nhere 🙂",
    headline: "नमस्ते",
  });
  assert.equal(counts.primaryTextChars, 16);
  assert.equal(counts.headlineChars, 6);
});

test("the bid strategy is the no-cap default and no bid amount is ever sent", () => {
  const adSet = buildMetaLaunchPlan(INPUT).steps[1];
  assert.equal(adSet.params.bid_strategy, "LOWEST_COST_WITHOUT_CAP");
  assert.equal(adSet.params.bid_amount, undefined);
  // Same reasoning as the Google side sending no `targetCpa`: a cap this app
  // did not derive from real data would be a fabricated number.
});

test("special_ad_categories is sent, and is empty", () => {
  // Required by the API. Empty means no housing/employment/credit/social-issue
  // category, which is correct for this product and must still be sent.
  assert.deepEqual(buildMetaLaunchPlan(INPUT).steps[0].params.special_ad_categories, []);
});

test("A PLAN WITH NO ATTACHED IMAGE WARNS AND STILL SENDS (Step 6d)", () => {
  const plan = buildMetaLaunchPlan({ ...INPUT, creative: { ...CREATIVE, imageHash: null } });
  assert.deepEqual(plan.problems, [], "a missing image must not block a launch");
  assert.equal(isSendableMetaPlan(plan), true);
  assert.equal(plan.warnings.length, 1);
  assert.equal(plan.warnings[0].field, "image");
  const spec = plan.steps[2].params.object_story_spec as { link_data: Record<string, unknown> };
  assert.equal("image_hash" in spec.link_data, false);
});

test("an attached image reaches the ad creative step's story spec", () => {
  const plan = buildMetaLaunchPlan(INPUT);
  const spec = plan.steps[2].params.object_story_spec as { link_data: Record<string, unknown> };
  assert.equal(spec.link_data.image_hash, "abc123hash");
  assert.deepEqual(plan.warnings, [], "an image plus short copy warns about nothing");
});
