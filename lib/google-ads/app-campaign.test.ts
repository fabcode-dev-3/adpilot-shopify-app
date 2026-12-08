import { test } from "node:test";
import assert from "node:assert/strict";

import {
  APP_BIDDING_GOAL,
  appIdProblem,
  googleAppStore,
  parseAppStoreInput,
  validateAppAd,
} from "./app-campaign";
import {
  buildLaunchPlan,
  defaultAdGroupName,
  defaultBudgetName,
  defaultCampaignName,
  type LaunchPlanInput,
} from "./campaign-plan";
import { defaultObjectiveFor, objectiveTypeMismatch, objectivesForType } from "./objectives";
import { selectAdGroupAd } from "./ad-group-ads";
import { nextStepFor } from "./next-step";
import { reviewLaunch, type ReadinessInput } from "./launch-readiness";
import { requiresMerchantCenter } from "./availability";

const CUSTOMER = "1234567890";
const PIPELINE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const HEADLINES = ["Track every workout", "Free to download"];
const DESCRIPTIONS = ["Plan, log and share your training in one simple app."];

function appInput(overrides: Partial<LaunchPlanInput> = {}): LaunchPlanInput {
  return {
    customerId: CUSTOMER,
    pipelineId: PIPELINE,
    campaignType: "app",
    objective: "app_promotion",
    campaignName: defaultCampaignName(PIPELINE, "Fitness app"),
    budgetName: defaultBudgetName(PIPELINE),
    budgetDailyMicros: 500_000_000,
    locationCode: 2356,
    adGroups: [
      {
        name: defaultAdGroupName(PIPELINE),
        finalUrl: null,
        keywords: [],
        headlines: HEADLINES,
        descriptions: DESCRIPTIONS,
      },
    ],
    finalUrl: "https://example.com",
    appStore: "google_play",
    appId: "com.example.fitness",
    ...overrides,
  };
}

function find(plan: ReturnType<typeof buildLaunchPlan>, key: string): Record<string, unknown>[] {
  return plan.body.mutateOperations.filter((entry) => key in entry);
}

// ── app ids and store links ─────────────────────────────────────────────────

test("a Play package name and an Apple numeric id are each valid ONLY for their own store", () => {
  assert.equal(appIdProblem("google_play", "com.example.fitness"), null);
  assert.equal(appIdProblem("apple_app_store", "1234567890"), null);
  assert.ok(appIdProblem("google_play", "1234567890"));
  assert.ok(appIdProblem("apple_app_store", "com.example.fitness"));
  assert.ok(appIdProblem("google_play", "example"), "a single segment is not a package name");
  assert.ok(appIdProblem("google_play", ""));
});

test("store links are read by their own structure, and the link's store wins", () => {
  assert.deepEqual(
    parseAppStoreInput("https://play.google.com/store/apps/details?id=com.example.fitness&hl=en", "apple_app_store"),
    { ok: true, store: "google_play", appId: "com.example.fitness" },
  );
  assert.deepEqual(
    parseAppStoreInput("https://apps.apple.com/in/app/fitness-tracker/id1234567890", "google_play"),
    { ok: true, store: "apple_app_store", appId: "1234567890" },
  );
  assert.deepEqual(parseAppStoreInput("com.example.fitness", "google_play"), {
    ok: true,
    store: "google_play",
    appId: "com.example.fitness",
  });
});

test("an unrecognised link or a malformed id is REFUSED, never rewritten", () => {
  assert.equal(parseAppStoreInput("https://evil.example.com/?id=com.x.y", "google_play").ok, false);
  assert.equal(parseAppStoreInput("https://play.google.com/store/apps", "google_play").ok, false);
  assert.equal(parseAppStoreInput("https://apps.apple.com/in/app/no-id", "apple_app_store").ok, false);
  assert.equal(parseAppStoreInput("not an id", "google_play").ok, false);
});

// ── the app ad's limits ─────────────────────────────────────────────────────

test("an app ad needs 2–5 headlines and 1–5 descriptions within 30 / 90 characters", () => {
  assert.deepEqual(validateAppAd(HEADLINES, DESCRIPTIONS), []);
  assert.ok(validateAppAd(["Only one"], DESCRIPTIONS).some((p) => p.field === "headlines"));
  assert.ok(validateAppAd(["a1", "a2", "a3", "a4", "a5", "a6"], DESCRIPTIONS).some((p) => p.field === "headlines"));
  assert.ok(validateAppAd(HEADLINES, []).some((p) => p.field === "descriptions"));
  assert.ok(validateAppAd(["x".repeat(31), "Fine"], DESCRIPTIONS).length > 0);
  assert.ok(validateAppAd(HEADLINES, ["y".repeat(91)]).length > 0);
  assert.ok(validateAppAd(["Same line", "same  LINE"], DESCRIPTIONS).length > 0, "duplicates refused");
});

test("characters are counted in CODE POINTS, so 30 emoji is not 60 (D38)", () => {
  assert.deepEqual(validateAppAd(["🏃".repeat(30), "Fine"], DESCRIPTIONS), []);
});

// ── objective ⇔ type ────────────────────────────────────────────────────────

test("App promotion goes ONLY with an App campaign, and an App campaign only promotes an app", () => {
  assert.deepEqual(objectivesForType("app"), ["app_promotion"]);
  assert.equal(objectiveTypeMismatch("app", "app_promotion"), null);
  assert.ok(objectiveTypeMismatch("app", "website_traffic"));
  assert.ok(objectiveTypeMismatch("rsa", "app_promotion"));
  assert.equal(defaultObjectiveFor("app"), "app_promotion");
  assert.equal(defaultObjectiveFor("rsa"), "website_traffic");
  assert.equal(requiresMerchantCenter("app"), false);
});

// ── the plan sent to Google ─────────────────────────────────────────────────

test("an App campaign is MULTI_CHANNEL / APP_CAMPAIGN with the app setting and maximize-installs bidding", () => {
  const plan = buildLaunchPlan(appInput());
  assert.deepEqual(plan.problems, []);

  const campaign = (find(plan, "campaignOperation")[0].campaignOperation as { create: Record<string, unknown> })
    .create;
  assert.equal(campaign.advertisingChannelType, "MULTI_CHANNEL");
  assert.equal(campaign.advertisingChannelSubType, "APP_CAMPAIGN");
  assert.equal(campaign.status, "PAUSED");
  assert.deepEqual(campaign.appCampaignSetting, {
    appId: "com.example.fitness",
    appStore: "GOOGLE_APP_STORE",
    biddingStrategyGoalType: APP_BIDDING_GOAL,
  });
  // maximize_conversions with NO target — Google rejects a target CPA here.
  assert.deepEqual(campaign.maximizeConversions, {});
  assert.equal("networkSettings" in campaign, false);
  assert.equal("shoppingSetting" in campaign, false);

  const budget = (find(plan, "campaignBudgetOperation")[0].campaignBudgetOperation as {
    create: Record<string, unknown>;
  }).create;
  assert.equal(budget.explicitlyShared, false);
});

test("one ad group with NO type, one app ad, no keywords and no final URL", () => {
  const plan = buildLaunchPlan(appInput());
  const groups = find(plan, "adGroupOperation");
  assert.equal(groups.length, 1);
  const group = (groups[0].adGroupOperation as { create: Record<string, unknown> }).create;
  assert.equal("type" in group, false);

  assert.equal(find(plan, "adGroupCriterionOperation").length, 0, "no keywords");
  const ads = find(plan, "adGroupAdOperation");
  assert.equal(ads.length, 1);
  const ad = ((ads[0].adGroupAdOperation as { create: { ad: Record<string, unknown> } }).create.ad);
  assert.equal("finalUrls" in ad, false);
  assert.equal("responsiveSearchAd" in ad, false);
  assert.deepEqual(ad.appAd, {
    headlines: HEADLINES.map((text) => ({ text })),
    descriptions: DESCRIPTIONS.map((text) => ({ text })),
  });
});

test("Apple apps map to APPLE_APP_STORE", () => {
  assert.equal(googleAppStore("apple_app_store"), "APPLE_APP_STORE");
  const plan = buildLaunchPlan(appInput({ appStore: "apple_app_store", appId: "1234567890" }));
  assert.deepEqual(plan.problems, []);
});

test("the plan REFUSES a missing app, a mismatched objective, negatives, extensions and bad ad text", () => {
  const kinds = (overrides: Partial<LaunchPlanInput>) =>
    buildLaunchPlan(appInput(overrides)).problems.map((problem) => problem.kind);

  assert.ok(kinds({ appId: null }).includes("app_setting"));
  assert.ok(kinds({ appId: "1234" }).includes("app_setting"), "an Apple id on Google Play");
  assert.ok(kinds({ objective: "sales" }).includes("objective_mismatch"));
  assert.ok(kinds({ negatives: [{ text: "free", matchType: "broad", adGroupName: null }] }).includes("not_for_app"));
  assert.ok(
    kinds({
      adGroups: [{ ...appInput().adGroups[0], headlines: ["One"] }],
    }).includes("app_ad"),
  );
  // And the other direction: a Search plan cannot carry App promotion.
  const search = buildLaunchPlan({ ...appInput(), campaignType: "rsa" }).problems.map((p) => p.kind);
  assert.ok(search.includes("objective_mismatch"));
});

// ── the rest of the flow ────────────────────────────────────────────────────

test("an App campaign's ad is the campaign's copy, whatever per-group copy says", () => {
  const ad = selectAdGroupAd({
    campaignType: "app",
    groupBased: true,
    own: null,
    campaignCopy: { headlines: HEADLINES, descriptions: DESCRIPTIONS },
  });
  assert.deepEqual(ad, { headlines: HEADLINES, descriptions: DESCRIPTIONS, missing: false });
});

test("the next step for an App campaign skips keywords and goes to the ad", () => {
  const step = nextStepFor({
    workspaceId: "w",
    pipelineId: "p",
    campaignType: "app",
    feedLabel: null,
    keywordsAdded: 0,
    keywordsSelected: 0,
    groupBased: false,
    groupsTotal: 0,
    groupsWithCopy: 0,
    campaignCopySendable: false,
    stage: "draft",
    launched: false,
  });
  assert.equal(step?.id, "write_copy");
});

test("the pre-launch review judges an app ad by APP limits and asks for no keywords or Merchant Center", () => {
  const base: ReadinessInput = {
    campaignType: "app",
    objective: "app_promotion",
    adGroups: [{ name: "App ad group", keywordCount: 0, finalUrl: null }],
    headlines: HEADLINES,
    descriptions: DESCRIPTIONS,
    keywordCount: 0,
    reservedKeywordCount: 0,
    negativeCount: 0,
    sitelinkCount: 0,
    calloutCount: 0,
    snippetCount: 0,
    unapprovedAssetCount: 0,
    locationCodes: [2356],
    languageCodes: [],
    budgetDailyMicros: 500_000_000,
    budgetVerdict: null,
    budgetBlockers: [],
    policyStatus: "unknown",
    connectionStatus: "connected",
    connectionCustomerId: CUSTOMER,
    merchantCenterId: null,
    createdPaused: true,
  };

  const ok = reviewLaunch(base).filter((finding) => finding.severity === "blocker");
  assert.deepEqual(
    ok.map((finding) => finding.message),
    [],
    "2 headlines and 1 description is a complete app ad — Search's minimum of 3 does not apply",
  );

  const short = reviewLaunch({ ...base, headlines: ["Only one"] }).filter((f) => f.severity === "blocker");
  assert.ok(short.some((finding) => finding.area === "copy"));
});

// ── App promotion is chosen UNDER SEARCH, not as a card of its own ──────────

test("there is no App card: setup-progress keeps App out of the campaign types and exposes it as appPromotion", async () => {
  const { readFileSync } = await import("node:fs");
  const setup = readFileSync("lib/ui/setup-progress.ts", "utf8");
  assert.match(setup, /\.filter\(\(option\) => option\.type !== "app"/);
  assert.match(setup, /appPromotion/);
});

test("choosing App promotion under Search saves an App campaign, with the app and no landing page", async () => {
  const { readFileSync } = await import("node:fs");
  const wizard = readFileSync("components/campaigns/CreateCampaignWizard.tsx", "utf8");
  assert.match(wizard, /isAppPromotion = platform === "google" && type === "rsa" && objective === "app_promotion"/);
  assert.match(wizard, /body\.campaignType = isAppPromotion \? "app" :/);
  assert.match(wizard, /!isAppPromotion\) body\.landingPageUrl/);
  // Anywhere but Search, App promotion is offered disabled with a reason.
  assert.match(wizard, /App promotion is offered under Search/);
});
