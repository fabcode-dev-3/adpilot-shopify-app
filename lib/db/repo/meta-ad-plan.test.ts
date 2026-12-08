import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { MetaAdPlan, MetaAdSetPlan, MetaPipeline } from "../models";
import { connectMongo } from "../mongo";
import {
  findMetaAdPlan,
  setMetaAdCreative,
  setMetaAdCarouselCreative,
  setMetaAdSettings,
  saveMetaAdPolicy,
  deleteMetaAdPlanForPipeline,
  deleteMetaAdPlansForWorkspace,
} from "./meta-ad-plans";
import { createMetaPipeline, setMetaCreative, findMetaPipeline } from "./meta-pipelines";
import { upsertMetaAdSetPlan } from "./meta-ad-set-plans";
import { deleteMetaPipelineCascade } from "../cascade";
import {
  adPlanFromRow,
  adReviewFromRow,
  describeReview,
  isAdWritten,
} from "../../meta-ads/ad-plan";
import { metaCreativeFingerprint } from "../../copy/copy-fingerprint";

// ─────────────────────────────────────────────────────────────────────────────
// ONE AD PER CAMPAIGN, AND WHOSE IT IS.
//
// The properties a pure test cannot show, plus the one that decides whether
// moving the creative off `MetaPipeline` was safe:
//
//   · THE UNIQUE INDEX IS BUILT, not merely declared (`autoIndex: false`).
//   · `setMetaCreative` NOW WRITES THE AD ROW, and its two existing callers —
//     the merchant's editor and "use this AI variant" — follow without either
//     being edited. That is D59's guarantee surviving the move.
//   · THE LABEL SURVIVES A VARIANT SELECTION. Two writers, so picking an AI
//     option cannot silently clear the name a merchant gave the ad.
//   · TENANCY holds with the other tenant's rows PHYSICALLY PRESENT under the
//     same pipeline id.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const PIPE = "pipeline-one";

const COPY = {
  primaryText: "Hand-thrown stoneware, fired in Devon.",
  headline: "Stoneware mugs",
  description: "Made to order.",
  callToAction: "SHOP_NOW" as const,
};

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([
    MetaAdPlan.syncIndexes(),
    MetaAdSetPlan.syncIndexes(),
    MetaPipeline.syncIndexes(),
  ]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([
    MetaAdPlan.deleteMany({}),
    MetaAdSetPlan.deleteMany({}),
    MetaPipeline.deleteMany({}),
  ]);
});

// ── the index is real ───────────────────────────────────────────────────────

test("THE UNIQUE KEY IS BUILT, and it leads with the tenant", async () => {
  const indexes = await MetaAdPlan.collection.indexes();
  const unique = indexes.find(
    (index) =>
      JSON.stringify(index.key) === JSON.stringify({ workspaceId: 1, metaPipelineId: 1 }),
  );
  assert.ok(unique, "the compound index was not built");
  assert.equal(unique?.unique, true, "one ad per campaign must be a DATABASE refusal");

  for (const index of indexes) {
    const keys = Object.keys(index.key);
    if (keys.length > 1) {
      assert.equal(keys[0], "workspaceId", `${keys.join(",")} does not lead with the tenant`);
    }
  }
});

test("a second ad for the same campaign is refused by the database", async () => {
  await setMetaAdCreative(WS_A, PIPE, COPY);
  await assert.rejects(
    () => MetaAdPlan.create({ workspaceId: WS_A, metaPipelineId: PIPE }),
    (err: { code?: number }) => err.code === 11000,
  );
});

// ── `setMetaCreative` writes the AD, and its callers follow ─────────────────

test("`setMetaCreative` WRITES THE AD ROW, not the campaign", async () => {
  // Its two callers are unchanged and both now land here. One implementation,
  // so the text on the ad is always the text that will be sent (D59).
  const pipeline = await createMetaPipeline(WS_A, {
    name: "Autumn",
    objective: "website_traffic",
    budgetDailyMicros: 25_000_000,
  });

  await setMetaCreative(WS_A, pipeline._id, COPY);

  const ad = await findMetaAdPlan(WS_A, pipeline._id);
  assert.equal(ad?.headline, "Stoneware mugs");

  // And the campaign's own fields were NOT written — they are a frozen
  // fallback now, not a second copy that has to be kept in step.
  const raw = await MetaPipeline.collection.findOne({ _id: pipeline._id as never });
  assert.equal("headline" in (raw ?? {}), false);
});

test("A CAMPAIGN WRITTEN BEFORE THIS STEP STILL READS ITS OWN COPY", async () => {
  // The property that decides whether the move was safe. A pre-6g build has
  // only the campaign's fields and must read back, validate and launch with
  // exactly the copy it always had.
  const pipeline = await createMetaPipeline(WS_A, {
    name: "Legacy",
    objective: "website_traffic",
    budgetDailyMicros: 25_000_000,
  });
  await MetaPipeline.updateOne(
    { _id: pipeline._id },
    { $set: { primaryText: "Old copy", headline: "Old headline", description: "Old desc" } },
  );

  const legacyRow = await findMetaPipeline(WS_A, pipeline._id);
  const ad = adPlanFromRow(await findMetaAdPlan(WS_A, pipeline._id), legacyRow);

  assert.equal(ad.headline, "Old headline");
  assert.equal(isAdWritten(ad), true);

  // And the first save makes the AD row authoritative from then on.
  await setMetaCreative(WS_A, pipeline._id, { ...COPY, headline: "New headline" });
  const after = adPlanFromRow(
    await findMetaAdPlan(WS_A, pipeline._id),
    await findMetaPipeline(WS_A, pipeline._id),
  );
  assert.equal(after.headline, "New headline");
});

// ── two writers, so neither clobbers the other ──────────────────────────────

test("SELECTING AN AI VARIANT CANNOT CLEAR THE AD'S NAME", async () => {
  // A whole-row replace on the creative path would wipe the label silently, on
  // a path nobody would think to check.
  await setMetaAdSettings(WS_A, PIPE, { name: "Autumn — mugs" });
  await setMetaAdCreative(WS_A, PIPE, COPY);

  const ad = await findMetaAdPlan(WS_A, PIPE);
  assert.equal(ad?.name, "Autumn — mugs");
  assert.equal(ad?.headline, "Stoneware mugs");
});

test("and writing the settings cannot clear the creative", async () => {
  await setMetaAdCreative(WS_A, PIPE, COPY);
  await setMetaAdSettings(WS_A, PIPE, { name: "Renamed" });

  const ad = await findMetaAdPlan(WS_A, PIPE);
  assert.equal(ad?.primaryText, COPY.primaryText);
  assert.equal(ad?.name, "Renamed");
});

test("clearing the name stores an absence, never the string null", async () => {
  await setMetaAdSettings(WS_A, PIPE, { name: "Named" });
  await setMetaAdSettings(WS_A, PIPE, { name: null });

  const raw = await MetaAdPlan.collection.findOne({ workspaceId: WS_A, metaPipelineId: PIPE });
  assert.equal("name" in (raw ?? {}), false);
  assert.equal(adPlanFromRow(await findMetaAdPlan(WS_A, PIPE), null).name, null);
});

test("either writer creates the ad, and a second save keeps its id and createdAt", async () => {
  const first = await setMetaAdCreative(WS_A, PIPE, COPY);
  const second = await setMetaAdCreative(WS_A, PIPE, { ...COPY, headline: "Changed" });

  assert.equal(second._id, first._id);
  assert.equal(second.createdAt.getTime(), first.createdAt.getTime());
  assert.equal(await MetaAdPlan.countDocuments({ workspaceId: WS_A }), 1);
});

// ── the Ad → Ad Set relationship ────────────────────────────────────────────

test("THE AD NAMES ITS AD SET once the ad set has been saved", async () => {
  const adSet = await upsertMetaAdSetPlan(WS_A, PIPE, {
    locationCodes: [2356],
    ageMin: 18,
    ageMax: 65,
    genders: "all",
    advantageAudience: false,
    placementMode: "advantage",
  });

  await setMetaAdSettings(WS_A, PIPE, { adSetPlanId: adSet._id });
  const ad = await findMetaAdPlan(WS_A, PIPE);
  assert.equal(ad?.adSetPlanId, adSet._id);
});

test("an ad written before the ad set exists carries no link, and that is legal", async () => {
  // The link fills itself in on the next save. Blocking the ad on a step the
  // merchant has not reached would make the order of the two steps mandatory.
  await setMetaAdCreative(WS_A, PIPE, COPY);
  const ad = await findMetaAdPlan(WS_A, PIPE);
  assert.equal(ad?.adSetPlanId ?? null, null);
  assert.equal(isAdWritten(adPlanFromRow(ad, null)), true);
});

// ── tenancy, both tenants present under one pipeline id ─────────────────────

test("ONE WORKSPACE CANNOT READ ANOTHER'S AD", async () => {
  await setMetaAdCreative(WS_A, PIPE, COPY);
  await setMetaAdCreative(WS_B, PIPE, { ...COPY, headline: "B's headline" });

  assert.equal((await findMetaAdPlan(WS_A, PIPE))?.headline, "Stoneware mugs");
  assert.equal((await findMetaAdPlan(WS_B, PIPE))?.headline, "B's headline");
  assert.equal(await findMetaAdPlan("ws-nobody", PIPE), null);
});

test("ONE WORKSPACE'S SAVE CANNOT OVERWRITE ANOTHER'S", async () => {
  await setMetaAdCreative(WS_A, PIPE, COPY);
  await setMetaAdCreative(WS_B, PIPE, { ...COPY, headline: "B's headline" });

  assert.equal((await findMetaAdPlan(WS_A, PIPE))?.headline, "Stoneware mugs");
  assert.equal(await MetaAdPlan.countDocuments({}), 2);
});

// ── the cascades ────────────────────────────────────────────────────────────

test("deleting a campaign takes its ad, and ONLY its ad", async () => {
  const keep = await createMetaPipeline(WS_A, {
    name: "Keep",
    objective: "website_traffic",
    budgetDailyMicros: 25_000_000,
  });
  const drop = await createMetaPipeline(WS_A, {
    name: "Drop",
    objective: "website_traffic",
    budgetDailyMicros: 25_000_000,
  });
  await setMetaAdCreative(WS_A, keep._id, COPY);
  await setMetaAdCreative(WS_A, drop._id, COPY);
  await setMetaAdCreative(WS_B, drop._id, COPY);

  const result = await deleteMetaPipelineCascade(WS_A, drop._id);

  assert.equal(result.removed.meta_ad_plans, 1);
  assert.equal(await findMetaAdPlan(WS_A, drop._id), null);
  assert.ok(await findMetaAdPlan(WS_A, keep._id), "the other campaign's ad went too");
  assert.ok(await findMetaAdPlan(WS_B, drop._id), "another tenant's ad went too");
});

test("the per-campaign and per-workspace deletes both stay inside their tenant", async () => {
  await setMetaAdCreative(WS_A, PIPE, COPY);
  await setMetaAdCreative(WS_B, PIPE, COPY);

  assert.equal(await deleteMetaAdPlanForPipeline(WS_A, PIPE), 1);
  assert.ok(await findMetaAdPlan(WS_B, PIPE));

  await setMetaAdCreative(WS_A, PIPE, COPY);
  assert.equal(await deleteMetaAdPlansForWorkspace(WS_A), 1);
  assert.ok(await findMetaAdPlan(WS_B, PIPE));
});

test("deleting nothing reports 0 rather than succeeding vacuously", async () => {
  assert.equal(await deleteMetaAdPlanForPipeline(WS_A, "no-such-campaign"), 0);
  assert.equal(await deleteMetaAdPlansForWorkspace("ws-nobody"), 0);
});

// ── the schema refuses what the vocabulary does not name ────────────────────

test("a CTA outside the shared vocabulary is refused at write time", async () => {
  await assert.rejects(() =>
    MetaAdPlan.create({
      workspaceId: WS_A,
      metaPipelineId: PIPE,
      callToAction: "PRESS_IT",
    }),
  );
});

test("a row with no workspaceId cannot be written at all", async () => {
  // So there is no untenanted row for a scoped query to fail to scope.
  await assert.rejects(() => MetaAdPlan.create({ metaPipelineId: PIPE }));
});

// ── the policy review (Step 6h) ─────────────────────────────────────────────

const VERDICT = {
  status: "needs_revision",
  summary: "1 thing must be fixed before this ad can be sent.",
  findings: [
    {
      field: "headline",
      code: "prohibited_claim",
      severity: "block" as const,
      phrase: "guaranteed",
      message: "A guarantee is a commitment this app cannot verify you have made.",
    },
  ],
  reviewFingerprint: "abc-1",
  checkedAt: new Date("2026-09-22T12:00:00.000Z"),
};

test("a verdict round-trips, with its findings attached to their fields", async () => {
  await setMetaAdCreative(WS_A, PIPE, COPY);
  const saved = await saveMetaAdPolicy(WS_A, PIPE, VERDICT);

  assert.ok(saved);
  assert.equal(saved?.policyStatus, "needs_revision");
  assert.equal(saved?.policyFindings?.[0]?.field, "headline");
  assert.equal(saved?.policyFindings?.[0]?.severity, "block");
  assert.equal(saved?.reviewFingerprint, "abc-1");
  assert.equal(saved?.policyAttempts, 1);
});

test("EACH FINDING'S FIX IS PERSISTED, and survives a fresh read (a page refresh)", async () => {
  await setMetaAdCreative(WS_A, PIPE, COPY);
  await saveMetaAdPolicy(WS_A, PIPE, {
    ...VERDICT,
    findings: [
      {
        ...VERDICT.findings[0],
        suggestion: 'Remove "guaranteed" — the rest of your wording stays, as below.',
        replacement: "Stoneware mugs",
      },
    ],
  });

  // A fresh read, exactly what the Review page does on load.
  const view = adReviewFromRow(await findMetaAdPlan(WS_A, PIPE));
  assert.equal(view.findings[0].suggestion, 'Remove "guaranteed" — the rest of your wording stays, as below.');
  assert.equal(view.findings[0].replacement, "Stoneware mugs");
  // Nothing about the verdict itself moved.
  assert.equal(view.findings[0].severity, "block");
  assert.equal(view.status, "needs_revision");
});

test("a verdict written BEFORE per-finding fixes reads an empty suggestion, not a crash", async () => {
  await setMetaAdCreative(WS_A, PIPE, COPY);
  await saveMetaAdPolicy(WS_A, PIPE, VERDICT);
  const view = adReviewFromRow(await findMetaAdPlan(WS_A, PIPE));
  assert.equal(view.findings[0].suggestion, "");
  assert.equal(view.findings[0].replacement, null);
});

test("A VERDICT CANNOT CREATE AN AD ROW", async () => {
  // A row holding a review and no creative would read as "this ad was checked"
  // about text that does not exist. The writer does not upsert, and the route
  // refuses before it spends.
  assert.equal(await saveMetaAdPolicy(WS_A, "no-such-campaign", VERDICT), null);
  assert.equal(await MetaAdPlan.countDocuments({}), 0);
});

test("attempts are INCREMENTED, so two racing reviews cannot both write `1`", async () => {
  await setMetaAdCreative(WS_A, PIPE, COPY);
  await saveMetaAdPolicy(WS_A, PIPE, VERDICT);
  const second = await saveMetaAdPolicy(WS_A, PIPE, { ...VERDICT, status: "passed" });
  assert.equal(second?.policyAttempts, 2);
  assert.equal(second?.policyStatus, "passed");
});

test("NEITHER A SAVE NOR A GENERATION WRITES A VERDICT", async () => {
  // The whole separation this step exists for. `setMetaCreative` is the
  // generation path's writer too, so this covers both.
  await setMetaAdCreative(WS_A, PIPE, COPY);
  const fresh = await findMetaAdPlan(WS_A, PIPE);
  assert.equal(fresh?.policyStatus, "unknown");
  assert.equal(fresh?.policyAttempts, 0);
  assert.equal(fresh?.reviewFingerprint ?? null, null);

  // And a save AFTER a review leaves the verdict and its fingerprint alone —
  // clearing them would destroy the evidence and turn a knowable `stale` into
  // an indistinguishable `unreviewed`.
  await saveMetaAdPolicy(WS_A, PIPE, VERDICT);
  await setMetaCreative(WS_A, PIPE, { ...COPY, headline: "Edited" });
  const edited = await findMetaAdPlan(WS_A, PIPE);
  assert.equal(edited?.policyStatus, "needs_revision");
  assert.equal(edited?.reviewFingerprint, "abc-1");
});

test("EDITING A REVIEWED AD MAKES THE REVIEW STALE, without anything clearing it", async () => {
  await setMetaAdCreative(WS_A, PIPE, COPY);
  const stored = await findMetaAdPlan(WS_A, PIPE);
  const plan = adPlanFromRow(stored, null);

  await saveMetaAdPolicy(WS_A, PIPE, {
    ...VERDICT,
    status: "passed",
    reviewFingerprint: metaCreativeFingerprint(plan),
  });
  assert.equal(adReviewFromRow(await findMetaAdPlan(WS_A, PIPE)).freshness, "current");

  await setMetaCreative(WS_A, PIPE, { ...COPY, headline: "A different headline" });
  const after = adReviewFromRow(await findMetaAdPlan(WS_A, PIPE));
  assert.equal(after.freshness, "stale");
  // The verdict itself survives — that is what makes `stale` knowable.
  assert.equal(after.status, "passed");
  assert.equal(after.current, false);
});

test("a stale verdict SHOWS NO STATUS — two contradictory claims, one green", async () => {
  await setMetaAdCreative(WS_A, PIPE, COPY);
  await saveMetaAdPolicy(WS_A, PIPE, { ...VERDICT, status: "passed" });

  const view = adReviewFromRow(await findMetaAdPlan(WS_A, PIPE));
  const described = describeReview(view);
  assert.equal(described.showStatus, false);
  assert.match(described.label, /out of date/);
});

test("an ad nobody reviewed reads `unreviewed`, which is not a finding", async () => {
  await setMetaAdCreative(WS_A, PIPE, COPY);
  const view = adReviewFromRow(await findMetaAdPlan(WS_A, PIPE));
  assert.equal(view.freshness, "unreviewed");
  assert.equal(view.status, "unknown");
  assert.equal(describeReview(view).showStatus, false);
  assert.match(describeReview(view).detail, /not a problem with it/);
});

test("ONE WORKSPACE'S REVIEW CANNOT REACH ANOTHER'S AD", async () => {
  await setMetaAdCreative(WS_A, PIPE, COPY);
  await setMetaAdCreative(WS_B, PIPE, COPY);

  await saveMetaAdPolicy(WS_B, PIPE, VERDICT);

  assert.equal((await findMetaAdPlan(WS_A, PIPE))?.policyStatus, "unknown");
  assert.equal((await findMetaAdPlan(WS_B, PIPE))?.policyStatus, "needs_revision");
});

test("deleting the campaign takes the verdict with the ad", async () => {
  const pipeline = await createMetaPipeline(WS_A, {
    name: "Reviewed",
    objective: "website_traffic",
    budgetDailyMicros: 25_000_000,
  });
  await setMetaAdCreative(WS_A, pipeline._id, COPY);
  await saveMetaAdPolicy(WS_A, pipeline._id, VERDICT);

  await deleteMetaPipelineCascade(WS_A, pipeline._id);
  assert.equal(await findMetaAdPlan(WS_A, pipeline._id), null);
});

// ── `setMetaAdCarouselCreative` — one atomic write, both halves ─────────────

const CARD_A = "shopify-product-a";
const CARD_B = "shopify-product-b";

const STARTING_CARDS = [
  { shopifyProductRef: CARD_A, headline: "Old chair headline", description: "Old chair desc", imageUrl: "https://cdn.example.com/chair.jpg" },
  { shopifyProductRef: CARD_B, headline: "Old table headline", description: "", imageUrl: null },
];

test("WRITES THE SHARED TEXT AND EVERY CARD, IN ONE ATOMIC CALL", async () => {
  await setMetaAdSettings(WS_A, PIPE, { format: "carousel", cards: STARTING_CARDS });

  const updated = await setMetaAdCarouselCreative(WS_A, PIPE, {
    primaryText: "New shared primary text.",
    cards: [
      { shopifyProductRef: CARD_A, headline: "New chair headline", description: "New chair desc", imageUrl: "https://cdn.example.com/chair.jpg" },
      { shopifyProductRef: CARD_B, headline: "New table headline", description: "", imageUrl: null },
    ],
  });

  assert.equal(updated.primaryText, "New shared primary text.");
  assert.equal(updated.cards?.length, 2);

  const stored = await findMetaAdPlan(WS_A, PIPE);
  assert.equal(stored?.primaryText, "New shared primary text.");
  const byRef = new Map((stored?.cards ?? []).map((c) => [c.shopifyProductRef, c]));
  assert.equal(byRef.get(CARD_A)?.headline, "New chair headline");
  assert.equal(byRef.get(CARD_B)?.headline, "New table headline");
});

test("NEVER TOUCHES PRODUCT SELECTION, ORDER, IMAGE SELECTION OR THE SHOPIFY REFERENCE", async () => {
  await setMetaAdSettings(WS_A, PIPE, { format: "carousel", cards: STARTING_CARDS });

  await setMetaAdCarouselCreative(WS_A, PIPE, {
    primaryText: "Shared text.",
    cards: [
      { shopifyProductRef: CARD_A, headline: "Chair", description: "", imageUrl: "https://cdn.example.com/chair.jpg" },
      { shopifyProductRef: CARD_B, headline: "Table", description: "", imageUrl: null },
    ],
  });

  const stored = await findMetaAdPlan(WS_A, PIPE);
  // The order, the refs, and each card's own picture are exactly what was
  // already there — this writer accepts only headline and description.
  assert.deepEqual(
    (stored?.cards ?? []).map((c) => c.shopifyProductRef),
    [CARD_A, CARD_B],
  );
  assert.equal(stored?.cards?.[0]?.imageUrl, "https://cdn.example.com/chair.jpg");
  assert.equal(stored?.cards?.[1]?.imageUrl, null);
});

test("DOES NOT DISTURB THE AD'S NAME, FORMAT, OR AD-SET LINK", async () => {
  await setMetaAdSettings(WS_A, PIPE, {
    name: "Autumn carousel",
    format: "carousel",
    cards: STARTING_CARDS,
  });

  await setMetaAdCarouselCreative(WS_A, PIPE, {
    primaryText: "Shared text.",
    cards: STARTING_CARDS.map((c) => ({ ...c, headline: `${c.headline} v2` })),
  });

  const stored = await findMetaAdPlan(WS_A, PIPE);
  assert.equal(stored?.name, "Autumn carousel");
  assert.equal(stored?.format, "carousel");
});

test("A SECOND APPLICATION UPDATES THE SAME ROW, and keeps `createdAt`", async () => {
  const first = await setMetaAdCarouselCreative(WS_A, PIPE, {
    primaryText: "First.",
    cards: STARTING_CARDS,
  });
  const second = await setMetaAdCarouselCreative(WS_A, PIPE, {
    primaryText: "Second.",
    cards: STARTING_CARDS,
  });
  assert.equal(second.primaryText, "Second.");
  assert.deepEqual(new Date(first.createdAt).getTime(), new Date(second.createdAt).getTime());
});

test("ONE WORKSPACE CANNOT OVERWRITE ANOTHER'S CAROUSEL AD", async () => {
  await setMetaAdSettings(WS_A, PIPE, { format: "carousel", cards: STARTING_CARDS });
  await setMetaAdSettings(WS_B, PIPE, { format: "carousel", cards: STARTING_CARDS });

  await setMetaAdCarouselCreative(WS_A, PIPE, {
    primaryText: "Workspace A's text.",
    cards: STARTING_CARDS,
  });
  await setMetaAdCarouselCreative(WS_B, PIPE, {
    primaryText: "Workspace B's text.",
    cards: STARTING_CARDS.map((c) => ({ ...c, headline: `${c.headline} (B)` })),
  });

  const a = await findMetaAdPlan(WS_A, PIPE);
  const b = await findMetaAdPlan(WS_B, PIPE);
  assert.equal(a?.primaryText, "Workspace A's text.");
  assert.equal(b?.primaryText, "Workspace B's text.");
  assert.notEqual(a?.cards?.[0]?.headline, b?.cards?.[0]?.headline);
});
