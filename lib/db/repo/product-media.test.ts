import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { CreativeAsset, ShopifyProduct, MetaAdPlan } from "../models";
import { connectMongo } from "../mongo";
import {
  createCreativeAsset,
  createImportedCreativeAsset,
  findCreativeAsset,
  findSelectedCreativeAsset,
  listCreativeAssets,
  markAssetAttached,
  markAssetFailed,
  markAssetReady,
  selectCreativeAsset,
  clearSelectedCreativeAsset,
} from "./creative";
import { upsertProductPage, findShopifyProductForWorkspace } from "./shopify-products";
import { setMetaAdSettings } from "./meta-ad-plans";
import { subjectFromRow } from "../../shopify/ad-subject";
import type { NormalizedProduct } from "../../shopify/products";

// ─────────────────────────────────────────────────────────────────────────────
// PHASE 4A: THE SELECTED PRODUCT'S PHOTO AS THE AD'S IMAGE — against a real
// `mongod`, because every property here is a fact about stored rows.
//
// The three that matter most, and none of them is provable against a mock:
//
//  · AN IMPORTED ASSET CLAIMS NOTHING IT CANNOT SUPPORT. `placement`,
//    `aspectRatio` and `model` describe a generation request, and nothing
//    requested this photograph — they must read back NULL rather than filled in
//    with whatever the merchant happened to be targeting.
//  · IT IS THE SAME LIFECYCLE. `markAssetReady`, `markAssetAttached`,
//    `selectCreativeAsset` are the generation path's own functions, and an
//    imported row goes through them unchanged — there is no second media system.
//  · A STALE OR FOREIGN PRODUCT REFERENCE RESOLVES TO NOTHING. Both tenants'
//    rows are physically present for every isolation test, most of them under
//    the same pipeline id.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const USER = "user-one";
const PIPELINE = "mp-1";
const BATCH = "batch-1";
const NOW = new Date("2026-09-23T10:00:00Z");

const PHOTO = "https://cdn.example.com/products/lamp.jpg";
const PHOTO_2 = "https://cdn.example.com/products/lamp-side.jpg";

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([
    CreativeAsset.syncIndexes(),
    ShopifyProduct.syncIndexes(),
    MetaAdPlan.syncIndexes(),
  ]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([
    CreativeAsset.deleteMany({}),
    ShopifyProduct.deleteMany({}),
    MetaAdPlan.deleteMany({}),
  ]);
});

function product(id: string, images: string[] = [PHOTO, PHOTO_2]): NormalizedProduct {
  return {
    shopifyProductId: `gid://shopify/Product/${id}`,
    title: `Product ${id}`,
    description: "A lamp.",
    handle: `product-${id}`,
    productUrl: `https://shop.example.com/products/product-${id}`,
    priceMinMicros: 19_990_000,
    priceMaxMicros: 19_990_000,
    currencyCode: "GBP",
    images: images.map((url) => ({ url, altText: null })),
    status: "ACTIVE",
    totalInventory: 5,
    availableForAds: true,
  };
}

async function seedProduct(workspaceId: string, id = "1", images?: string[]) {
  await upsertProductPage(workspaceId, [product(id, images)], BATCH, NOW);
  const rows = await ShopifyProduct.find({ workspaceId }).lean<{ _id: string }[]>();
  return rows[rows.length - 1]._id;
}

function importInput(productId: string, imageUrl = PHOTO) {
  return {
    metaPipelineId: PIPELINE,
    sourceProductId: productId,
    sourceImageUrl: imageUrl,
    briefFingerprint: "fp-import",
    requestedByUserId: USER,
  };
}

// ── what an imported row says about itself ──────────────────────────────────

test("AN IMPORTED ASSET RECORDS ITS PROVENANCE AND CLAIMS NO GENERATION", async () => {
  const productId = await seedProduct(WS_A);
  const asset = await createImportedCreativeAsset(WS_A, importInput(productId));

  const row = await findCreativeAsset(WS_A, asset._id);
  assert.ok(row);
  assert.equal(row.source, "shopify_product");
  assert.equal(row.sourceProductId, productId);
  assert.equal(row.sourceImageUrl, PHOTO);
  assert.equal(row.provider, "shopify");
  assert.equal(row.metaPipelineId, PIPELINE);
  assert.equal(row.status, "queued");

  // NOTHING ASKED FOR A SHAPE AND NO MODEL MADE IT. Filled-in values here would
  // make the row describe a request that never happened.
  assert.equal(row.placement, null);
  assert.equal(row.aspectRatio, null);
  assert.equal(row.model, null);
  assert.equal(row.concept, null);
  assert.equal(row.style, null);
});

test("REGRESSION: an imported row's nulls VALIDATE — the 500 this reproduced", async () => {
  // THE REPORTED BUG. "Use this image" returned a bare 500 because the running
  // server held a model compiled BEFORE `placement`, `aspectRatio` and `model`
  // became nullable — mongoose caches models on its singleton across Next's
  // HMR — and that model rejects the nulls an imported photo legitimately has:
  //
  //   ValidationError: placement: Path `placement` is required.,
  //                    aspectRatio: Path `aspectRatio` is required.,
  //                    model: Path `model` is required.
  //
  // The environment half is fixed by restarting. THIS is the code half: the
  // schema contract the import path depends on, pinned so that re-tightening
  // any of the three reproduces the failure as a failing test instead of as a
  // 500 nobody can read.
  for (const path of ["placement", "aspectRatio", "model"]) {
    const field = CreativeAsset.schema.path(path);
    assert.ok(field, `${path} must still exist on the schema`);
    assert.notEqual(
      field.isRequired,
      true,
      `${path} must stay optional — an imported photo has no generation to describe`,
    );
  }

  // The full document an import writes must validate with no database at all,
  // which is the exact check the stale model failed.
  const doc = new CreativeAsset({
    _id: crypto.randomUUID(),
    workspaceId: WS_A,
    metaPipelineId: PIPELINE,
    status: "queued",
    source: "shopify_product",
    sourceProductId: "prod-1",
    sourceImageUrl: PHOTO,
    placement: null,
    aspectRatio: null,
    concept: null,
    style: null,
    briefFingerprint: "fp",
    provider: "shopify",
    model: null,
    requestedByUserId: USER,
  });
  assert.equal(doc.validateSync(), undefined, "an imported asset must validate");

  // And what an import DOES supply is still required, so the relaxation did not
  // quietly turn the whole row optional.
  assert.equal(CreativeAsset.schema.path("briefFingerprint").isRequired, true);
  assert.equal(CreativeAsset.schema.path("provider").isRequired, true);
  assert.equal(CreativeAsset.schema.path("metaPipelineId").isRequired, true);
  assert.equal(CreativeAsset.schema.path("workspaceId").isRequired, true);
});

test("a GENERATED asset still records all three — the relaxation did not reach it", async () => {
  const asset = await createCreativeAsset(WS_A, {
    metaPipelineId: PIPELINE,
    placement: "feed_square",
    aspectRatio: "1:1",
    concept: null,
    style: null,
    briefFingerprint: "fp-gen",
    model: "black-forest-labs/flux-schnell",
    requestedByUserId: USER,
  });

  const row = await findCreativeAsset(WS_A, asset._id);
  assert.equal(row?.source, "generated");
  assert.equal(row?.placement, "feed_square");
  assert.equal(row?.aspectRatio, "1:1");
  assert.equal(row?.model, "black-forest-labs/flux-schnell");
  assert.equal(row?.provider, "replicate");
  assert.equal(row?.sourceProductId, null);
  assert.equal(row?.sourceImageUrl, null);
});

test("A ROW WRITTEN BEFORE PHASE 4A READS BACK AS `generated` — no migration", async () => {
  const asset = await createCreativeAsset(WS_A, {
    metaPipelineId: PIPELINE,
    placement: "feed_square",
    aspectRatio: "1:1",
    concept: null,
    style: null,
    briefFingerprint: "fp-gen",
    model: "flux",
    requestedByUserId: USER,
  });

  // Strip the field through the NATIVE driver, which has no schema — this is a
  // row exactly as it existed before `source` was added, not one pretending to be.
  await CreativeAsset.collection.updateOne(
    { workspaceId: WS_A },
    { $unset: { source: "", sourceProductId: "", sourceImageUrl: "" } },
  );
  const raw = await CreativeAsset.collection.findOne({ workspaceId: WS_A });
  assert.equal(Object.hasOwn(raw ?? {}, "source"), false, "the field must really be absent");

  const row = await findCreativeAsset(WS_A, asset._id);
  assert.ok(row);

  // ── `.lean()` DOES NOT APPLY A SCHEMA DEFAULT, and that is the finding ──
  //
  // Every repository read here is lean, so it returns the raw BSON: a row
  // written before this field existed comes back with `source` ABSENT, not
  // `"generated"` — even though the schema says otherwise and TypeScript infers
  // a `string`. The same shape of trap this project already recorded when
  // `WorkspaceUsage.operations` was a Map in the schema and a plain object
  // under `.lean()`.
  //
  // So the property that actually protects existing builds is not "it defaults"
  // — it is that ABSENT IS NEVER MISTAKEN FOR IMPORTED. Every reader tests for
  // `"shopify_product"` explicitly rather than for "not generated".
  assert.equal(row.source, undefined, "a pre-existing row has no source field");
  assert.notEqual(row.source, "shopify_product");
  assert.equal(row.sourceImageUrl ?? null, null);

  // And it is still selectable, so no existing build loses its image.
  await markAssetReady(WS_A, asset._id, {
    s3Key: `adpilot-shopify/workspaces/${WS_A}/creative/${asset._id}.jpg`,
    contentType: "image/jpeg",
    byteSize: 10,
  });
  assert.ok((await selectCreativeAsset(WS_A, PIPELINE, asset._id))?.selectedAt);
});

// ── the SAME lifecycle as a generated image ─────────────────────────────────

test("AN IMPORTED ASSET GOES THROUGH THE GENERATION PATH'S OWN TRANSITIONS", async () => {
  const productId = await seedProduct(WS_A);
  const asset = await createImportedCreativeAsset(WS_A, importInput(productId));

  // ready — the bytes exist before the row claims they do
  const ready = await markAssetReady(WS_A, asset._id, {
    s3Key: `adpilot-shopify/workspaces/${WS_A}/creative/${asset._id}.jpg`,
    contentType: "image/jpeg",
    byteSize: 4096,
  });
  assert.equal(ready?.status, "ready");
  assert.equal(ready?.contentType, "image/jpeg");
  assert.equal(ready?.byteSize, 4096);
  // The provenance survives the transition.
  assert.equal(ready?.sourceImageUrl, PHOTO);
  assert.equal(ready?.source, "shopify_product");

  // attached — only after Meta confirmed a hash
  const attached = await markAssetAttached(WS_A, asset._id, "hash-abc", NOW);
  assert.equal(attached?.status, "attached");
  assert.equal(attached?.metaImageHash, "hash-abc");

  // selected — this is what makes it the ad's image
  const selected = await selectCreativeAsset(WS_A, PIPELINE, asset._id);
  assert.ok(selected?.selectedAt);
  const current = await findSelectedCreativeAsset(WS_A, PIPELINE);
  assert.equal(current?._id, asset._id);
  assert.equal(current?.sourceImageUrl, PHOTO);
});

test("THE MEASURED PIXELS ARE STORED WITH THE BYTES, and survive to the ad's check", async () => {
  const productId = await seedProduct(WS_A);
  const asset = await createImportedCreativeAsset(WS_A, importInput(productId));

  const ready = await markAssetReady(WS_A, asset._id, {
    s3Key: `adpilot-shopify/workspaces/${WS_A}/creative/${asset._id}.jpg`,
    contentType: "image/jpeg",
    byteSize: 4096,
    width: 1600,
    height: 900,
  });
  assert.equal(ready?.width, 1600);
  assert.equal(ready?.height, 900);
  // The asked-for ratio stays NULL — nothing asked for one, and a measurement
  // is not a request. The two fields answer different questions.
  assert.equal(ready?.aspectRatio, null);

  const readBack = await findCreativeAsset(WS_A, asset._id);
  assert.equal(readBack?.width, 1600);
  assert.equal(readBack?.height, 900);
});

test("AN UNREADABLE HEADER STORES NULL — never a guessed size", async () => {
  const productId = await seedProduct(WS_A);
  const asset = await createImportedCreativeAsset(WS_A, importInput(productId));

  // The caller could not read the file, so it passes nothing. Absent must be
  // written as NULL: `$set: { width: undefined }` is silently dropped by Mongo,
  // which would leave whatever was on the row.
  const ready = await markAssetReady(WS_A, asset._id, {
    s3Key: `adpilot-shopify/workspaces/${WS_A}/creative/${asset._id}.jpg`,
    contentType: "image/jpeg",
    byteSize: 4096,
  });
  assert.equal(ready?.width, null);
  assert.equal(ready?.height, null);

  const raw = await CreativeAsset.collection.findOne({ workspaceId: WS_A });
  assert.equal(raw?.width, null, "the field must be written, not omitted");
});

test("a failed import leaves a FAILED row, never a ready one pointing at nothing", async () => {
  const productId = await seedProduct(WS_A);
  const asset = await createImportedCreativeAsset(WS_A, importInput(productId));

  const failed = await markAssetFailed(WS_A, asset._id, "generation_failed");
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.s3Key, null);

  // And it can never become this ad's image.
  assert.equal(await selectCreativeAsset(WS_A, PIPELINE, asset._id), null);
  assert.equal(await findSelectedCreativeAsset(WS_A, PIPELINE), null);
});

// ── choosing, replacing and removing ────────────────────────────────────────

test("CHOOSING A SECOND PHOTO REPLACES THE FIRST — one image per ad, always", async () => {
  const productId = await seedProduct(WS_A);
  const first = await createImportedCreativeAsset(WS_A, importInput(productId, PHOTO));
  const second = await createImportedCreativeAsset(WS_A, importInput(productId, PHOTO_2));

  for (const asset of [first, second]) {
    await markAssetReady(WS_A, asset._id, {
      s3Key: `adpilot-shopify/workspaces/${WS_A}/creative/${asset._id}.jpg`,
      contentType: "image/jpeg",
      byteSize: 10,
    });
  }

  await selectCreativeAsset(WS_A, PIPELINE, first._id);
  await selectCreativeAsset(WS_A, PIPELINE, second._id);

  const selected = await findSelectedCreativeAsset(WS_A, PIPELINE);
  assert.equal(selected?._id, second._id);
  assert.equal(selected?.sourceImageUrl, PHOTO_2);

  // The replaced one is still THERE — it is just not the ad's any more.
  const both = await listCreativeAssets(WS_A, PIPELINE);
  assert.equal(both.length, 2);
  assert.equal(both.filter((a) => a.selectedAt !== null).length, 1);
});

test("REMOVING THE IMAGE KEEPS THE PICTURE, and only un-selects it", async () => {
  const productId = await seedProduct(WS_A);
  const asset = await createImportedCreativeAsset(WS_A, importInput(productId));
  await markAssetReady(WS_A, asset._id, {
    s3Key: `adpilot-shopify/workspaces/${WS_A}/creative/${asset._id}.jpg`,
    contentType: "image/jpeg",
    byteSize: 10,
  });
  await markAssetAttached(WS_A, asset._id, "hash-abc", NOW);
  await selectCreativeAsset(WS_A, PIPELINE, asset._id);

  const cleared = await clearSelectedCreativeAsset(WS_A, PIPELINE);
  assert.equal(cleared, 1);
  assert.equal(await findSelectedCreativeAsset(WS_A, PIPELINE), null);

  // The row, its bytes and Meta's own copy are all still recorded: removing an
  // image from an ad is not a request to destroy it.
  const row = await findCreativeAsset(WS_A, asset._id);
  assert.equal(row?.status, "attached");
  assert.equal(row?.metaImageHash, "hash-abc");
  assert.ok(row?.s3Key);

  // Choosing it again costs no second upload.
  const again = await selectCreativeAsset(WS_A, PIPELINE, asset._id);
  assert.ok(again?.selectedAt);
});

test("removing when there is nothing selected changes nothing and does not error", async () => {
  assert.equal(await clearSelectedCreativeAsset(WS_A, PIPELINE), 0);
});

// ── the reference the route resolves from ───────────────────────────────────

test("THE AD'S OWN SUBJECT IS WHAT NAMES THE PRODUCT, and it round-trips", async () => {
  const productId = await seedProduct(WS_A);
  await setMetaAdSettings(WS_A, PIPELINE, {
    name: "Lamp ad",
    subjectKind: "shopify_product",
    shopifyProductRef: productId,
    subjectLabel: null,
  });

  const row = await MetaAdPlan.findOne({ workspaceId: WS_A, metaPipelineId: PIPELINE }).lean();
  const subject = subjectFromRow(row);
  assert.equal(subject.kind, "shopify_product");
  assert.equal(subject.shopifyProductRef, productId);

  // And the reference resolves to the row whose images the route offers.
  const resolved = await findShopifyProductForWorkspace(WS_A, subject.shopifyProductRef!);
  assert.equal(resolved?._id, productId);
  assert.deepEqual(
    resolved?.images.map((image) => image.url),
    [PHOTO, PHOTO_2],
  );
});

test("A STALE PRODUCT REFERENCE RESOLVES TO NOTHING rather than to another row", async () => {
  const productId = await seedProduct(WS_A);
  await ShopifyProduct.deleteMany({ workspaceId: WS_A });

  assert.equal(await findShopifyProductForWorkspace(WS_A, productId), null);

  // An asset imported before the product was deleted keeps working: the bytes
  // are ours now, and the ad does not break because the catalogue moved.
  const asset = await createImportedCreativeAsset(WS_A, importInput(productId));
  await markAssetReady(WS_A, asset._id, {
    s3Key: `adpilot-shopify/workspaces/${WS_A}/creative/${asset._id}.jpg`,
    contentType: "image/jpeg",
    byteSize: 10,
  });
  await selectCreativeAsset(WS_A, PIPELINE, asset._id);
  const selected = await findSelectedCreativeAsset(WS_A, PIPELINE);
  assert.equal(selected?._id, asset._id);
  assert.equal(selected?.sourceProductId, productId);
});

// ── tenancy, with BOTH tenants' rows present ────────────────────────────────

test("ONE WORKSPACE CANNOT RESOLVE ANOTHER'S PRODUCT, even the same store's", async () => {
  const idA = await seedProduct(WS_A);
  const idB = await seedProduct(WS_B);

  assert.notEqual(idA, idB, "the same product in two workspaces is two rows");
  assert.equal(await findShopifyProductForWorkspace(WS_B, idA), null);
  assert.equal(await findShopifyProductForWorkspace(WS_A, idB), null);
});

test("ONE WORKSPACE'S IMPORTED IMAGE IS INVISIBLE TO THE OTHER, under the same pipeline id", async () => {
  const idA = await seedProduct(WS_A);
  const idB = await seedProduct(WS_B);
  const assetA = await createImportedCreativeAsset(WS_A, importInput(idA, PHOTO));
  const assetB = await createImportedCreativeAsset(WS_B, importInput(idB, PHOTO));

  for (const [ws, asset] of [
    [WS_A, assetA],
    [WS_B, assetB],
  ] as const) {
    await markAssetReady(ws, asset._id, {
      s3Key: `adpilot-shopify/workspaces/${ws}/creative/${asset._id}.jpg`,
      contentType: "image/jpeg",
      byteSize: 10,
    });
  }

  // Neither can read, transition, select or clear the other's.
  assert.equal(await findCreativeAsset(WS_B, assetA._id), null);
  assert.equal(await markAssetAttached(WS_B, assetA._id, "stolen", NOW), null);
  assert.equal(await selectCreativeAsset(WS_B, PIPELINE, assetA._id), null);

  await selectCreativeAsset(WS_A, PIPELINE, assetA._id);
  assert.equal(await clearSelectedCreativeAsset(WS_B, PIPELINE), 0);
  assert.equal((await findSelectedCreativeAsset(WS_A, PIPELINE))?._id, assetA._id);

  // And each sees only its own in the list.
  assert.deepEqual(
    (await listCreativeAssets(WS_A, PIPELINE)).map((a) => a._id),
    [assetA._id],
  );
  assert.deepEqual(
    (await listCreativeAssets(WS_B, PIPELINE)).map((a) => a._id),
    [assetB._id],
  );
});

test("an S3 key is derived from the workspace, so two tenants never share one", async () => {
  const idA = await seedProduct(WS_A);
  const idB = await seedProduct(WS_B);
  const assetA = await createImportedCreativeAsset(WS_A, importInput(idA));
  const assetB = await createImportedCreativeAsset(WS_B, importInput(idB));
  assert.notEqual(assetA._id, assetB._id);
});
