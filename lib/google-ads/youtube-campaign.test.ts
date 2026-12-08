import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  YOUTUBE_ONLY_CHANNELS,
  parseYoutubeVideo,
  validateYoutubeAssets,
  validateYoutubeText,
  youtubeWatchUrl,
  type YoutubeAssets,
} from "./youtube-campaign";
import { imageRolesFor, type LocalImage } from "./local-campaign";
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
import { storeLocalImage } from "./local-images";
import { nextStepFor } from "./next-step";
import { reviewLaunch, type ReadinessInput } from "./launch-readiness";

const CUSTOMER = "1234567890";
const PIPELINE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const VIDEO = "dQw4w9WgXcQ";

function logo(overrides: Partial<LocalImage> = {}): LocalImage {
  return { role: "logo", data: "AAAA", contentType: "image/png", width: 512, height: 512, byteSize: 20_000, ...overrides };
}

function assets(overrides: Partial<YoutubeAssets> = {}): YoutubeAssets {
  return {
    headlines: ["Bake like a pro at home"],
    longHeadlines: ["Watch how our sourdough kits make bakery bread in your own kitchen"],
    descriptions: ["Everything you need for great sourdough, delivered."],
    businessName: "Crumb Bakery",
    videoId: VIDEO,
    images: [logo()],
    ...overrides,
  };
}

function youtubeInput(overrides: Partial<LaunchPlanInput> = {}): LaunchPlanInput {
  return {
    customerId: CUSTOMER,
    pipelineId: PIPELINE,
    campaignType: "youtube",
    objective: "youtube_reach",
    campaignName: defaultCampaignName(PIPELINE, "Sourdough video"),
    budgetName: defaultBudgetName(PIPELINE),
    budgetDailyMicros: 500_000_000,
    locationCode: 2826,
    adGroups: [],
    finalUrl: "https://crumb.example.com/kits",
    youtube: assets(),
    ...overrides,
  };
}

function ops(plan: ReturnType<typeof buildLaunchPlan>, key: string): Record<string, unknown>[] {
  return plan.body.mutateOperations.filter((entry) => key in entry);
}

// ── the video link ──────────────────────────────────────────────────────────

test("every common YouTube link shape gives the same 11-character id", () => {
  for (const link of [
    `https://www.youtube.com/watch?v=${VIDEO}`,
    `https://www.youtube.com/watch?v=${VIDEO}&t=42s`,
    `https://youtu.be/${VIDEO}`,
    `https://youtu.be/${VIDEO}?si=abc`,
    `https://www.youtube.com/shorts/${VIDEO}`,
    `https://www.youtube.com/embed/${VIDEO}`,
    `https://m.youtube.com/watch?v=${VIDEO}`,
    `youtube.com/watch?v=${VIDEO}`,
    VIDEO,
  ]) {
    assert.deepEqual(parseYoutubeVideo(link), { ok: true, videoId: VIDEO }, link);
  }
  assert.equal(youtubeWatchUrl(VIDEO), `https://www.youtube.com/watch?v=${VIDEO}`);
});

test("anything that is not one YouTube video is REFUSED, never guessed", () => {
  for (const link of [
    "",
    "https://vimeo.com/123456",
    "https://evil.example.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/playlist?list=PL123",
    "https://www.youtube.com/watch?v=short",
    "https://www.youtube.com/@somechannel",
    "not a link",
  ]) {
    assert.equal(parseYoutubeVideo(link).ok, false, link);
  }
});

// ── the ad's own rules ──────────────────────────────────────────────────────

test("text limits: headlines 40, long headlines and descriptions 90, at least one of each", () => {
  assert.deepEqual(validateYoutubeText(["a"], ["b"], ["c"]), []);
  assert.ok(validateYoutubeText(["x".repeat(41)], ["b"], ["c"]).length > 0);
  assert.deepEqual(validateYoutubeText(["x".repeat(40)], ["b"], ["c"]), [], "40 is allowed");
  assert.ok(validateYoutubeText([], ["b"], ["c"]).some((p) => p.field === "headlines"));
  assert.ok(validateYoutubeText(["a"], [], ["c"]).some((p) => p.field === "longHeadlines"));
  assert.ok(validateYoutubeText(["a"], ["b"], []).some((p) => p.field === "descriptions"));
  assert.ok(validateYoutubeText(["a", "b", "c", "d", "e", "f"], ["b"], ["c"]).length > 0, "at most 5");
});

test("the ad needs a video, a business name and a logo — and takes ONLY a logo", () => {
  assert.deepEqual(validateYoutubeAssets(assets()), []);
  const fields = (overrides: Partial<YoutubeAssets>) => validateYoutubeAssets(assets(overrides)).map((p) => p.field);
  assert.ok(fields({ videoId: null }).includes("video"));
  assert.ok(fields({ videoId: "bad" }).includes("video"));
  assert.ok(fields({ businessName: "" }).includes("businessName"));
  assert.ok(fields({ images: [] }).includes("images"));
  assert.ok(fields({ images: [logo(), { ...logo(), role: "landscape", width: 1200, height: 628 }] }).includes("images"));
  assert.ok(fields({ images: [logo({ width: 600, height: 300 })] }).includes("images"), "logo must be square");
});

// ── objective ⇔ type ────────────────────────────────────────────────────────

test("YouTube goes ONLY with the internal `youtube` type, bids for CLICKS, needs no Merchant Center", () => {
  assert.deepEqual(objectivesForType("youtube"), ["youtube_reach"]);
  assert.equal(objectiveTypeMismatch("youtube", "youtube_reach"), null);
  assert.ok(objectiveTypeMismatch("rsa", "youtube_reach"));
  assert.ok(objectiveTypeMismatch("youtube", "website_traffic"));
  assert.equal(defaultObjectiveFor("youtube"), "youtube_reach");
  assert.equal(biddingStrategyFor("youtube_reach"), "TARGET_SPEND", "maximize clicks — the merchant's choice");
  assert.equal(usesConversionBidding("youtube_reach"), false);
  assert.equal(requiresMerchantCenter("youtube"), false);
});

// ── the plan sent to Google ─────────────────────────────────────────────────

test("the campaign is DEMAND_GEN with maximize clicks, no sub type, no network settings, PAUSED", () => {
  const plan = buildLaunchPlan(youtubeInput());
  assert.deepEqual(plan.problems, []);
  const campaign = (ops(plan, "campaignOperation")[0].campaignOperation as { create: Record<string, unknown> }).create;
  assert.equal(campaign.advertisingChannelType, "DEMAND_GEN");
  assert.equal("advertisingChannelSubType" in campaign, false);
  assert.deepEqual(campaign.targetSpend, {});
  assert.equal("maximizeConversions" in campaign, false);
  assert.equal("networkSettings" in campaign, false);
  assert.equal("shoppingSetting" in campaign, false);
  assert.equal(campaign.status, "PAUSED");
  const budget = (ops(plan, "campaignBudgetOperation")[0].campaignBudgetOperation as { create: Record<string, unknown> }).create;
  assert.equal(budget.explicitlyShared, false);
});

test("ONE ad group with no type, shown on YOUTUBE ONLY", () => {
  const plan = buildLaunchPlan(youtubeInput());
  const groups = ops(plan, "adGroupOperation");
  assert.equal(groups.length, 1);
  const group = (groups[0].adGroupOperation as { create: Record<string, unknown> }).create;
  assert.equal("type" in group, false);
  assert.deepEqual(group.demandGenAdGroupSettings, { channelControls: { selectedChannels: YOUTUBE_ONLY_CHANNELS } });
  assert.deepEqual(YOUTUBE_ONLY_CHANNELS, {
    youtubeInStream: true,
    youtubeInFeed: true,
    youtubeShorts: true,
    discover: false,
    gmail: false,
    display: false,
    maps: false,
  });
  const criteria = ops(plan, "adGroupCriterionOperation").map(
    (entry) => (entry.adGroupCriterionOperation as { create: Record<string, unknown> }).create,
  );
  assert.equal(criteria.some((criterion) => "keyword" in criterion), false, "no keywords");
});

test("Demand Gen targets LOCATION on the ad group, never the campaign, and the ad has a NAME", () => {
  // Both measured against Google on 2026-12-02 (v25, validate-only): a
  // campaign-level location was refused, and `ad.name` was REQUIRED.
  const plan = buildLaunchPlan(youtubeInput());
  const campaignLocations = ops(plan, "campaignCriterionOperation").filter(
    (entry) => "location" in (entry.campaignCriterionOperation as { create: Record<string, unknown> }).create,
  );
  assert.equal(campaignLocations.length, 0);
  const groupLocations = ops(plan, "adGroupCriterionOperation").filter(
    (entry) => "location" in (entry.adGroupCriterionOperation as { create: Record<string, unknown> }).create,
  );
  assert.ok(groupLocations.length >= 1, "the market is still targeted, on the ad group");
  const ad = (ops(plan, "adGroupAdOperation")[0].adGroupAdOperation as { create: { ad: { name?: string } } }).create.ad;
  assert.ok(ad.name && ad.name.length > 0);
});

test("ONE Demand Gen video ad referencing the video and logo created earlier in the same batch", () => {
  const plan = buildLaunchPlan(youtubeInput());
  const assetsOps = ops(plan, "assetOperation").map(
    (entry) => (entry.assetOperation as { create: Record<string, unknown> }).create,
  );
  const video = assetsOps.find((asset) => "youtubeVideoAsset" in asset);
  assert.deepEqual(video?.youtubeVideoAsset, { youtubeVideoId: VIDEO });
  const logoAsset = assetsOps.find((asset) => "imageAsset" in asset);
  assert.ok(logoAsset);

  const ads = ops(plan, "adGroupAdOperation");
  assert.equal(ads.length, 1);
  const ad = (ads[0].adGroupAdOperation as { create: { ad: Record<string, unknown> } }).create.ad;
  assert.deepEqual(ad.finalUrls, ["https://crumb.example.com/kits"]);
  const responsive = ad.demandGenVideoResponsiveAd as Record<string, unknown>;
  assert.deepEqual(responsive.videos, [{ asset: video?.resourceName }]);
  assert.deepEqual(responsive.logoImages, [{ asset: logoAsset?.resourceName }]);
  assert.deepEqual(responsive.businessName, { text: "Crumb Bakery" });
  assert.deepEqual(responsive.headlines, [{ text: "Bake like a pro at home" }]);
  assert.equal((responsive.longHeadlines as unknown[]).length, 1);
  assert.equal((responsive.descriptions as unknown[]).length, 1);

  const body = plan.body.mutateOperations;
  const lastAsset = body.map((entry) => "assetOperation" in entry).lastIndexOf(true);
  const groupIndex = body.findIndex((entry) => "adGroupOperation" in entry);
  const adIndex = body.findIndex((entry) => "adGroupAdOperation" in entry);
  assert.ok(lastAsset < groupIndex && groupIndex < adIndex);
});

test("the plan REFUSES a missing ad, negatives, extensions, ad groups and a mismatched objective", () => {
  const kinds = (overrides: Partial<LaunchPlanInput>) =>
    buildLaunchPlan(youtubeInput(overrides)).problems.map((problem) => problem.kind);
  assert.ok(kinds({ youtube: null }).includes("youtube_asset"));
  assert.ok(kinds({ youtube: assets({ videoId: null }) }).includes("youtube_asset"));
  assert.ok(kinds({ negatives: [{ text: "free", matchType: "broad", adGroupName: null }] }).includes("not_for_youtube"));
  assert.ok(kinds({ assets: [{ kind: "callout", calloutText: "Free delivery" }] }).includes("not_for_youtube"));
  assert.ok(kinds({ objective: "sales" }).includes("objective_mismatch"));
  assert.ok(!kinds({}).includes("no_ad_groups"));
});

// ── images, flow and review ─────────────────────────────────────────────────

test("a YouTube campaign takes only a logo on the Images step", async () => {
  assert.deepEqual(imageRolesFor("youtube"), ["logo"]);
  assert.deepEqual(imageRolesFor("rsa"), []);
  const refused = await storeLocalImage({
    workspaceId: "ws",
    pipelineId: "p",
    campaignType: "youtube",
    role: "landscape",
    source: "upload",
    sourceImageUrl: null,
    bytes: new Uint8Array(10),
    contentType: "image/jpeg",
    userId: "u",
  });
  assert.equal(refused.ok, false);
});

test("after its text, a YouTube campaign's next step is its logo — never keywords", () => {
  const base = {
    workspaceId: "w",
    pipelineId: "p",
    campaignType: "youtube",
    feedLabel: null,
    keywordsAdded: 0,
    keywordsSelected: 0,
    groupBased: false,
    groupsTotal: 0,
    groupsWithCopy: 0,
    stage: "draft",
    launched: false,
  };
  assert.equal(nextStepFor({ ...base, campaignCopySendable: false })?.id, "write_copy");
  const logoStep = nextStepFor({ ...base, campaignCopySendable: true, imagesComplete: false });
  assert.equal(logoStep?.id, "add_images");
  assert.equal(logoStep?.title, "Add your logo");
});

test("the review checks the YouTube ad with the launch's own rules and says it bids for clicks", () => {
  const base: ReadinessInput = {
    campaignType: "youtube",
    objective: "youtube_reach",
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
    youtube: { ...assets(), images: [logo({ data: "" })] },
  };
  const findings = reviewLaunch(base);
  assert.deepEqual(findings.filter((finding) => finding.severity === "blocker").map((finding) => finding.message), []);
  assert.ok(findings.some((finding) => /maximize CLICKS, not views or reach/.test(finding.message)));
  const noVideo = reviewLaunch({ ...base, youtube: { ...assets(), videoId: null } });
  assert.ok(noVideo.some((finding) => finding.severity === "blocker" && finding.area === "video"));
});

test("YouTube is an objective under Search, not a card; the draft is saved as `youtube`, the form says it bids for clicks", () => {
  const setup = readFileSync("lib/ui/setup-progress.ts", "utf8");
  assert.match(setup, /option\.type !== "youtube"/);
  assert.match(setup, /youtubeReach/);
  const wizard = readFileSync("components/campaigns/CreateCampaignWizard.tsx", "utf8");
  assert.match(wizard, /isYoutube = platform === "google" && type === "rsa" && objective === "youtube_reach"/);
  assert.match(wizard, /isYoutube \? "youtube" : type/);
  // Phase 7: the emphasis is Polaris (`<strong>` → `<s-text type="strong">`); the words are the same.
  assert.match(wizard, /bids for clicks<\/s-text>, not for views or reach/);
});
