import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import { checkMetaLaunchReadiness } from "./launch-readiness";
import type { MetaLaunchPorts } from "./launch";
import { resolveCarouselCards, type StoredCardForLaunch } from "./carousel-cards";
import { adPlanFromRow } from "./ad-plan";
import { metaCreativeFingerprint } from "../copy/copy-fingerprint";
import { buildLaunchReview, launchReadiness, withMetaCheck } from "./launch-review";
import { MICROS_PER_UNIT } from "./budget";
import type { MetaAdsConnectionAttrs, MetaPipelineAttrs } from "../db/models";
import { readSourceText } from "../testing/source-scan";

// ─────────────────────────────────────────────────────────────────────────────
// ONE AUTHORITATIVE LAUNCH READINESS.
//
// Driven through the REAL `assembleMetaLaunchPlan` (via the readiness check) and
// the REAL carousel resolver, with fixture ports — so what is asserted here is
// what the POST and the worker would decide, not a copy of it.
//
// THE EXACT REPORTED FAILURE: a carousel whose cards show the products' own
// Shopify photos read "All 3 products have an image" on screen, and the launch
// refused it with "This carousel is not ready to send" after the button.
// ─────────────────────────────────────────────────────────────────────────────

const WS = "11111111-2222-4333-8444-555555555555";
const MP = "b1f3c2d4-0000-4000-8000-000000000001";
const REQUEST = { workspaceId: WS, metaPipelineId: MP, actorUserId: "user-1", workspaceWebsiteUrl: "https://clayfield.com" };

function pipeline(): MetaPipelineAttrs {
  return {
    _id: MP,
    workspaceId: WS,
    name: "Stoneware",
    campaignType: "meta_ad",
    objective: "website_traffic",
    stage: "creative_ready",
    budgetDailyMicros: 20 * MICROS_PER_UNIT,
    landingPageUrl: "https://clayfield.com/mugs",
    locationCode: 2826,
    primaryText: "",
    headline: "",
    description: "",
    callToAction: "SHOP_NOW",
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as MetaPipelineAttrs;
}

function connection(scopes?: string[]): MetaAdsConnectionAttrs {
  return {
    _id: "conn-1",
    workspaceId: WS,
    adAccountId: "act_1234567890",
    pageId: "9876543210",
    currencyCode: "GBP",
    status: "connected",
    scopes: scopes ?? ["ads_management", "pages_show_list", "business_management", "pages_manage_ads", "pages_read_engagement"],
    tokenExpiresAt: new Date(Date.now() + 40 * 86_400_000),
    accessTokenEnc: { keyVersion: 1, iv: "aa", ct: "bb", tag: "cc" },
    connectedAt: new Date(),
    updatedAt: new Date(),
  } as unknown as MetaAdsConnectionAttrs;
}

const CARDS = [
  { shopifyProductRef: "p-mug", headline: "Ridged mug", description: "", imageUrl: null },
  { shopifyProductRef: "p-jug", headline: "Tall jug", description: "", imageUrl: null },
  { shopifyProductRef: "p-bowl", headline: "Serving bowl", description: "", imageUrl: null },
];

/** An ad row, REVIEWED against its own text unless told otherwise. */
function adRow(overrides: Record<string, unknown> = {}, review: "current" | "stale" | "none" = "current") {
  const row: Record<string, unknown> = {
    primaryText: "Hand-thrown stoneware, fired in Devon.",
    headline: "Stoneware",
    description: "Made to order",
    callToAction: "SHOP_NOW",
    format: "carousel",
    cards: CARDS,
    ...overrides,
  };
  if (review !== "none") {
    row.policyStatus = "passed";
    row.reviewFingerprint =
      review === "current" ? metaCreativeFingerprint(adPlanFromRow(row as never, pipeline())) : "stale-fingerprint";
  }
  return row;
}

type CardImage = "approved_uploaded" | "approved_stored" | "product_photo_only" | "failed" | "gif";

function storedCard(card: (typeof CARDS)[number], image: CardImage): StoredCardForLaunch {
  const base = {
    shopifyProductRef: card.shopifyProductRef,
    headline: card.headline,
    description: card.description,
    productUrl: `https://clayfield.com/products/${card.shopifyProductRef}`,
    productTitle: card.headline,
  };
  switch (image) {
    case "approved_uploaded":
      return { ...base, asset: { id: `a-${card.shopifyProductRef}`, metaImageHash: "hash1", s3Key: "k", contentType: "image/jpeg", status: "attached" } };
    case "approved_stored":
      return { ...base, asset: { id: `a-${card.shopifyProductRef}`, metaImageHash: null, s3Key: "k", contentType: "image/jpeg", status: "ready" } };
    case "product_photo_only":
      return { ...base, productPhotoOnly: true, asset: null };
    case "failed":
      return { ...base, asset: { id: `a-${card.shopifyProductRef}`, metaImageHash: null, s3Key: null, contentType: null, status: "failed" } };
    case "gif":
      return { ...base, asset: { id: `a-${card.shopifyProductRef}`, metaImageHash: null, s3Key: "k", contentType: "image/gif", status: "ready" } };
  }
}

interface Fixture {
  ad?: Record<string, unknown> | null;
  cardImages?: CardImage[];
  singleImage?: { ok: true; hash: string | null; source: "approved" | "product_photo" | "none" } | { ok: false; problems: string[] };
  launched?: boolean;
  scopes?: string[];
}

/** Ports that READ fixtures and refuse any mutation — readiness makes none. */
function ports(fixture: Fixture = {}): { ports: MetaLaunchPorts; uploads: string[] } {
  const uploads: string[] = [];
  const mutate = async (): Promise<never> => {
    throw new Error("readiness must never mutate Meta or the database");
  };
  return {
    uploads,
    ports: {
      findPipeline: async () => pipeline(),
      findConnection: async () => connection(fixture.scopes),
      findAdPlan: async () => (fixture.ad === undefined ? adRow() : fixture.ad) as never,
      findAdSetPlan: async () => null as never,
      findSelectedAsset: async () => null as never,
      resolveSingleImage: async () => fixture.singleImage ?? { ok: true, hash: "hash-single", source: "approved" },
      // THE REAL RESOLVER, with the dry-run ports the readiness check uses.
      resolveCards: async (input) => {
        assert.equal(input.dryRun, true, "readiness must resolve cards in dry-run mode");
        const images = fixture.cardImages ?? CARDS.map(() => "approved_uploaded" as const);
        return resolveCarouselCards(
          input.cards.map((card, i) => storedCard(card as never, images[i])),
          {
            readAsset: async () => new Uint8Array(0),
            uploadImage: async ({ assetId }) => {
              uploads.push(assetId);
              return { ok: true, hash: "__dry__" };
            },
            recordHash: async () => {},
          },
        );
      },
      findCampaignForPipeline: async () => (fixture.launched ? ({ _id: "c1" } as never) : null),
      findAdForCampaign: async () => (fixture.launched ? ({ _id: "ad1" } as never) : null),
      validateUrl: async (url) => ({ url }),
      findCampaignByMetaId: mutate,
      findAdSetForCampaign: mutate,
      recordCampaign: mutate,
      recordAdSet: mutate,
      recordAd: mutate,
      recordChange: mutate,
      markLaunchFailed: mutate,
      advanceStage: mutate,
      createObject: mutate,
      findObjectByName: mutate,
    } as MetaLaunchPorts,
  };
}

async function readiness(fixture: Fixture = {}) {
  return checkMetaLaunchReadiness(REQUEST, ports(fixture).ports);
}

/** What the screen's Launch button would do with this readiness. */
function button(r: Awaited<ReturnType<typeof readiness>>, metaValidated = true) {
  const review = buildLaunchReview({
    readiness: r,
    adSetWarnings: [],
    adSetConfigured: true,
    review: { freshness: "current", status: "passed", warnings: 0 },
    imageWarnings: [],
    substituted: [],
  });
  const check = metaValidated ? { ready: true } : null;
  return launchReadiness({ review: withMetaCheck(review, check), check, launch: "not_launched" });
}

// ── THE EXACT CURRENT FAILURE ──────────────────────────────────────────────

test("A CAROUSEL CARD SHOWING ONLY THE PRODUCT'S PHOTO IS A BLOCKER — and Launch is disabled", async () => {
  const r = await readiness({ cardImages: ["approved_uploaded", "product_photo_only", "approved_uploaded"] });

  assert.equal(r.ready, false);
  const blocker = r.blockers.find((b) => b.area === "ad_images");
  assert.ok(blocker, "the missing card image must be a blocker");
  assert.equal(blocker.step, "ad_images", "its Fix goes to the Ad images step");
  assert.equal(blocker.field, "Card image");
  assert.match(blocker.problem, /Tall jug/, "it names the card");
  assert.match(blocker.problem, /product's own photo/, "it says why the picture on screen cannot be sent");
  assert.match(blocker.why, /carousel is sent whole or not at all/);

  // Even if Meta's validation had passed, the button stays disabled.
  const b = button(r);
  assert.equal(b.canLaunch, false);
  assert.equal(b.label, "Not ready to launch");
});

test("a card with NO picture at all is a blocker too", async () => {
  const r = await readiness({ cardImages: ["approved_uploaded", "approved_uploaded", "failed"] });
  assert.equal(r.ready, false);
  assert.ok(r.blockers.some((b) => b.area === "ad_images" && /Serving bowl/.test(b.problem)));
});

// ── invalid image readiness ────────────────────────────────────────────────

test("INVALID IMAGE READINESS blocks: a failed asset, and a type Meta is not sent", async () => {
  const failed = await readiness({ cardImages: ["failed", "approved_uploaded", "approved_uploaded"] });
  assert.ok(failed.blockers.some((b) => /failed generation/.test(b.problem)));

  const gif = await readiness({ cardImages: ["gif", "approved_uploaded", "approved_uploaded"] });
  assert.ok(gif.blockers.some((b) => /image\/gif/.test(b.problem) && /JPEG, PNG and WebP/.test(b.problem)));
  assert.equal(button(gif).canLaunch, false);
});

test("a SINGLE-IMAGE ad whose approved image cannot be sent is blocked, never sent blank", async () => {
  const unsendable = await readiness({
    ad: adRow({ format: "single_image", cards: [] }),
    singleImage: { ok: false, problems: ["“The ad's image”'s picture is not finished yet, so it cannot be sent."] },
  });
  assert.ok(unsendable.blockers.some((b) => b.area === "ad_images" && b.field === "Ad image"));

  const none = await readiness({
    ad: adRow({ format: "single_image", cards: [] }),
    singleImage: { ok: true, hash: null, source: "none" },
  });
  assert.ok(none.blockers.some((b) => b.area === "ad_images" && /no image that can be sent/.test(b.problem)));

  const photo = await readiness({
    ad: adRow({ format: "single_image", cards: [{ shopifyProductRef: "p-mug", headline: "", description: "", imageUrl: null }] }),
    singleImage: { ok: true, hash: null, source: "product_photo" },
  });
  assert.ok(photo.blockers.some((b) => /product's own photo/.test(b.problem)));
});

test("a carousel with too few cards is refused as a carousel — never downgraded to a single image", async () => {
  const r = await readiness({ ad: adRow({ cards: [CARDS[0]] }) });
  assert.equal(r.ready, false);
  assert.ok(r.blockers.some((b) => /at least 2 products/.test(b.problem)));
});

// ── stale review ───────────────────────────────────────────────────────────

test("A STALE REVIEW blocks, with the route's own sentence and a Fix to the review", async () => {
  const stale = await readiness({ ad: adRow({}, "stale") });
  const blocker = stale.blockers.find((b) => b.area === "review");
  assert.ok(blocker);
  assert.equal(blocker.step, "review");
  assert.match(blocker.problem, /edited since it was last reviewed/);
  assert.equal(button(stale).canLaunch, false);

  const never = await readiness({ ad: adRow({}, "none") });
  assert.ok(never.blockers.some((b) => b.area === "review" && /has not checked/.test(b.problem)));
});

// ── missing creative data ──────────────────────────────────────────────────

test("MISSING CREATIVE DATA blocks and routes to the Ad step", async () => {
  const noText = await readiness({ ad: adRow({ primaryText: "", headline: "", description: "" }) });
  assert.equal(noText.ready, false);
  assert.ok(noText.blockers.some((b) => b.step === "ad"));

  const noHeadline = await readiness({
    ad: adRow({ cards: [CARDS[0], { ...CARDS[1], headline: "" }, CARDS[2]] }),
  });
  assert.ok(noHeadline.blockers.some((b) => b.step === "ad" && /headline/i.test(b.problem)));
});

// ── a fully valid launch ───────────────────────────────────────────────────

test("A FULLY VALID CAROUSEL is ready — and Launch enables on the SERVER'S gate alone", async () => {
  const r = await readiness();
  assert.deepEqual(r.blockers, []);
  assert.equal(r.ready, true);
  // The button agrees with the gate the POST enforces: ready is ready, whether
  // or not the optional Meta pre-check has been run.
  assert.equal(button(r, false).canLaunch, true);
  assert.equal(button(r, false).label, "Ready to launch");
  assert.equal(button(r, true).canLaunch, true);
});

test("a stored-but-not-uploaded image is SENDABLE — the launch uploads it at send time", async () => {
  const r = await readiness({ cardImages: ["approved_stored", "approved_stored", "approved_uploaded"] });
  assert.equal(r.ready, true);
});

test("READINESS UPLOADS NOTHING: the dry-run branch returns before the real upload exists", () => {
  const launch = source("lib/meta-ads/carousel-launch.ts");
  const fn = launch.slice(launch.indexOf("function resolutionPorts("));
  const dry = fn.indexOf("if (input.dryRun)");
  const dryReturn = fn.indexOf("return {", dry);
  const upload = fn.indexOf("uploadMetaAdImage(");
  assert.ok(dry > 0 && dryReturn > dry && upload > 0);
  // The dry branch's own return comes first and contains no upload call.
  const dryBlock = fn.slice(dry, fn.indexOf("}\n  return {", dry));
  assert.doesNotMatch(dryBlock, /uploadMetaAdImage|markAssetAttached|readCreativeAsset/);
  // And readiness always asks for it.
  assert.match(source("lib/meta-ads/launch-readiness.ts"), /assembleMetaLaunchPlan\(\{ \.\.\.request, dryRun: true \}/);
});

test("an already-launched campaign is not launchable again", async () => {
  const r = await readiness({ launched: true });
  assert.equal(r.alreadyLaunched, true);
  assert.equal(r.ready, false);
});

// ── the wiring: one result, everywhere ─────────────────────────────────────

const ROOT = join(import.meta.dirname, "..", "..");
function source(rel: string): string {
  return readSourceText(join(ROOT, rel))
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}
const ROUTE = source("app/api/meta-pipelines/[metaPipelineId]/launch/route.ts"); // Phase 8: re-pointed (S3)
const HANDLER = source("lib/queue/handlers/meta-campaign-launch.ts");
const PAGE = source("app/app/meta-pipelines/[metaPipelineId]/preview/page.tsx"); // Phase 8: re-pointed (S3)
const REVIEW = source("lib/meta-ads/launch-review.ts");

test("THE POST RE-RUNS THE GATE before it queues anything", () => {
  const post = ROUTE.slice(ROUTE.indexOf("export async function POST"));
  const gate = post.indexOf("checkMetaLaunchReadiness(");
  const refuse = post.indexOf("if (!readiness.ready)");
  const enqueue = post.indexOf("enqueueWorkspaceJob(");
  const stage = post.indexOf('advanceMetaPipelineStage(workspace._id, metaPipelineId, "launch_pending")');
  assert.ok(gate > 0 && refuse > gate && enqueue > refuse && stage > enqueue);
  assert.match(post, /status: 409/);
});

test("THE WORKER RE-RUNS IT immediately before the first Meta mutation", () => {
  const gate = HANDLER.indexOf("checkMetaLaunchReadiness(");
  const launch = HANDLER.indexOf("launchMetaCampaign({");
  assert.ok(gate > 0 && launch > gate);
  assert.match(HANDLER, /if \(!readiness\.ready && !readiness\.alreadyLaunched\)/);
  assert.match(HANDLER, /failure: \{ kind: "not_authorized" \}/);
});

test("THE GET CHECK starts from it, before any metered Meta call", () => {
  const get = ROUTE.slice(ROUTE.indexOf("export async function GET"), ROUTE.indexOf("export async function POST"));
  assert.ok(get.indexOf("checkMetaLaunchReadiness(") < get.indexOf("checkMetaLaunch({"));
  assert.match(get, /blockers: readiness\.blockers/);
});

test("THE SCREEN'S BLOCKERS ARE THE SERVER'S — it cannot call Ready what the route would refuse", () => {
  assert.match(PAGE, /checkMetaLaunchReadiness\(\{/);
  assert.match(PAGE, /buildLaunchReview\(\{\s*readiness,/);
  // No independent rule left in the screen's model.
  assert.doesNotMatch(REVIEW, /launchReviewGate\(|launchRequirements|validateAdSetPlan/);
  assert.match(REVIEW, /input\.readiness\.blockers\.map\(asFinding\)/);
});

// ── THE META PERMISSION ROOT CAUSE ─────────────────────────────────────────

test("THE OLD GRANT WITHOUT PAGE PERMISSIONS BLOCKS BEFORE ANY META CALL, naming what is missing", async () => {
  // The failing workspace's exact grant. Before this fix it reached Meta's
  // validate-only creative and came back #200 "permission … on that ad account".
  const r = await readiness({ scopes: ["pages_show_list", "ads_management", "business_management", "public_profile"] });
  assert.equal(r.ready, false);
  const blocker = r.blockers.find((b) => b.area === "connection");
  assert.ok(blocker, "the missing Page permission must be a connection blocker");
  assert.equal(blocker.step, "connection", "its Fix is the reconnect");
  assert.match(blocker.problem, /Meta permission|Reconnect/);
  assert.equal(button(r).canLaunch, false);
});
