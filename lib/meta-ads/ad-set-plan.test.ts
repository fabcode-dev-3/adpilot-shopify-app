import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  DEFAULT_AGE_MAX,
  DEFAULT_AGE_MIN,
  META_AGE_CEILING,
  META_AGE_FLOOR,
  adSetPlanFromRow,
  buildAdSetSchedule,
  buildAdSetTargeting,
  defaultAdSetPlan,
  describeAdSet,
  describeDelivery,
  isSendableAdSetPlan,
  validateAdSetPlan,
  type MetaAdSetPlanInput,
} from "./ad-set-plan";
import { advantagePlacements, feedOnlyPlacements, validatePlacements } from "./placements";
import { buildMetaLaunchPlan } from "./campaign-plan";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD SET, AND THE THREE THINGS IT MUST NOT GET WRONG.
//
//   · IT MUST NOT INVENT A MARKET. The Step-5 rule, one level down. A default
//     country is a default place to spend somebody's money.
//   · IT MUST TRANSLATE ONCE, AT THE BOUNDARY, AND CORRECTLY. `genders` and
//     `advantage_audience` both have a shape that is accepted by Meta when it
//     is wrong and means something else — the worst kind.
//   · IT MUST NOT CHANGE WHAT AN EXISTING BUILD SENDS. A campaign whose ad set
//     has never been opened has to launch with exactly Step 6c's targeting.
// ─────────────────────────────────────────────────────────────────────────────

/** India and the United States, from the shared picker. */
const IN = 2356;
const US = 2840;

function plan(overrides: Partial<MetaAdSetPlanInput> = {}): MetaAdSetPlanInput {
  return { ...defaultAdSetPlan(IN), ...overrides };
}

const NOW = new Date("2026-09-22T12:00:00.000Z");

// ── defaults ────────────────────────────────────────────────────────────────

test("THE DEFAULT AD SET IS STEP 6c's FIXED SHAPE, now as values", () => {
  const value = defaultAdSetPlan(IN);
  assert.deepEqual(value, {
    locationCodes: [IN],
    ageMin: DEFAULT_AGE_MIN,
    ageMax: DEFAULT_AGE_MAX,
    genders: "all",
    placements: { mode: "advantage" },
    advantageAudience: false,
    startTime: null,
    endTime: null,
  });
  assert.equal(isSendableAdSetPlan(validateAdSetPlan(value, NOW)), true);
});

test("a campaign with no market defaults to NO country, never to one we picked", () => {
  for (const code of [null, undefined]) {
    const value = defaultAdSetPlan(code);
    assert.deepEqual(value.locationCodes, []);
    const verdict = validateAdSetPlan(value, NOW);
    assert.deepEqual(
      verdict.problems.map((problem) => problem.kind),
      ["no_location"],
    );
    assert.deepEqual(verdict.countryCodes, []);
  }
});

test("ADVANTAGE+ AUDIENCE DEFAULTS OFF, where Meta's own default is on", () => {
  // "We will show your ad to people you did not ask for" is a thing to switch
  // on, not to discover afterwards.
  assert.equal(defaultAdSetPlan(IN).advantageAudience, false);
});

// ── geo ─────────────────────────────────────────────────────────────────────

test("every chosen market becomes a country code, in the order chosen", () => {
  const verdict = validateAdSetPlan(plan({ locationCodes: [US, IN] }), NOW);
  assert.deepEqual(verdict.countryCodes, ["US", "IN"]);
  assert.deepEqual(verdict.problems, []);
});

test("a market outside the offered list is REFUSED, never mapped by guess", () => {
  const verdict = validateAdSetPlan(plan({ locationCodes: [999_999] }), NOW);
  assert.deepEqual(
    verdict.problems.map((problem) => problem.kind),
    ["unknown_location"],
  );
  assert.deepEqual(verdict.countryCodes, []);
});

test("two markets resolving to one country are not sent twice", () => {
  const verdict = validateAdSetPlan(plan({ locationCodes: [IN, IN] }), NOW);
  assert.deepEqual(verdict.countryCodes, ["IN"]);
});

// ── age ─────────────────────────────────────────────────────────────────────

test("UNDER-18 IS REFUSED, and the reason blames this app rather than Meta", () => {
  // Meta's own spec allows 13. Advertising to minors carries obligations this
  // project has neither modelled nor reviewed (`special_ad_categories` is sent
  // empty), so offering the control would be offering a decision nobody here
  // is entitled to make on a merchant's behalf.
  const verdict = validateAdSetPlan(plan({ ageMin: 13 }), NOW);
  assert.deepEqual(
    verdict.problems.map((problem) => problem.kind),
    ["bad_age_range"],
  );
  assert.match(verdict.problems[0].message, /AutoAds AI has not implemented/);
  assert.equal(META_AGE_FLOOR, 18);
});

test("an inverted range is refused, and 65 is stated as an open ceiling", () => {
  assert.equal(validateAdSetPlan(plan({ ageMin: 40, ageMax: 30 }), NOW).problems.length, 1);
  const over = validateAdSetPlan(plan({ ageMax: 70 }), NOW);
  assert.match(over.problems[0].message, /and over/);
  assert.equal(META_AGE_CEILING, 65);
  // 18–65 is the whole allowed span and is not a problem.
  assert.deepEqual(validateAdSetPlan(plan(), NOW).problems, []);
});

test("a very narrow audience WARNS and still launches", () => {
  const verdict = validateAdSetPlan(
    plan({ ageMin: 25, ageMax: 27, genders: "female" }),
    NOW,
  );
  assert.deepEqual(verdict.problems, []);
  assert.ok(verdict.warnings.some((warning) => warning.kind === "narrow_audience"));
  assert.equal(isSendableAdSetPlan(verdict), true);
});

// ── placements ──────────────────────────────────────────────────────────────

test("A POSITION WHOSE PLATFORM IS NOT SELECTED IS REFUSED, both directions", () => {
  // Meta rejects it, and the rejection arrives mid-launch — after the campaign
  // already exists (D45). Both halves of the mismatch are caught here.
  const orphanPosition = validatePlacements({
    mode: "manual",
    publisherPlatforms: ["facebook"],
    facebookPositions: ["feed"],
    instagramPositions: ["stream"],
  });
  assert.equal(orphanPosition.ok, false);
  assert.ok(orphanPosition.problems.some((p) => /did not select Instagram/.test(p)));

  const emptyPlatform = validatePlacements({
    mode: "manual",
    publisherPlatforms: ["facebook", "instagram"],
    facebookPositions: ["feed"],
  });
  assert.equal(emptyPlatform.ok, false);
  assert.ok(emptyPlatform.problems.some((p) => /at least one placement for Instagram/.test(p)));
});

test("automatic placements are always coherent, and still want a vertical asset", () => {
  const verdict = validatePlacements(advantagePlacements());
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.problems, []);
  // Advantage+ can serve Stories and Reels, so the note stands.
  assert.equal(verdict.needsVerticalAsset, true);
});

test("a feed-only selection is coherent and needs no vertical asset", () => {
  const verdict = validatePlacements(feedOnlyPlacements());
  assert.equal(verdict.ok, true);
  assert.equal(verdict.needsVerticalAsset, false);
});

test("a manual placement problem makes the AD SET unsendable, not just noisy", () => {
  const verdict = validateAdSetPlan(
    plan({ placements: { mode: "manual", publisherPlatforms: [] } }),
    NOW,
  );
  assert.equal(isSendableAdSetPlan(verdict), false);
  assert.ok(verdict.problems.some((problem) => problem.kind === "placements"));
});

// ── schedule ────────────────────────────────────────────────────────────────

test("an end before the start is refused; an end after it is fine", () => {
  const bad = validateAdSetPlan(
    plan({
      startTime: new Date("2026-10-10T00:00:00.000Z"),
      endTime: new Date("2026-10-01T00:00:00.000Z"),
    }),
    NOW,
  );
  assert.deepEqual(
    bad.problems.map((problem) => problem.kind),
    ["bad_schedule"],
  );

  const good = validateAdSetPlan(
    plan({
      startTime: new Date("2026-10-01T00:00:00.000Z"),
      endTime: new Date("2026-10-10T00:00:00.000Z"),
    }),
    NOW,
  );
  assert.deepEqual(good.problems, []);
});

test("A PAST START IS A WARNING, NOT A REFUSAL, and `now` is an argument", () => {
  // A merchant who set "today" this morning has a start time in the past by
  // the time they launch, and Meta simply starts immediately. Refusing that
  // would refuse the ordinary case. The clock being a parameter is what keeps
  // this test from passing today and failing next week.
  const stale = validateAdSetPlan(
    plan({ startTime: new Date("2026-09-01T00:00:00.000Z") }),
    NOW,
  );
  assert.deepEqual(stale.problems, []);
  assert.ok(stale.warnings.some((warning) => warning.kind === "stale_start"));

  const thisMorning = validateAdSetPlan(
    plan({ startTime: new Date("2026-09-22T06:00:00.000Z") }),
    NOW,
  );
  assert.equal(
    thisMorning.warnings.some((warning) => warning.kind === "stale_start"),
    false,
  );
});

test("an unreadable date is refused rather than silently dropped", () => {
  const verdict = validateAdSetPlan(plan({ startTime: new Date("nonsense") }), NOW);
  assert.ok(verdict.problems.some((problem) => problem.kind === "bad_schedule"));
});

// ── the transport translation ───────────────────────────────────────────────

test("`genders` IS OMITTED FOR EVERYONE — never sent as [1, 2]", () => {
  // Meta accepts `[1, 2]` and it is NOT the same targeting: it excludes people
  // whose gender Meta holds no value for. The absent key is the inclusive one.
  const all = buildAdSetTargeting(plan({ genders: "all" }), ["IN"]);
  assert.equal("genders" in all, false);
  assert.deepEqual(buildAdSetTargeting(plan({ genders: "male" }), ["IN"]).genders, [1]);
  assert.deepEqual(buildAdSetTargeting(plan({ genders: "female" }), ["IN"]).genders, [2]);
});

test("`advantage_audience` IS 0 OR 1, AND IS ALWAYS SENT", () => {
  // It is not a boolean to this field, and its ABSENCE is not "off" — Meta's
  // default for a new ad set is on, so omitting it would hand the decision to
  // Meta and widen past the targeting the merchant chose.
  assert.deepEqual(
    buildAdSetTargeting(plan({ advantageAudience: false }), ["IN"]).targeting_automation,
    { advantage_audience: 0 },
  );
  assert.deepEqual(
    buildAdSetTargeting(plan({ advantageAudience: true }), ["IN"]).targeting_automation,
    { advantage_audience: 1 },
  );
});

test("AUTOMATIC PLACEMENTS EMIT NOTHING — that IS Advantage+ Placements", () => {
  const spec = buildAdSetTargeting(plan(), ["IN"]);
  for (const key of [
    "publisher_platforms",
    "facebook_positions",
    "instagram_positions",
    "messenger_positions",
    "audience_network_positions",
    "device_platforms",
  ]) {
    assert.equal(key in spec, false, key);
  }
});

test("a manual selection reaches the wire under Meta's own key names", () => {
  const spec = buildAdSetTargeting(
    plan({
      placements: {
        mode: "manual",
        publisherPlatforms: ["facebook", "instagram"],
        facebookPositions: ["feed", "story"],
        instagramPositions: ["stream"],
        devicePlatforms: ["mobile"],
      },
    }),
    ["IN"],
  );
  assert.deepEqual(spec.publisher_platforms, ["facebook", "instagram"]);
  assert.deepEqual(spec.facebook_positions, ["feed", "story"]);
  assert.deepEqual(spec.instagram_positions, ["stream"]);
  assert.deepEqual(spec.device_platforms, ["mobile"]);
  // An unselected platform contributes no key at all.
  assert.equal("messenger_positions" in spec, false);
});

test("an empty country list OMITS geo_locations rather than sending an empty one", () => {
  // `{ countries: [] }` is not "target nowhere" to Meta, it is a malformed geo
  // block — and Step 6c omitted the key for a market-less build too.
  const spec = buildAdSetTargeting(plan({ locationCodes: [] }), []);
  assert.equal("geo_locations" in spec, false);
  assert.deepEqual(buildAdSetTargeting(plan(), ["IN", "US"]).geo_locations, {
    countries: ["IN", "US"],
  });
});

test("AN ABSENT DATE OMITS ITS KEY — never a computed `now`", () => {
  // Sending a computed start would make a draft launched an hour later start
  // an hour late, for a reason nobody chose.
  assert.deepEqual(buildAdSetSchedule(plan()), {});
  const scheduled = buildAdSetSchedule(
    plan({
      startTime: new Date("2026-10-01T00:00:00.000Z"),
      endTime: new Date("2026-10-10T00:00:00.000Z"),
    }),
  );
  assert.deepEqual(scheduled, {
    start_time: "2026-10-01T00:00:00.000Z",
    end_time: "2026-10-10T00:00:00.000Z",
  });
  // An unreadable date contributes no key rather than an "Invalid Date" string.
  assert.deepEqual(buildAdSetSchedule(plan({ startTime: new Date("nonsense") })), {});
});

// ── delivery is the campaign's, and says so ─────────────────────────────────

test("OPTIMISATION AND BILLING COME FROM THE OBJECTIVE AND ARE NOT EDITABLE", () => {
  const delivery = describeDelivery("website_traffic");
  assert.equal(delivery.optimizationGoal, "LINK_CLICKS");
  assert.equal(delivery.billingEvent, "IMPRESSIONS");
  assert.equal(delivery.editable, false);
  // The refusal names OUR gap, not the merchant's account — D47 one level down.
  assert.match(delivery.reason, /this app supports neither yet/);
});

// ── reading a stored row back ───────────────────────────────────────────────

test("A CAMPAIGN WHOSE AD SET WAS NEVER OPENED READS BACK AS STEP 6c's SHAPE", () => {
  assert.deepEqual(adSetPlanFromRow(null, IN), defaultAdSetPlan(IN));
  assert.deepEqual(adSetPlanFromRow(undefined, IN), defaultAdSetPlan(IN));
});

test("a stored row reads back as itself, and a junk gender falls back to `all`", () => {
  const read = adSetPlanFromRow(
    {
      locationCodes: [US],
      ageMin: 25,
      ageMax: 44,
      genders: "nonsense",
      advantageAudience: true,
      placementMode: "manual",
      publisherPlatforms: ["facebook"],
      facebookPositions: ["feed"],
      startTime: new Date("2026-10-01T00:00:00.000Z"),
      endTime: null,
    },
    IN,
  );
  assert.deepEqual(read.locationCodes, [US]);
  assert.equal(read.ageMin, 25);
  assert.equal(read.genders, "all");
  assert.equal(read.advantageAudience, true);
  assert.equal(read.placements.mode, "manual");
  assert.deepEqual(read.placements.facebookPositions, ["feed"]);
  assert.equal(read.endTime, null);
});

test("a row stored as `advantage` drops any leftover positions when read", () => {
  const read = adSetPlanFromRow(
    { placementMode: "advantage", facebookPositions: ["feed"] },
    IN,
  );
  assert.deepEqual(read.placements, { mode: "advantage" });
});

// ── it reads back in the merchant's words ───────────────────────────────────

test("the summary states every setting, including the open-ended ceiling", () => {
  const value = plan({ locationCodes: [IN, US], ageMax: 65, genders: "female" });
  const summary = describeAdSet(value, ["IN", "US"]);
  assert.match(summary.audience, /India, United States/);
  assert.match(summary.audience, /ages 18–65\+/);
  assert.match(summary.audience, /women/);
  assert.match(summary.placements, /Automatic \(Advantage\+\)/);
  assert.equal(summary.schedule, "Runs from launch until you stop it");
});

test("the schedule line distinguishes all four states", () => {
  const start = new Date("2026-10-01T00:00:00.000Z");
  const end = new Date("2026-10-10T00:00:00.000Z");
  assert.match(describeAdSet(plan({ startTime: start }), ["IN"]).schedule, /no end date/);
  assert.match(describeAdSet(plan({ endTime: end }), ["IN"]).schedule, /Starts at launch/);
  assert.equal(
    describeAdSet(plan({ startTime: start, endTime: end }), ["IN"]).schedule,
    "2026-10-01 → 2026-10-10",
  );
});

// ── the launch plan, which is what actually matters ─────────────────────────

const LAUNCH_INPUT = {
  adAccountId: "act_123",
  pageId: "9876543210",
  currencyCode: "INR",
  metaPipelineId: "pipe-1",
  pipelineName: "Autumn",
  objective: "website_traffic" as const,
  budgetDailyMicros: 500_000_000,
  locationCode: IN,
  creative: {
    primaryText: "Hand-thrown stoneware, fired in Devon.",
    headline: "Stoneware mugs",
    description: "Free delivery over ₹2,000.",
    callToAction: "SHOP_NOW" as const,
    linkUrl: "https://example.com/sale",
  },
};

test("NO AD SET SAVED = EXACTLY WHAT STEP 6c SENT", () => {
  // The one property that decides whether this step is safe to ship: a build
  // made before the ad set existed must launch unchanged.
  const before = buildMetaLaunchPlan(LAUNCH_INPUT);
  const explicitNull = buildMetaLaunchPlan({ ...LAUNCH_INPUT, adSet: null });
  assert.deepEqual(before.steps, explicitNull.steps);

  const targeting = before.steps[1].params.targeting as Record<string, unknown>;
  assert.deepEqual(targeting.geo_locations, { countries: ["IN"] });
  assert.equal(targeting.age_min, DEFAULT_AGE_MIN);
  assert.equal(targeting.age_max, DEFAULT_AGE_MAX);
  assert.equal("genders" in targeting, false);
  assert.equal("publisher_platforms" in targeting, false);
  assert.equal("start_time" in before.steps[1].params, false);
});

test("A SAVED AD SET IS WHAT THE LAUNCH SENDS", () => {
  const launch = buildMetaLaunchPlan({
    ...LAUNCH_INPUT,
    adSet: {
      locationCodes: [IN, US],
      ageMin: 25,
      ageMax: 44,
      genders: "female",
      advantageAudience: true,
      placementMode: "manual",
      publisherPlatforms: ["instagram"],
      instagramPositions: ["stream", "reels"],
      startTime: new Date("2026-10-01T00:00:00.000Z"),
      endTime: new Date("2026-10-10T00:00:00.000Z"),
    },
  });

  const params = launch.steps[1].params;
  assert.deepEqual(params.targeting, {
    age_min: 25,
    age_max: 44,
    targeting_automation: { advantage_audience: 1 },
    geo_locations: { countries: ["IN", "US"] },
    genders: [2],
    publisher_platforms: ["instagram"],
    instagram_positions: ["stream", "reels"],
  });
  assert.equal(params.start_time, "2026-10-01T00:00:00.000Z");
  assert.equal(params.end_time, "2026-10-10T00:00:00.000Z");

  // And the summary reports it, so a review screen can show what was chosen.
  assert.deepEqual(launch.summary.countryCodes, ["IN", "US"]);
  assert.equal(launch.summary.genders, "female");
  assert.equal(launch.summary.advantageAudience, true);
  assert.match(launch.summary.placements, /^Manual — Instagram \(2 placements\)/);
});

test("AN AD SET PROBLEM BLOCKS THE LAUNCH, under a kind the launch can classify", () => {
  const launch = buildMetaLaunchPlan({
    ...LAUNCH_INPUT,
    adSet: { locationCodes: [IN], ageMin: 13, ageMax: 65, placementMode: "advantage" },
  });
  assert.ok(launch.problems.some((problem) => problem.kind === "ad_set"));
  assert.equal(launch.problems.every((problem) => problem.kind !== "no_geo_target"), true);
});

test("an ad set with no market still refuses with the launch's own geo sentence", () => {
  // The kind has to stay `no_geo_target`: `launch.ts` classifies a plan problem
  // by kind, and a kind it has never seen would be classified as nothing.
  const launch = buildMetaLaunchPlan({
    ...LAUNCH_INPUT,
    locationCode: null,
    adSet: { locationCodes: [], placementMode: "advantage" },
  });
  assert.ok(launch.problems.some((problem) => problem.kind === "no_geo_target"));
  assert.equal(launch.summary.countryCode, null);
});

// ── the module boundaries ───────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

test("THE AD SET MODULES ARE PURE — no fetch, no clock, no database, no logging", () => {
  for (const rel of [
    "lib/meta-ads/ad-set-plan.ts",
    "lib/meta-ads/placements.ts",
    "lib/meta-ads/ad-set-suggestion.ts",
  ]) {
    const text = source(rel);
    assert.doesNotMatch(text, /\bfetch\(/, rel);
    assert.doesNotMatch(text, /console\./, rel);
    assert.doesNotMatch(text, /process\.env/, rel);
    assert.doesNotMatch(text, /from ["']\.\.\/db\//, rel);
    // `new Date()` is permitted ONLY as a default argument, so a caller can
    // always supply the clock — which is what makes the schedule rules testable.
    const clocks = text.match(/new Date\(\)/g) ?? [];
    const defaults = text.match(/now: Date = new Date\(\)/g) ?? [];
    assert.equal(clocks.length, defaults.length, `${rel} reaches for a clock`);
  }
});

test("NOTHING IN THE AD SET LAYER TOUCHES THE GRAPH TRANSPORT", () => {
  for (const rel of [
    "lib/meta-ads/ad-set-plan.ts",
    "lib/meta-ads/placements.ts",
    "lib/meta-ads/ad-set-suggestion.ts",
    "app/api/meta-pipelines/[metaPipelineId]/ad-set/route.ts", // Phase 8: re-pointed (S3)
    "app/api/meta-pipelines/[metaPipelineId]/ad-set/suggest/route.ts", // Phase 8: re-pointed (S3)
  ]) {
    assert.doesNotMatch(source(rel), /meta-ads\/(api|credentials|oauth)/, rel);
  }
});

test("the ad set GET spends nothing — no Graph call, no model call", () => {
  const route = source(
    "app/api/meta-pipelines/[metaPipelineId]/ad-set/route.ts", // Phase 8: re-pointed (S3)
  );
  const get = route.slice(route.indexOf("export async function GET"));
  const body = get.slice(0, get.indexOf("export async function PUT"));
  assert.doesNotMatch(body, /callAnthropic|consumeRateLimit|reserveWorkspaceCost/);
  assert.doesNotMatch(route, /reachEstimate|delivery_estimate/);
});

test("the ad set route authorizes before it reads, and scopes by workspace", () => {
  const route = source(
    "app/api/meta-pipelines/[metaPipelineId]/ad-set/route.ts", // Phase 8: re-pointed (S3)
  );
  const helper = route.slice(route.indexOf("async function authorize"));
  const body = helper.slice(0, helper.indexOf("function present"));
  // Phase 8: `currentUserId()` + `assertWorkspaceAccess` are one call, `requireWorkspace(request)`
  // (S3); its refusal must return before the pipeline is read.
  assert.ok(body.indexOf("await requireWorkspace(request)") > 0);
  assert.ok(body.indexOf("await requireWorkspace(request)") < body.indexOf("if (auth instanceof Response) return"));
  assert.ok(body.indexOf("if (auth instanceof Response) return") < body.indexOf("findMetaPipeline"));
  // Every repository call takes the workspace first.
  assert.match(route, /findMetaAdSetPlan\(id, metaPipelineId\)/);
  assert.match(route, /upsertMetaAdSetPlan\(id, metaPipelineId,/);
});

test("A LAUNCHED AD SET REFUSES THE EDIT, with somewhere to do it instead", () => {
  const route = source(
    "app/api/meta-pipelines/[metaPipelineId]/ad-set/route.ts", // Phase 8: re-pointed (S3)
  );
  const put = route.slice(route.indexOf("export async function PUT"));
  // Locked = the ad exists or a launch is in flight. A campaign-only (partial)
  // launch stays editable, so the failed step can be fixed and resumed.
  assert.match(put, /metaBuildLock\([^)]*\)\) === "locked"/);
  assert.match(put, /status: 409/);
  assert.match(put, /Meta Ads Manager/);
});

test("the launch reads the ad set at LAUNCH TIME rather than caching it", () => {
  const launch = source("lib/meta-ads/launch.ts");
  assert.match(launch, /ports\.findAdSetPlan\(request\.workspaceId, pipeline\._id\)/);
  assert.match(launch, /adSet,/);
});
