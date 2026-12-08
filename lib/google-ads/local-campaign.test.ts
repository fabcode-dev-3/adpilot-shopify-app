import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  LOCAL_IMAGE_SPECS,
  localImageProblem,
  validateLocalAssets,
  validateLocalText,
  type LocalAssets,
  type LocalImage,
} from "./local-campaign";
import {
  buildLaunchPlan,
  defaultBudgetName,
  defaultCampaignName,
  type LaunchPlanInput,
} from "./campaign-plan";
import {
  biddingStrategyFor,
  defaultObjectiveFor,
  objectiveTypeMismatch,
  objectivesForType,
  usesConversionBidding,
} from "./objectives";
import { requiresMerchantCenter } from "./availability";
import { STORE_LOCATION_QUERY, storeLocationProblem } from "./store-locations";
import { nextStepFor } from "./next-step";
import { reviewLaunch, type ReadinessInput } from "./launch-readiness";

const CUSTOMER = "1234567890";
const PIPELINE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function image(role: LocalImage["role"], overrides: Partial<LocalImage> = {}): LocalImage {
  const size = role === "landscape" ? { width: 1200, height: 628 } : { width: 1200, height: 1200 };
  return { role, data: "AAAA", contentType: "image/jpeg", byteSize: 200_000, ...size, ...overrides };
}

function assets(overrides: Partial<LocalAssets> = {}): LocalAssets {
  return {
    headlines: ["Visit our bakery", "Fresh bread daily", "Open 7 days"],
    longHeadlines: ["Fresh sourdough and pastries baked every morning in our shop"],
    descriptions: ["Pop in for coffee and a fresh croissant.", "Three locations across the city."],
    businessName: "Crumb Bakery",
    images: [image("landscape"), image("square"), image("logo")],
    ...overrides,
  };
}

function localInput(overrides: Partial<LaunchPlanInput> = {}): LaunchPlanInput {
  return {
    customerId: CUSTOMER,
    pipelineId: PIPELINE,
    campaignType: "local",
    objective: "local_store_visits",
    campaignName: defaultCampaignName(PIPELINE, "Bakery stores"),
    budgetName: defaultBudgetName(PIPELINE),
    budgetDailyMicros: 500_000_000,
    locationCode: 2826,
    adGroups: [],
    finalUrl: "https://crumb.example.com",
    local: assets(),
    ...overrides,
  };
}

function ops(plan: ReturnType<typeof buildLaunchPlan>, key: string): Record<string, unknown>[] {
  return plan.body.mutateOperations.filter((entry) => key in entry);
}

// ── the asset group's own rules ─────────────────────────────────────────────

test("a complete asset group passes; each requirement is checked on its own", () => {
  assert.deepEqual(validateLocalAssets(assets()), []);
  const fields = (overrides: Partial<LocalAssets>) => validateLocalAssets(assets(overrides)).map((p) => p.field);

  assert.ok(fields({ headlines: ["One", "Two"] }).includes("headlines"), "3 headlines minimum");
  assert.ok(fields({ longHeadlines: [] }).includes("longHeadlines"), "1 long headline minimum");
  assert.ok(fields({ descriptions: ["Only one."] }).includes("descriptions"), "2 descriptions minimum");
  assert.ok(fields({ businessName: "" }).includes("businessName"));
  assert.ok(fields({ businessName: "x".repeat(26) }).includes("businessName"), "25 characters maximum");
  assert.ok(fields({ images: [image("square"), image("logo")] }).includes("images"), "landscape required");
  assert.ok(fields({ images: [image("landscape"), image("logo")] }).includes("images"), "square required");
  assert.ok(fields({ images: [image("landscape"), image("square")] }).includes("images"), "logo required");
});

test("text limits: 30 per headline, 90 per long headline and description, duplicates refused", () => {
  assert.ok(validateLocalText(["x".repeat(31), "b", "c"], ["long"], ["d1", "d2"]).length > 0);
  assert.ok(validateLocalText(["a", "b", "c"], ["y".repeat(91)], ["d1", "d2"]).length > 0);
  assert.ok(validateLocalText(["a", "b", "c"], ["long"], ["d1", "z".repeat(91)]).length > 0);
  assert.ok(validateLocalText(["Same", "same", "c"], ["long"], ["d1", "d2"]).length > 0);
  assert.deepEqual(validateLocalText(["a", "b", "c"], ["long"], ["d1", "d2"]), []);
});

test("an image of the wrong SHAPE is refused, never cropped; size, type and bytes are checked", () => {
  assert.equal(localImageProblem("landscape", { width: 1200, height: 628, byteSize: 1, contentType: "image/png" }), null);
  assert.ok(localImageProblem("landscape", { width: 1200, height: 1200, byteSize: 1, contentType: "image/png" }));
  assert.ok(localImageProblem("square", { width: 1200, height: 628, byteSize: 1, contentType: "image/png" }));
  assert.ok(localImageProblem("square", { width: 200, height: 200, byteSize: 1, contentType: "image/png" }), "min 300");
  assert.equal(localImageProblem("logo", { width: 200, height: 200, byteSize: 1, contentType: "image/png" }), null);
  assert.ok(localImageProblem("logo", { width: 128, height: 128, byteSize: 1, contentType: "image/webp" }), "WebP refused");
  assert.ok(
    localImageProblem("square", { width: 1200, height: 1200, byteSize: 6 * 1024 * 1024, contentType: "image/jpeg" }),
    "over 5,120 KB",
  );
  // 1% tolerance: 1200×630 is 1.905:1 — accepted; 1200×700 is not.
  assert.equal(localImageProblem("landscape", { width: 1200, height: 630, byteSize: 1, contentType: "image/jpeg" }), null);
  assert.ok(localImageProblem("landscape", { width: 1200, height: 700, byteSize: 1, contentType: "image/jpeg" }));
});

// ── objective ⇔ type ────────────────────────────────────────────────────────

test("Local store visits goes ONLY with the internal `local` type, bids maximize-conversions, needs no Merchant Center", () => {
  assert.deepEqual(objectivesForType("local"), ["local_store_visits"]);
  assert.equal(objectiveTypeMismatch("local", "local_store_visits"), null);
  assert.ok(objectiveTypeMismatch("rsa", "local_store_visits"));
  assert.ok(objectiveTypeMismatch("local", "sales"));
  assert.equal(defaultObjectiveFor("local"), "local_store_visits");
  assert.equal(biddingStrategyFor("local_store_visits"), "MAXIMIZE_CONVERSIONS");
  assert.equal(usesConversionBidding("local_store_visits"), false, "not gated on web conversion actions");
  assert.equal(requiresMerchantCenter("local"), false);
});

// ── the plan sent to Google ─────────────────────────────────────────────────

test("the campaign is PERFORMANCE_MAX, brand guidelines off, maximize conversions, no Merchant Center, no network settings", () => {
  const plan = buildLaunchPlan(localInput());
  assert.deepEqual(plan.problems, []);
  const campaign = (ops(plan, "campaignOperation")[0].campaignOperation as { create: Record<string, unknown> }).create;
  assert.equal(campaign.advertisingChannelType, "PERFORMANCE_MAX");
  assert.equal("advertisingChannelSubType" in campaign, false);
  assert.equal(campaign.brandGuidelinesEnabled, false);
  assert.deepEqual(campaign.maximizeConversions, {});
  assert.equal(campaign.status, "PAUSED");
  assert.equal("shoppingSetting" in campaign, false);
  assert.equal("networkSettings" in campaign, false);
  assert.equal(ops(plan, "adGroupOperation").length, 0, "Performance Max has no ad groups");
});

test("ONE asset group with the final URL and no status; every asset linked with its field type", () => {
  const plan = buildLaunchPlan(localInput());
  const groups = ops(plan, "assetGroupOperation");
  assert.equal(groups.length, 1);
  const group = (groups[0].assetGroupOperation as { create: Record<string, unknown> }).create;
  assert.deepEqual(group.finalUrls, ["https://crumb.example.com"]);
  assert.equal("status" in group, false);

  const fieldTypes = ops(plan, "assetGroupAssetOperation").map(
    (entry) => (entry.assetGroupAssetOperation as { create: { fieldType: string } }).create.fieldType,
  );
  const count = (type: string) => fieldTypes.filter((value) => value === type).length;
  assert.equal(count("HEADLINE"), 3);
  assert.equal(count("LONG_HEADLINE"), 1);
  assert.equal(count("DESCRIPTION"), 2);
  assert.equal(count("BUSINESS_NAME"), 1);
  assert.equal(count(LOCAL_IMAGE_SPECS.landscape.fieldType), 1);
  assert.equal(count(LOCAL_IMAGE_SPECS.square.fieldType), 1);
  assert.equal(count(LOCAL_IMAGE_SPECS.logo.fieldType), 1);

  // Images travel inline as base64, and every link points at an asset created
  // earlier in the same batch — then the asset group, then the links.
  const body = plan.body.mutateOperations;
  const groupIndex = body.findIndex((entry) => "assetGroupOperation" in entry);
  const lastAsset = body.map((entry) => "assetOperation" in entry).lastIndexOf(true);
  const firstLink = body.findIndex((entry) => "assetGroupAssetOperation" in entry);
  assert.ok(lastAsset < groupIndex && groupIndex < firstLink);
  const imageAssets = ops(plan, "assetOperation").filter(
    (entry) => "imageAsset" in (entry.assetOperation as { create: Record<string, unknown> }).create,
  );
  assert.equal(imageAssets.length, 3);
});

test("the plan REFUSES missing assets, negatives, ad groups and a mismatched objective", () => {
  const kinds = (overrides: Partial<LaunchPlanInput>) =>
    buildLaunchPlan(localInput(overrides)).problems.map((problem) => problem.kind);
  assert.ok(kinds({ local: null }).includes("local_asset"));
  assert.ok(kinds({ local: assets({ images: [] }) }).includes("local_asset"));
  assert.ok(kinds({ negatives: [{ text: "free", matchType: "broad", adGroupName: null }] }).includes("not_for_local"));
  assert.ok(kinds({ objective: "website_traffic" }).includes("objective_mismatch"));
  assert.ok(!kinds({}).includes("no_ad_groups"), "no ad groups is correct for Performance Max");
});

// ── store locations ─────────────────────────────────────────────────────────

test("the location check reads ids only, one row; only a SUCCESSFUL empty read says there are none", () => {
  assert.match(STORE_LOCATION_QUERY, /^SELECT asset\.id FROM asset WHERE asset\.type = 'LOCATION' LIMIT 1$/);
  assert.equal(storeLocationProblem("found"), null);
  assert.match(storeLocationProblem("none") ?? "", /no store locations/);
  assert.match(storeLocationProblem("unknown") ?? "", /not a finding/);
  assert.doesNotMatch(storeLocationProblem("unknown") ?? "", /no store locations/);
});

test("the launch checks locations and reads images BEFORE the plan is built", () => {
  const launch = readFileSync("lib/google-ads/launch.ts", "utf8");
  const locations = launch.indexOf("readStoreLocationState(");
  const images = launch.indexOf("listGoogleImages(request.workspaceId");
  const plan = launch.indexOf("const plan = buildLaunchPlan(");
  assert.ok(locations > 0 && images > locations && plan > images);
});

// ── the rest of the flow ────────────────────────────────────────────────────

test("the next step for a Local store visits campaign skips keywords", () => {
  const step = nextStepFor({
    workspaceId: "w",
    pipelineId: "p",
    campaignType: "local",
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

test("the review checks the asset group with the launch's own rules and asks for no ad groups", () => {
  const base: ReadinessInput = {
    campaignType: "local",
    objective: "local_store_visits",
    adGroups: [],
    headlines: assets().headlines,
    descriptions: assets().descriptions,
    keywordCount: 0,
    reservedKeywordCount: 0,
    negativeCount: 0,
    sitelinkCount: 0,
    calloutCount: 0,
    snippetCount: 0,
    unapprovedAssetCount: 0,
    locationCodes: [2826],
    languageCodes: [],
    budgetDailyMicros: 500_000_000,
    budgetVerdict: null,
    budgetBlockers: [],
    policyStatus: "unknown",
    connectionStatus: "connected",
    connectionCustomerId: CUSTOMER,
    merchantCenterId: null,
    createdPaused: true,
    local: { ...assets(), images: assets().images.map((entry) => ({ ...entry, data: "" })) },
  };
  assert.deepEqual(
    reviewLaunch(base).filter((finding) => finding.severity === "blocker").map((finding) => finding.message),
    [],
  );
  const noImages = reviewLaunch({ ...base, local: { ...assets(), images: [] } }).filter(
    (finding) => finding.severity === "blocker",
  );
  assert.ok(noImages.some((finding) => /landscape image/.test(finding.message)));
});

test("Local store visits is an objective under Search, not a card; the draft is saved as `local`", () => {
  const setup = readFileSync("lib/ui/setup-progress.ts", "utf8");
  assert.match(setup, /option\.type !== "app" && option\.type !== "local"/);
  assert.match(setup, /localStoreVisits/);
  const wizard = readFileSync("components/campaigns/CreateCampaignWizard.tsx", "utf8");
  assert.match(wizard, /isLocalStore = platform === "google" && type === "rsa" && objective === "local_store_visits"/);
  assert.match(wizard, /isAppPromotion \? "app" : isLocalStore \? "local" :/);
  assert.match(wizard, /Local store visits is offered under Search/);
});
