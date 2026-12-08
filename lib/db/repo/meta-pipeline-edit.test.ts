import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import {
  MetaPipeline,
  MetaCampaign,
  MetaAdSet,
  MetaAd,
  CreativeAsset,
  MetaCreativeVariant,
} from "../models";
import { connectMongo } from "../mongo";
import {
  createMetaPipeline,
  findMetaPipeline,
  updateMetaPipeline,
  listMetaPipelines,
} from "./meta-pipelines";
import {
  recordMetaCampaign,
  recordMetaAdSet,
  recordMetaAd,
  findMetaCampaignForPipeline,
} from "./meta-campaigns";
import {
  createCreativeAsset,
  markAssetReady,
  recordCreativeVariants,
  listCreativeAssets,
  listCreativeVariants,
  listCreativeAssetStorageKeys,
} from "./creative";
import { deleteMetaPipelineCascade, isMetaBuildLive, isMetaFullyLaunched, metaBuildLock } from "../cascade";
import { buildMetaLaunchPlan } from "../../meta-ads/campaign-plan";
import { metaObjectiveAvailability, metaObjectiveSelectable } from "../../meta-ads/objectives";

// ─────────────────────────────────────────────────────────────────────────────
// EDITING AND DELETING A META CAMPAIGN DRAFT.
//
// Three properties, and none of them can be shown by a pure test:
//
//   · AN EDIT IS WHAT THE LAUNCH SENDS. The point of offering the edit at all
//     is that `buildMetaLaunchPlan` reads the pipeline as it stands, so the
//     assertion has to go from a real write through the real plan builder. The
//     market is the case this was built for — the create wizard lets it be
//     chosen later and, until now, nothing anywhere could set one, so a Meta
//     draft created without a market could neither launch nor be removed.
//
//   · THE DELETE TAKES THE WHOLE BUILD. A `deleteOne` on the pipeline leaves
//     every creative variant, every generated-image row and every launch
//     checkpoint behind, owned by an id that no longer resolves — invisible,
//     un-listable and counted by nothing.
//
//   · ONE WORKSPACE CANNOT REACH ANOTHER'S. "The query returns only mine" is a
//     claim about what happens when somebody else's rows are PHYSICALLY
//     PRESENT, so every isolation test below seeds BOTH tenants, several of
//     them under the same pipeline id.
//
// Runs against `mongodb-memory-server`, exactly as `repo/ad-group-copy.test.ts`
// does and for the same reasons.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const WS_A = "ws-alpha";
const WS_B = "ws-beta";

/** United Kingdom, in `GEO_TARGET_OPTIONS`; `countryCodeForGeoTarget` gives GB. */
const UK = 2826;
const US = 2840;

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

const ROUTE = source("app/api/meta-pipelines/[metaPipelineId]/route.ts"); // Phase 8: re-pointed (S3)

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([
    MetaPipeline.syncIndexes(),
    MetaCampaign.syncIndexes(),
    MetaAdSet.syncIndexes(),
    MetaAd.syncIndexes(),
    CreativeAsset.syncIndexes(),
    MetaCreativeVariant.syncIndexes(),
  ]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([
    MetaPipeline.deleteMany({}),
    MetaCampaign.deleteMany({}),
    MetaAdSet.deleteMany({}),
    MetaAd.deleteMany({}),
    CreativeAsset.deleteMany({}),
    MetaCreativeVariant.deleteMany({}),
  ]);
});

/** A draft as the create wizard leaves it: no market, which is the reported case. */
async function seedDraft(workspaceId: string, name = "Autumn sale") {
  return createMetaPipeline(workspaceId, {
    name,
    objective: "website_traffic",
    budgetDailyMicros: 25_000_000,
  });
}

/** The three launch checkpoints, as `launchMetaCampaign` would write them. */
async function seedLaunched(workspaceId: string, metaPipelineId: string, suffix: string) {
  const campaign = await recordMetaCampaign(workspaceId, {
    metaPipelineId,
    metaCampaignId: `2390${suffix}`,
    campaignName: `Autumn sale [meta ${metaPipelineId}]`,
    objective: "OUTCOME_TRAFFIC",
    budgetDailyMinorUnits: 2500,
    currencyCode: "GBP",
    locationCode: UK,
  });
  const adSet = await recordMetaAdSet(workspaceId, {
    campaignId: campaign._id,
    metaAdSetId: `2391${suffix}`,
    name: `Ad set [meta ${metaPipelineId}]`,
    optimizationGoal: "LINK_CLICKS",
    billingEvent: "IMPRESSIONS",
    budgetDailyMinorUnits: 2500,
    targetingSummary: { countryCode: "GB", ageMin: 18, ageMax: 65 },
  });
  await recordMetaAd(workspaceId, {
    campaignId: campaign._id,
    adSetId: adSet._id,
    metaAdId: `2392${suffix}`,
    metaAdCreativeId: `2393${suffix}`,
    name: `Ad [meta ${metaPipelineId}]`,
    pageId: "page-1",
    callToAction: "LEARN_MORE",
    primaryTextChars: 40,
    headlineChars: 12,
  });
  return campaign;
}

/** One ready image and one blocked copy variant, as the creative layer writes them. */
async function seedCreative(workspaceId: string, metaPipelineId: string) {
  const asset = await createCreativeAsset(workspaceId, {
    metaPipelineId,
    placement: "feed",
    aspectRatio: "1:1",
    concept: null,
    style: null,
    briefFingerprint: "fp",
    model: "flux",
    requestedByUserId: null,
  });
  await markAssetReady(workspaceId, asset._id, {
    s3Key: `adpilot-shopify/workspaces/${workspaceId}/creative/${asset._id}.jpg`,
    contentType: "image/jpeg",
    byteSize: 1024,
  });
  await recordCreativeVariants(workspaceId, [
    {
      metaPipelineId,
      batchId: "batch-1",
      status: "blocked",
      primaryText: "Guaranteed results",
      headline: "Best ever",
      description: "Nothing supports this.",
      concept: null,
      style: null,
      briefFingerprint: "fp",
      model: "sonnet",
      issueKind: "guarantee",
    },
  ]);
  return asset;
}

// ── 1. the edit is what the launch sends ────────────────────────────────────

test("A MARKET SET AFTER CREATION IS THE COUNTRY THE LAUNCH TARGETS", async () => {
  // The case this whole route exists for. The create wizard says the market can
  // be chosen later; before this there was nothing that could choose it, so the
  // plan refused with `no_geo_target` forever.
  const draft = await seedDraft(WS_A);

  const before = planFor(draft._id, "Autumn sale", 25_000_000, null);
  assert.ok(
    before.problems.some((problem) => problem.kind === "no_geo_target"),
    "a market-less draft must refuse rather than default one",
  );

  const updated = await updateMetaPipeline(WS_A, draft._id, { locationCode: UK });
  assert.equal(updated?.locationCode, UK);

  const after = planFor(draft._id, "Autumn sale", 25_000_000, updated?.locationCode ?? null);
  assert.equal(after.summary.countryCode, "GB");
  assert.equal(after.summary.locationCode, UK);
  assert.deepEqual(
    after.problems.filter((problem) => problem.kind === "no_geo_target"),
    [],
  );
  // And the ad set really carries it, not just the summary.
  const adSet = after.steps.find((step) => step.kind === "ad_set");
  assert.deepEqual(
    (adSet?.params.targeting as { geo_locations?: { countries: string[] } }).geo_locations,
    { countries: ["GB"] },
  );
});

test("an edited name is the campaign name sent, and the old one appears nowhere", async () => {
  const draft = await seedDraft(WS_A, "Typo-campaing");
  await updateMetaPipeline(WS_A, draft._id, { name: "Autumn sale", locationCode: UK });
  const row = await findMetaPipeline(WS_A, draft._id);

  const plan = planFor(draft._id, row!.name, row!.budgetDailyMicros, row!.locationCode ?? null);
  assert.equal(plan.summary.campaignName, "Autumn sale");
  assert.doesNotMatch(JSON.stringify(plan), /Typo-campaing/);
});

test("an edited budget is the minor-unit amount sent", async () => {
  const draft = await seedDraft(WS_A);
  await updateMetaPipeline(WS_A, draft._id, {
    budgetDailyMicros: 37_500_000,
    locationCode: UK,
  });
  const row = await findMetaPipeline(WS_A, draft._id);

  assert.equal(row?.budgetDailyMicros, 37_500_000);
  // GBP has two decimal places, so 37.5 major units is 3750 minor (D48).
  const plan = planFor(draft._id, row!.name, row!.budgetDailyMicros, row!.locationCode ?? null);
  assert.equal(plan.summary.budgetDailyMinorUnits, 3750);
});

test("clearing the landing page stores an absence, never the string null", async () => {
  const draft = await createMetaPipeline(WS_A, {
    name: "Autumn sale",
    objective: "website_traffic",
    budgetDailyMicros: 25_000_000,
    landingPageUrl: "https://example.com/sale",
  });
  await updateMetaPipeline(WS_A, draft._id, { landingPageUrl: null });

  const raw = await MetaPipeline.collection.findOne({ _id: draft._id as never });
  assert.equal("landingPageUrl" in (raw ?? {}), false, "the field must be $unset, not set to null");
});

test("an edit does not move the forward-only stage", async () => {
  const draft = await seedDraft(WS_A);
  const advanced = await MetaPipeline.findOneAndUpdate(
    { _id: draft._id, workspaceId: WS_A },
    { $set: { stage: "creative_ready" } },
    { new: true },
  ).lean<{ stage: string }>();
  assert.equal(advanced?.stage, "creative_ready");

  const updated = await updateMetaPipeline(WS_A, draft._id, { name: "Renamed" });
  assert.equal(updated?.stage, "creative_ready");
});

// ── 2. the objective gate is the platform's, not the row's ──────────────────

test("THE EDIT CANNOT SET AN OBJECTIVE META REFUSES, and the route re-checks it", () => {
  // D47: this project has no lead form, so Leads cannot even be SELECTED; and it
  // has no pixel, so Sales is selectable but its LAUNCH stays refused. The
  // route applies the selection gate on an EDIT too.
  assert.equal(metaObjectiveSelectable("leads").available, false);
  assert.equal(metaObjectiveSelectable("sales").available, true);
  assert.equal(metaObjectiveSelectable("website_traffic").available, true);
  // The LAUNCH gate is unchanged — Sales still cannot be sent without a Pixel.
  assert.equal(metaObjectiveAvailability("sales").available, false);
  assert.equal(metaObjectiveAvailability("leads").available, false);
  assert.equal(metaObjectiveAvailability("website_traffic").available, true);

  assert.match(ROUTE, /metaObjectiveSelectable\(parsed\.data\.objective\)/);
  // The server's own sentence, returned verbatim rather than replaced.
  assert.match(ROUTE, /error:\s*verdict\.reason/);
});

test("the edit re-validates the landing page and the market with the create route's functions", () => {
  // An edit is a persist, and §3.7 says every persist re-validates.
  assert.match(ROUTE, /await assertPublicHttpUrl\(parsed\.data\.landingPageUrl\)/);
  assert.match(ROUTE, /requireGeoTarget\(parsed\.data\.locationCode, "Meta"\)/);
  assert.match(ROUTE, /countryCodeForGeoTarget\(parsed\.data\.locationCode\) === null/);
});

// ── 3. a launched build refuses both verbs ──────────────────────────────────

test("A LAUNCHED BUILD IS LIVE, so both verbs refuse it", async () => {
  const draft = await seedDraft(WS_A);
  assert.equal(await isMetaBuildLive(WS_A, draft._id, "draft"), false);

  await seedLaunched(WS_A, draft._id, "01");
  assert.equal(await isMetaBuildLive(WS_A, draft._id, "launched"), true);
});

test("A PARTIAL LAUNCH (campaign only) is NOT launched and stays fixable", async () => {
  // The 2026-09-24 shape: the campaign was created, the ad set failed.
  const draft = await seedDraft(WS_A);
  await recordMetaCampaign(WS_A, {
    metaPipelineId: draft._id,
    metaCampaignId: "120258028263540779",
    campaignName: `Autumn sale [meta ${draft._id}]`,
    objective: "OUTCOME_TRAFFIC",
    budgetDailyMinorUnits: 2500,
    currencyCode: "INR",
    locationCode: UK,
  });
  assert.equal(await isMetaFullyLaunched(WS_A, draft._id), false);
  assert.equal(await metaBuildLock(WS_A, draft._id, "launch_failed"), "partial");
  // While a retry is in flight nothing may change under it.
  assert.equal(await metaBuildLock(WS_A, draft._id, "launch_pending"), "locked");
  // Another workspace never inherits the lock.
  assert.equal(await metaBuildLock(WS_B, draft._id, "draft"), "none");
});

test("A FULL LAUNCH (campaign + ad set + ad) is launched and locked", async () => {
  const draft = await seedDraft(WS_A);
  assert.equal(await metaBuildLock(WS_A, draft._id, "draft"), "none");
  await seedLaunched(WS_A, draft._id, "07");
  assert.equal(await isMetaFullyLaunched(WS_A, draft._id), true);
  assert.equal(await metaBuildLock(WS_A, draft._id, "launched"), "locked");
});

test("a launch in flight with no checkpoint yet is treated as live", async () => {
  // No campaign row, but the stage claims one: a launch that is running or
  // whose checkpoint never landed. The expensive direction to be wrong in is
  // the other one — deleting the record of a campaign that does exist.
  const draft = await seedDraft(WS_A);
  assert.equal(await isMetaBuildLive(WS_A, draft._id, "launch_pending"), true);
  assert.equal(await isMetaBuildLive(WS_A, draft._id, "launched"), true);
  // A FAILED launch is not live: nothing was confirmed, and it must stay
  // editable so the setting that failed it can be fixed.
  assert.equal(await isMetaBuildLive(WS_A, draft._id, "launch_failed"), false);
});

test("the route gates BOTH verbs on it, and says what to do instead", () => {
  const patch = ROUTE.slice(ROUTE.indexOf("export async function PATCH"));
  const del = ROUTE.slice(ROUTE.indexOf("export async function DELETE"));
  for (const [name, body] of [
    ["PATCH", patch.slice(0, patch.indexOf("export async function DELETE"))],
    ["DELETE", del],
  ] as const) {
    // PATCH reads the three-way lock (a partial launch keeps budget/market/landing
    // page editable); DELETE keeps the stricter "anything on Meta" test.
    assert.match(body, name === "PATCH" ? /metaBuildLock\(/ : /isMetaBuildLive\(/, `${name} must check`);
    assert.match(body, /status: 409/, `${name} must refuse with 409`);
    assert.match(body, /Meta Ads Manager/, `${name} must name where to do it instead`);
  }
});

test("there is NO `removed` unlock, because nothing in this project confirms one", () => {
  // The Google route reopens both verbs on `localStatus === "removed"`, written
  // only by a completed reconcile read. There is no Meta reconcile route, so
  // unlocking on that status would be unlocking on a value nothing writes.
  assert.doesNotMatch(ROUTE, /"removed"/);
  assert.doesNotMatch(ROUTE, /localStatus/);
});

// ── 4. the delete takes the whole build ─────────────────────────────────────

test("DELETING A DRAFT REMOVES ITS CREATIVE AND REPORTS EVERY COUNT", async () => {
  const draft = await seedDraft(WS_A);
  await seedCreative(WS_A, draft._id);

  const result = await deleteMetaPipelineCascade(WS_A, draft._id);

  assert.equal(result.removed.meta_pipelines, 1);
  assert.equal(result.removed.creative_assets, 1);
  assert.equal(result.removed.meta_creative_variants, 1);
  // Never launched, so there is nothing to report for the three checkpoints.
  assert.equal(result.removed.meta_campaigns, 0);
  assert.equal(result.removed.meta_ad_sets, 0);
  assert.equal(result.removed.meta_ads, 0);

  assert.equal(await findMetaPipeline(WS_A, draft._id), null);
  assert.deepEqual(await listCreativeAssets(WS_A, draft._id), []);
  assert.deepEqual(await listCreativeVariants(WS_A, draft._id), []);
});

test("the launch checkpoints go too, so no ad set or ad is left addressing a dead campaign", async () => {
  const draft = await seedDraft(WS_A);
  await seedLaunched(WS_A, draft._id, "01");

  const result = await deleteMetaPipelineCascade(WS_A, draft._id);

  assert.equal(result.removed.meta_campaigns, 1);
  assert.equal(result.removed.meta_ad_sets, 1);
  assert.equal(result.removed.meta_ads, 1);
  assert.equal(await findMetaCampaignForPipeline(WS_A, draft._id), null);
  assert.equal(await MetaAdSet.countDocuments({ workspaceId: WS_A }), 0);
  assert.equal(await MetaAd.countDocuments({ workspaceId: WS_A }), 0);
});

test("the S3 keys are resolved BEFORE the rows that address them are deleted", async () => {
  // After the rows are gone there is nothing left to look the objects up by, so
  // reading them afterwards would silently leak every generated image until the
  // Workspace itself was deleted.
  const draft = await seedDraft(WS_A);
  const asset = await seedCreative(WS_A, draft._id);

  const keys = await listCreativeAssetStorageKeys(WS_A, draft._id);
  assert.deepEqual(keys, [
    `adpilot-shopify/workspaces/${WS_A}/creative/${asset._id}.jpg`,
  ]);

  const cascade = source("lib/db/cascade.ts");
  const body = cascade.slice(cascade.indexOf("export async function deleteMetaPipelineCascade"));
  assert.ok(
    body.indexOf("listCreativeAssetStorageKeys") <
      body.indexOf("deleteCreativeDataForPipeline"),
    "the keys must be read before the rows are deleted",
  );
  // And by KEY, never by prefix: `deleteWorkspaceObjects` takes a workspace id
  // and would take every OTHER build's creative with it.
  assert.doesNotMatch(body, /deleteWorkspaceObjects/);
  assert.match(body, /deleteWorkspaceObject\(key\)/);
});

test("deleting one build leaves another build in the same workspace whole", async () => {
  const keep = await seedDraft(WS_A, "Keep me");
  const drop = await seedDraft(WS_A, "Drop me");
  await seedCreative(WS_A, keep._id);
  await seedCreative(WS_A, drop._id);

  await deleteMetaPipelineCascade(WS_A, drop._id);

  assert.equal((await findMetaPipeline(WS_A, keep._id))?.name, "Keep me");
  assert.equal((await listCreativeAssets(WS_A, keep._id)).length, 1);
  assert.equal((await listCreativeVariants(WS_A, keep._id)).length, 1);
});

test("a build that owns nothing, and an id that does not exist, both behave", async () => {
  const draft = await seedDraft(WS_A);
  const bare = await deleteMetaPipelineCascade(WS_A, draft._id);
  assert.equal(bare.removed.meta_pipelines, 1);
  assert.equal(bare.removed.creative_assets, 0);

  const missing = await deleteMetaPipelineCascade(WS_A, "no-such-build");
  assert.equal(missing.removed.meta_pipelines, 0);
  assert.deepEqual(missing.retained, {});
});

// ── 5. tenancy, with both workspaces' rows physically present ───────────────

test("ONE WORKSPACE CANNOT EDIT ANOTHER'S DRAFT", async () => {
  const a = await seedDraft(WS_A, "A's campaign");
  const b = await seedDraft(WS_B, "B's campaign");

  const attempt = await updateMetaPipeline(WS_B, a._id, { name: "stolen", locationCode: US });
  assert.equal(attempt, null, "a cross-tenant update must match nothing");

  const untouched = await findMetaPipeline(WS_A, a._id);
  assert.equal(untouched?.name, "A's campaign");
  assert.equal(untouched?.locationCode, undefined);
  assert.equal((await findMetaPipeline(WS_B, b._id))?.name, "B's campaign");
});

test("a read for the wrong workspace is INDISTINGUISHABLE from a missing id", async () => {
  // So the route's 404 cannot be used to probe which ids exist elsewhere.
  const a = await seedDraft(WS_A);
  assert.equal(await findMetaPipeline(WS_B, a._id), null);
  assert.equal(await findMetaPipeline(WS_B, "no-such-build"), null);
});

test("ONE WORKSPACE'S DELETE CANNOT REACH ANOTHER'S BUILD OR ITS CREATIVE", async () => {
  const a = await seedDraft(WS_A);
  const b = await seedDraft(WS_B);
  await seedCreative(WS_A, a._id);
  await seedCreative(WS_B, b._id);
  await seedLaunched(WS_A, a._id, "01");
  await seedLaunched(WS_B, b._id, "02");

  const result = await deleteMetaPipelineCascade(WS_B, a._id);

  assert.equal(result.removed.meta_pipelines, 0);
  assert.equal(result.removed.creative_assets, 0);
  assert.equal(result.removed.meta_campaigns, 0);

  // A's build and everything it owns is untouched.
  assert.ok(await findMetaPipeline(WS_A, a._id));
  assert.equal((await listCreativeAssets(WS_A, a._id)).length, 1);
  assert.equal((await listCreativeVariants(WS_A, a._id)).length, 1);
  assert.ok(await findMetaCampaignForPipeline(WS_A, a._id));
  // And B's own is still there — the delete removed nothing at all.
  assert.ok(await findMetaPipeline(WS_B, b._id));
  assert.equal((await listMetaPipelines(WS_B)).length, 1);
});

test("deleting B's own build removes B's rows and only B's", async () => {
  const a = await seedDraft(WS_A);
  const b = await seedDraft(WS_B);
  await seedCreative(WS_A, a._id);
  await seedCreative(WS_B, b._id);

  await deleteMetaPipelineCascade(WS_B, b._id);

  assert.equal(await findMetaPipeline(WS_B, b._id), null);
  assert.equal((await listCreativeAssets(WS_B, b._id)).length, 0);
  assert.ok(await findMetaPipeline(WS_A, a._id));
  assert.equal((await listCreativeAssets(WS_A, a._id)).length, 1);
});

test("`isMetaBuildLive` reads only the asking workspace's launch record", async () => {
  const a = await seedDraft(WS_A);
  await seedLaunched(WS_A, a._id, "01");
  // Same pipeline id, asked for by the other tenant: B must not inherit A's
  // launched state and be refused an edit it is entitled to.
  assert.equal(await isMetaBuildLive(WS_B, a._id, "draft"), false);
});

// ── 6. the route's own shape ────────────────────────────────────────────────

test("every verb authorizes before it reads anything, and the ORDER is structural", () => {
  // Session, then access, then the row — resolved once in `authorize` rather
  // than by three handlers agreeing to do it in the right order.
  const helper = ROUTE.slice(ROUTE.indexOf("async function authorize"));
  const body = helper.slice(0, helper.indexOf("export async function GET"));
  // Phase 8: `currentUserId()` + `assertWorkspaceAccess(userId, workspaceId)` are one call,
  // `requireWorkspace(request)` (S3), which resolves the session and then access; its refusal
  // must return before the row is read.
  assert.ok(body.indexOf("await requireWorkspace(request)") > 0, "the session and access must be resolved");
  assert.ok(
    body.indexOf("await requireWorkspace(request)") <
      body.indexOf("if (auth instanceof Response) return"),
    "the session must be resolved before access is checked",
  );
  assert.ok(
    body.indexOf("if (auth instanceof Response) return") <
      body.indexOf("findMetaPipeline(workspaceId, metaPipelineId)"),
    "access must be checked before any workspace data is read",
  );

  for (const verb of ["GET", "PATCH", "DELETE"]) {
    const handler = ROUTE.slice(ROUTE.indexOf(`export async function ${verb}`));
    const head = handler.slice(0, handler.indexOf("\n}\n") + 1);
    assert.match(head, /const authorized = await authorize\(/, `${verb} must authorize`);
    assert.ok(
      head.indexOf("await authorize(") < (head.indexOf("isMetaBuildLive(") + 1 || Infinity),
      `${verb} must authorize before anything else`,
    );
  }
});

test("the pipeline is addressed by `{ _id, workspaceId }`, never by id alone", () => {
  assert.match(ROUTE, /findMetaPipeline\(workspaceId, metaPipelineId\)/);
  assert.match(ROUTE, /updateMetaPipeline\(id, metaPipelineId, parsed\.data\)/);
  assert.match(ROUTE, /deleteMetaPipelineCascade\(id, metaPipelineId\)/);
});

test("the route makes NO Graph call — a settings edit never spends", () => {
  assert.doesNotMatch(ROUTE, /meta-ads\/(api|credentials|oauth)/);
  assert.doesNotMatch(ROUTE, /fetch\(/);
});

test("the delete is audited, refusal included, and reports what it removed", () => {
  const del = ROUTE.slice(ROUTE.indexOf("export async function DELETE"));
  assert.match(del, /action: "pipeline\.deleted"[\s\S]*outcome: "refused"/);
  assert.match(del, /action: "pipeline\.deleted"[\s\S]*outcome: "success"/);
  assert.match(del, /removed: result\.removed/);
  assert.match(del, /retained: result\.retained/);
});

test("the budget arrives in MICROS, so a major-unit figure cannot reach the row", () => {
  // The dialog converts once on the way in. A schema accepting major units here
  // would make 25 mean twenty-five millionths of a unit.
  assert.match(ROUTE, /budgetDailyMicros: z\.number\(\)\.int\(\)\.positive\(\)/);
});

// ── the UI renders the verdict, it does not re-decide it ────────────────────

test("THE EDIT DIALOG NEVER RE-DERIVES WHICH OBJECTIVES A PLATFORM ALLOWS", () => {
  const actions = source("components/campaigns/BuildRowActions.tsx");
  assert.doesNotMatch(actions, /metaObjectiveAvailability|requiresPromotedObject/);
  // It renders what it was handed, and a disabled option always carries its
  // reason visibly rather than in a tooltip.
  assert.match(actions, /option\.availability\.available/);
  assert.match(actions, /chosen\.availability\.reason/);
});

test("a Meta row's dialog posts to the META route, and a Google row's to the Google one", () => {
  const actions = source("components/campaigns/BuildRowActions.tsx");
  assert.match(actions, /meta-pipelines\/\$\{build\.id\}/);
  assert.match(actions, /pipelines\/\$\{build\.id\}/);
  assert.match(actions, /platform === "meta"/);
});

test("the build list offers the actions on BOTH platforms, and never on a live build", () => {
  const list = source("components/campaigns/BuildList.tsx");
  assert.doesNotMatch(list, /row\.platform === "google" && row\.stage/);
  assert.match(list, /row\.stage !== "launched" && row\.stage !== "launch_pending"/);
  assert.match(list, /platform=\{row\.platform\}/);
});

test("the Meta build page offers Edit and points the market warning at it", () => {
  const page = source(
    "app/app/meta-pipelines/[metaPipelineId]/page.tsx", // Phase 8: re-pointed (S3)
  );
  assert.match(page, /BuildRowActions/);
  assert.match(page, /platform="meta"/);
  // Delete is deliberately NOT offered here — see the prop's own note.
  assert.match(page, /allowDelete=\{false\}/);
  // Not rendered at all once it has launched.
  assert.match(page, /launched \? undefined :/);
});

test("STEP 6e MOVED THE MARKET WARNING TO THE AD SET, which now owns it", () => {
  // Phase 1 put a "this campaign has no target market" warning here and pointed
  // it at Edit, because the campaign's single `locationCode` was the only market
  // there was. The ad set now holds the markets — a campaign whose ad set targets
  // three countries is not market-less, whatever the campaign row says — so the
  // page reports the AD SET's verdict and links to the screen that can fix it.
  const page = source(
    "app/app/meta-pipelines/[metaPipelineId]/page.tsx", // Phase 8: re-pointed (S3)
  );
  assert.doesNotMatch(page, /This campaign has no target market/);
  assert.match(page, /adSetVerdict\.problems/);
  assert.match(page, /Open the ad set/);
  // And the verdict comes from the same function the launch refuses on.
  assert.match(page, /validateAdSetPlan\(adSetPlan\)/);
});

// ── helper ──────────────────────────────────────────────────────────────────

function planFor(
  metaPipelineId: string,
  pipelineName: string,
  budgetDailyMicros: number,
  locationCode: number | null,
) {
  return buildMetaLaunchPlan({
    adAccountId: "act_1234",
    pageId: "page-1",
    currencyCode: "GBP",
    metaPipelineId,
    pipelineName,
    objective: "website_traffic",
    budgetDailyMicros,
    locationCode,
    creative: {
      primaryText: "Hand-thrown stoneware, fired in Devon.",
      headline: "Stoneware mugs",
      description: "Free UK delivery over £40.",
      callToAction: "SHOP_NOW",
      linkUrl: "https://example.com/sale",
    },
  });
}
