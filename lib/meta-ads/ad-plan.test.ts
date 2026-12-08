import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  DEFAULT_CTA,
  adPlanFromRow,
  describeAd,
  emptyAdPlan,
  isAdWritten,
  isSendableAd,
  validateAd,
  type MetaAdPlanInput,
} from "./ad-plan";
import {
  MAX_IMAGE_BYTES,
  MIN_IMAGE_BYTES,
  SINGLE_IMAGE_ONLY,
  checkAdMedia,
  placementSurfaces,
  suggestedAspectRatio,
} from "./ad-media";
import { advantagePlacements, feedOnlyPlacements } from "./placements";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD, AND THE THREE THINGS THIS STEP MUST NOT GET WRONG.
//
//   · IT MUST NOT CHANGE WHAT AN EXISTING BUILD SENDS. The creative moved off
//     `MetaPipeline` onto the Ad row; a campaign written before that has to
//     read back, validate and launch with exactly the copy it always had.
//   · IT MUST NOT BLOCK ON A GUESS. Every media finding is advisory, because
//     this project has never made a live Meta ad call (V8).
//   · IT MUST NOT INVENT. Carousel and Dynamic Creative need a products model
//     this app does not have, and the refusal has to say so rather than
//     offering a format that quietly sends one card.
// ─────────────────────────────────────────────────────────────────────────────

const LINK = "https://example.com/sale";

function plan(overrides: Partial<MetaAdPlanInput> = {}): MetaAdPlanInput {
  return {
    ...emptyAdPlan(),
    primaryText: "Hand-thrown stoneware, fired in Devon.",
    headline: "Stoneware mugs",
    description: "Made to order.",
    ...overrides,
  };
}

const READY_IMAGE = {
  status: "attached",
  aspectRatio: "1:1",
  // UNMEASURED ON PURPOSE. These fixtures exercise the ASKED-FOR ratio, which
  // is what a generated image has and what every assertion below was written
  // against; the measured path has its own tests in `ad-media-dimensions`.
  width: null,
  height: null,
  contentType: "image/jpeg",
  byteSize: 250_000,
  metaImageHash: "abc123",
};

// ── the fallback that makes the move safe ───────────────────────────────────

test("A CAMPAIGN WRITTEN BEFORE THE AD ROW READS BACK UNCHANGED", () => {
  // The property that decides whether Step 6g was safe to ship. `setMetaCreative`
  // now writes the Ad row; a build from before that has only the campaign's
  // fields, and must still render and launch with exactly its own copy.
  const legacy = {
    primaryText: "Old copy that was already approved.",
    headline: "Old headline",
    description: "Old description",
    callToAction: "SHOP_NOW",
  };
  const read = adPlanFromRow(null, legacy);

  assert.equal(read.primaryText, "Old copy that was already approved.");
  assert.equal(read.headline, "Old headline");
  assert.equal(read.callToAction, "SHOP_NOW");
  assert.equal(isAdWritten(read), true);
});

test("THE AD ROW WINS WHENEVER IT EXISTS — including when it is empty", () => {
  // A merchant who cleared their headline MEANT to clear it. Falling back to
  // the campaign's frozen copy would put text they deleted back on screen, and
  // then launch it.
  const legacy = { primaryText: "Old", headline: "Old", description: "Old" };
  const read = adPlanFromRow(
    { primaryText: "", headline: "", description: "", callToAction: "LEARN_MORE" },
    legacy,
  );
  assert.equal(read.primaryText, "");
  assert.equal(read.headline, "");
  assert.equal(isAdWritten(read), false);
});

test("a campaign with neither reads back empty rather than half-written", () => {
  const read = adPlanFromRow(null, null);
  assert.deepEqual(read, emptyAdPlan());
  assert.equal(read.callToAction, DEFAULT_CTA);
  assert.equal(isAdWritten(read), false);
});

test("an unrecognised stored CTA falls back rather than throwing", () => {
  // A row is DATA. A value this app no longer offers must still be readable —
  // refusing to read it would make a campaign unopenable.
  assert.equal(adPlanFromRow({ callToAction: "NO_SUCH_CTA" }, null).callToAction, "NO_SUCH_CTA");
  assert.equal(adPlanFromRow({ callToAction: "" }, null).callToAction, DEFAULT_CTA);
  assert.equal(adPlanFromRow({ callToAction: null }, null).callToAction, DEFAULT_CTA);
});

test("a blank name and a blank ad-set link read back as absent, not as empty strings", () => {
  const read = adPlanFromRow({ name: "   ", adSetPlanId: "" }, null);
  assert.equal(read.name, null);
  assert.equal(read.adSetPlanId, null);
});

// ── the words ───────────────────────────────────────────────────────────────

test("an empty field is a PROBLEM and the ad is not sendable", () => {
  for (const field of ["primaryText", "headline", "description"] as const) {
    const verdict = validateAd({
      plan: plan({ [field]: "" }),
      linkUrl: LINK,
      media: READY_IMAGE,
      placements: feedOnlyPlacements(),
    });
    assert.equal(isSendableAd(verdict), false, field);
    assert.equal(verdict.complete, false, field);
  }
});

test("A LONG HEADLINE WARNS AND STILL LAUNCHES — nothing is truncated (D49)", () => {
  // Meta's published lengths are truncation guidance, not API validation.
  // Refusing at 40 would refuse copy Meta accepts; truncating would clip a
  // merchant's own words without telling them.
  const long = "A headline considerably longer than the forty characters Meta shows";
  const verdict = validateAd({
    plan: plan({ headline: long }),
    linkUrl: LINK,
    media: READY_IMAGE,
    placements: feedOnlyPlacements(),
  });
  assert.equal(isSendableAd(verdict), true);
  assert.ok(verdict.warnings.some((warning) => /Headline/.test(warning)));
});

test("a complete ad with an attached image is sendable and clean", () => {
  const verdict = validateAd({
    plan: plan(),
    linkUrl: LINK,
    media: READY_IMAGE,
    placements: feedOnlyPlacements(),
  });
  assert.deepEqual(verdict.problems, []);
  assert.equal(verdict.willSendImage, true);
  assert.equal(verdict.complete, true);
});

test("ONE SENTENCE ABOUT THE IMAGE, and it is the one that knows the placements", () => {
  // `validateCreative` has its own missing-image warning and `checkAdMedia` has
  // a better one — it knows the ratio, the upload state and where the ad runs.
  // Two would be two different answers to the same question.
  const verdict = validateAd({
    plan: plan(),
    linkUrl: LINK,
    media: null,
    placements: advantagePlacements(),
  });
  const imageWarnings = verdict.warnings.filter((warning) => /image/i.test(warning));
  assert.equal(imageWarnings.length, 1, imageWarnings.join(" | "));
});

// ── the media ───────────────────────────────────────────────────────────────

test("NO MEDIA FINDING EVER BLOCKS — V8 has not cleared (D61's reasoning)", () => {
  for (const media of [
    null,
    { ...READY_IMAGE, metaImageHash: null, status: "ready" },
    { ...READY_IMAGE, contentType: "image/gif" },
    { ...READY_IMAGE, byteSize: MAX_IMAGE_BYTES + 1 },
    { ...READY_IMAGE, byteSize: MIN_IMAGE_BYTES - 1 },
  ]) {
    const verdict = validateAd({
      plan: plan(),
      linkUrl: LINK,
      media,
      placements: advantagePlacements(),
    });
    assert.deepEqual(verdict.problems, [], JSON.stringify(media));
    assert.equal(isSendableAd(verdict), true);
  }
});

test("an image with no hash will not be sent, and the row says why", () => {
  const notUploaded = checkAdMedia(
    { ...READY_IMAGE, metaImageHash: null, status: "ready" },
    feedOnlyPlacements(),
  );
  assert.equal(notUploaded.willSendImage, false);
  assert.ok(notUploaded.warnings.some((warning) => warning.kind === "not_uploaded"));
  assert.match(notUploaded.warnings[0].message, /not been uploaded/);

  const queued = checkAdMedia(
    { ...READY_IMAGE, metaImageHash: null, status: "queued" },
    feedOnlyPlacements(),
  );
  assert.match(queued.warnings[0].message, /not ready yet/);
});

test("A SQUARE IMAGE IN STORIES IS FLAGGED — the check 6f could not make", () => {
  // Step 6f could only say "these placements include Stories"; Step 6d could
  // only say "this image is 1:1". Nobody could put the two together.
  const vertical = checkAdMedia(READY_IMAGE, {
    mode: "manual",
    publisherPlatforms: ["instagram"],
    instagramPositions: ["story"],
  });
  assert.ok(vertical.warnings.some((warning) => warning.kind === "vertical_mismatch"));
  assert.match(
    vertical.warnings.find((warning) => warning.kind === "vertical_mismatch")!.message,
    /letterboxed/,
  );

  // A 9:16 image in the same placements is correct and says nothing.
  const matched = checkAdMedia({ ...READY_IMAGE, aspectRatio: "9:16" }, {
    mode: "manual",
    publisherPlatforms: ["instagram"],
    instagramPositions: ["story"],
  });
  assert.equal(
    matched.warnings.some((warning) => warning.kind === "vertical_mismatch"),
    false,
  );
});

test("a vertical image in feed-only placements is flagged the other way", () => {
  const verdict = checkAdMedia({ ...READY_IMAGE, aspectRatio: "9:16" }, feedOnlyPlacements());
  assert.ok(verdict.warnings.some((warning) => warning.kind === "square_in_feed"));
});

test("an un-uploaded image is not ALSO nagged about its shape", () => {
  // It is not being sent, so its ratio is not yet the merchant's problem —
  // two warnings about one image is how people stop reading them.
  const verdict = checkAdMedia(
    { ...READY_IMAGE, metaImageHash: null, status: "ready" },
    { mode: "manual", publisherPlatforms: ["instagram"], instagramPositions: ["story"] },
  );
  assert.equal(
    verdict.warnings.some((warning) => warning.kind === "vertical_mismatch"),
    false,
  );
});

test("an aspect ratio this app does not model is ignored rather than guessed at", () => {
  const verdict = checkAdMedia({ ...READY_IMAGE, aspectRatio: "7:3" }, feedOnlyPlacements());
  assert.equal(
    verdict.warnings.some((warning) =>
      warning.kind === "vertical_mismatch" || warning.kind === "square_in_feed",
    ),
    false,
  );
});

// ── the shape to generate at ────────────────────────────────────────────────

test("THE SUGGESTED RATIO IS ONE THE GENERATOR CAN ACTUALLY PRODUCE", () => {
  // A recommendation the image generator cannot fulfil is one nobody can act on.
  const generatable = new Set(["1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16"]);
  for (const placements of [
    advantagePlacements(),
    feedOnlyPlacements(),
    { mode: "manual" as const, publisherPlatforms: ["instagram"], instagramPositions: ["reels"] },
    null,
  ]) {
    assert.ok(generatable.has(suggestedAspectRatio(placements)), String(placements?.mode));
  }
});

test("feed only → 1:1, explicitly vertical → 9:16, automatic → 3:4", () => {
  assert.equal(suggestedAspectRatio(feedOnlyPlacements()), "1:1");
  assert.equal(
    suggestedAspectRatio({
      mode: "manual",
      publisherPlatforms: ["instagram"],
      instagramPositions: ["reels"],
    }),
    "9:16",
  );
  // Automatic serves BOTH, so 9:16 would be wrong: it fills a Story and is
  // heavily letterboxed in a feed.
  assert.equal(suggestedAspectRatio(advantagePlacements()), "3:4");
  assert.equal(suggestedAspectRatio(null), "3:4");
});

test("automatic placements count as vertical, and an empty manual one is neither", () => {
  assert.deepEqual(placementSurfaces(advantagePlacements()), {
    vertical: true,
    feedOnly: false,
  });
  // An unfinished ad set is not a feed-only one — "feed only" is a positive
  // statement and needs positions to be true of.
  assert.deepEqual(placementSurfaces({ mode: "manual", publisherPlatforms: [] }), {
    vertical: false,
    feedOnly: false,
  });
});

// ── the format refusal ──────────────────────────────────────────────────────

test("CAROUSEL AND DYNAMIC CREATIVE ARE REFUSED, and the reason blames this app", () => {
  // Both need a product catalogue with a headline and an image per card. This
  // project has no `Product` collection and one headline, so offering the
  // format and sending one card would be the D47 failure one level down.
  assert.match(SINGLE_IMAGE_ONLY, /single-image/);
  assert.match(SINGLE_IMAGE_ONLY, /limitation here, not something your Meta account/);
});

// ── how it reads back ───────────────────────────────────────────────────────

test("the summary names the ad, its headline and what will happen to the image", () => {
  const verdict = validateAd({
    plan: plan({ name: "Autumn — mugs" }),
    linkUrl: LINK,
    media: READY_IMAGE,
    placements: feedOnlyPlacements(),
  });
  const summary = describeAd(plan({ name: "Autumn — mugs" }), verdict);
  assert.equal(summary.label, "Autumn — mugs");
  assert.equal(summary.copy, "Stoneware mugs");
  assert.match(summary.media, /uploaded to your Meta ad account/);

  const unnamed = describeAd(plan(), verdict);
  assert.equal(unnamed.label, "Untitled ad");
});

// ── the modules' boundaries ─────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

test("THE AD MODULES ARE PURE — no fetch, no clock, no database, no logging", () => {
  for (const rel of [
    "lib/meta-ads/ad-plan.ts",
    "lib/meta-ads/ad-media.ts",
    "lib/creative/store-grounding.ts",
  ]) {
    const text = source(rel);
    assert.doesNotMatch(text, /\bfetch\(/, rel);
    assert.doesNotMatch(text, /console\./, rel);
    assert.doesNotMatch(text, /process\.env/, rel);
    assert.doesNotMatch(text, /new Date\(\)/, rel);
    assert.doesNotMatch(text, /from ["']\.\.\/db\//, rel);
  }
});

test("NOTHING IN THE AD LAYER TOUCHES THE GRAPH TRANSPORT", () => {
  for (const rel of [
    "lib/meta-ads/ad-plan.ts",
    "lib/meta-ads/ad-media.ts",
    "lib/creative/store-grounding.ts",
    "app/api/meta-pipelines/[metaPipelineId]/ad/route.ts",
  ]) {
    assert.doesNotMatch(source(rel), /meta-ads\/(api|credentials|oauth)/, rel);
  }
});

test("THE AD IS WRITTEN THROUGH `setMetaCreative`, not a second writer", () => {
  // D59's guarantee: the merchant's editor and "use this AI variant" share one
  // implementation, so the text on the ad is always the text that will be sent.
  const route = source(
    "app/api/meta-pipelines/[metaPipelineId]/ad/route.ts",
  );
  assert.match(route, /setMetaCreative\(id, metaPipelineId,/);
  assert.doesNotMatch(route, /setMetaAdCreative/);

  // And that function now targets the AD row.
  const repo = source("lib/db/repo/meta-pipelines.ts");
  assert.match(repo, /return setMetaAdCreative\(workspaceId, metaPipelineId, creative\);/);
  assert.doesNotMatch(repo, /MetaPipeline\.findOneAndUpdate\([\s\S]{0,200}primaryText/);
});

test("the ad GET spends nothing — no Graph call, no model call", () => {
  const route = source(
    "app/api/meta-pipelines/[metaPipelineId]/ad/route.ts",
  );
  assert.doesNotMatch(route, /callAnthropic|consumeRateLimit|reserveWorkspaceCost/);
  assert.doesNotMatch(route, /enqueueWorkspaceJob/);
});

test("the ad route authorizes before it reads, and scopes every read", () => {
  const route = source(
    "app/api/meta-pipelines/[metaPipelineId]/ad/route.ts",
  );
  const helper = route.slice(route.indexOf("async function authorize"));
  const body = helper.slice(0, helper.indexOf("type Pipeline"));
  // Phase 8: the session and the workspace are one call, `requireWorkspace(request)` (S3).
  assert.ok(body.indexOf("requireWorkspace(request)") > 0);
  assert.ok(body.indexOf("requireWorkspace(request)") < body.indexOf("findMetaPipeline"));
  assert.match(route, /findMetaAdPlan\(workspaceId, pipeline\._id\)/);
  assert.match(route, /findMetaAdSetPlan\(workspaceId, pipeline\._id\)/);
});

test("A LAUNCHED AD REFUSES THE EDIT, with somewhere to do it instead", () => {
  const route = source(
    "app/api/meta-pipelines/[metaPipelineId]/ad/route.ts",
  );
  const put = route.slice(route.indexOf("export async function PUT"));
  // Locked = the ad exists or a launch is in flight. A campaign-only (partial)
  // launch stays editable, so the failed step can be fixed and resumed.
  assert.match(put, /metaBuildLock\([^)]*\)\) === "locked"/);
  assert.match(put, /status: 409/);
  assert.match(put, /Meta Ads Manager/);
});

test("the launch reads the AD at launch time rather than the campaign's fields", () => {
  const launch = source("lib/meta-ads/launch.ts");
  assert.match(launch, /ports\.findAdPlan\(request\.workspaceId, pipeline\._id\)/);
  assert.match(launch, /primaryText: ad\.primaryText/);
  assert.doesNotMatch(launch, /primaryText: pipeline\.primaryText/);
});

test("the editor re-derives no verdict of its own", () => {
  const editor = source("components/campaigns/ad/AdWorkspace.tsx");
  assert.doesNotMatch(editor, /validateAd|checkAdMedia|isSendableAd|validateCreative/);
});

test("THE EDITOR ADDS NO SECOND GENERATOR — it enqueues Step 6d's job", () => {
  const editor = source("components/campaigns/ad/AdWorkspace.tsx");
  assert.match(editor, /creative\/generate/);
  assert.match(editor, /creative\/variants/);
  // Applying a variant goes through the existing route, not a direct write.
  assert.doesNotMatch(editor, /setMetaCreative|ad-plan|buildCopyPrompt/);
});

// ── a carousel's headline lives on its cards ───────────────────────────────

test("A CAROUSEL DOES NOT REQUIRE AN AD-LEVEL HEADLINE OR DESCRIPTION", () => {
  // Meta takes both from each CARD. Asking for them here too would demand two
  // fields nothing sends, and hold up an ad whose every card was complete.
  const verdict = validateAd({
    plan: plan({ headline: "", description: "" }),
    linkUrl: LINK,
    media: READY_IMAGE,
    placements: advantagePlacements(),
    format: "carousel",
  });
  assert.deepEqual(verdict.problems, []);
  assert.equal(isSendableAd(verdict), true);
  assert.equal(verdict.complete, true);
});

test("A SINGLE-IMAGE AD STILL REQUIRES BOTH — nothing about it changed", () => {
  for (const format of ["single_image", undefined]) {
    const verdict = validateAd({
      plan: plan({ headline: "", description: "" }),
      linkUrl: LINK,
      media: READY_IMAGE,
      placements: advantagePlacements(),
      format,
    });
    assert.ok(verdict.problems.length > 0, `format ${format} must still require them`);
    assert.equal(isSendableAd(verdict), false);
    assert.equal(verdict.complete, false);
  }
});

test("a carousel STILL needs its primary text — that one is shared and is sent", () => {
  const verdict = validateAd({
    plan: plan({ primaryText: "", headline: "", description: "" }),
    linkUrl: LINK,
    media: READY_IMAGE,
    placements: advantagePlacements(),
    format: "carousel",
  });
  assert.ok(verdict.problems.length > 0);
  assert.equal(verdict.complete, false);
});

test("an over-long ad-level field is still reported on a carousel", () => {
  // Only the "this is empty" pair is dropped. A value that IS there and is too
  // long is worth saying something about either way.
  const verdict = validateAd({
    plan: plan({ headline: "x".repeat(5000) }),
    linkUrl: LINK,
    media: READY_IMAGE,
    placements: advantagePlacements(),
    format: "carousel",
  });
  assert.ok(verdict.problems.length > 0);
});

test("`isAdWritten` follows the same rule", () => {
  assert.equal(isAdWritten(plan({ headline: "", description: "" }), "carousel"), true);
  assert.equal(isAdWritten(plan({ headline: "", description: "" }), "single_image"), false);
  assert.equal(isAdWritten(plan({ primaryText: "" }), "carousel"), false);
});
