import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { Campaign, CampaignAdGroup, CampaignAd } from "../models";
import { connectMongo } from "../mongo";
import {
  recordLaunch,
  recordRelaunch,
  findCampaignForPipeline,
  listAdGroups,
  type RecordLaunchInput,
} from "./campaigns";

// ─────────────────────────────────────────────────────────────────────────────
// A RELAUNCH MOVES A ROW. THE ROW HAS TO REALLY MOVE.
//
// Three of the properties below cannot be proved by a pure test, which is why
// this one runs against a real `mongod` like `campaign-structure.test.ts`:
//
//  · `campaigns {workspaceId, pipelineId}` is UNIQUE, and the whole reason a
//    relaunch updates instead of inserting is that the database refuses the
//    second row. A mock has no index and would accept either design.
//  · the write is CONDITIONAL on the id being replaced. Whether a second,
//    late relaunch writes nothing is a fact about the filter the driver sends,
//    not about the code that builds it.
//  · `$push` on a path the schema declares with a default is exactly the kind
//    of thing a stale compiled model drops silently (see CLAUDE.md's
//    verify-and-repair rule), so the only convincing check is reading it back.
//
// Tenant isolation is asserted with BOTH workspaces' rows physically present
// under the same pipeline id — with nothing to be isolated from, an isolation
// test proves nothing.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const PIPE = "pipeline-one";

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Campaign.syncIndexes();
  await CampaignAdGroup.syncIndexes();
  await CampaignAd.syncIndexes();
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([
    Campaign.deleteMany({}),
    CampaignAdGroup.deleteMany({}),
    CampaignAd.deleteMany({}),
  ]);
});

function launchInput(overrides: Partial<RecordLaunchInput> = {}): RecordLaunchInput {
  return {
    pipelineId: PIPE,
    campaignType: "rsa",
    googleCampaignId: "111",
    googleBudgetId: "911",
    campaignName: "Shopify [pipeline pipeline-one]",
    budgetDailyMicros: 25_000_000,
    biddingStrategy: "target_spend",
    locationCode: 2124,
    adGroups: [
      {
        googleAdGroupId: "211",
        name: "Shopify Development",
        finalUrl: "https://example.com",
        keywordCount: 9,
        ad: { googleAdId: "311", headlineCount: 15, descriptionCount: 4 },
      },
    ],
    ...overrides,
  };
}

/** A launched campaign to relaunch. */
async function launched(workspaceId: string, googleCampaignId = "111") {
  const { campaign } = await recordLaunch(
    workspaceId,
    launchInput({ googleCampaignId, googleBudgetId: `9${googleCampaignId}` }),
  );
  return campaign;
}

// ── the row moves, and the old id survives ──────────────────────────────────

test("a relaunch replaces the Google id and KEEPS the one it replaced", async () => {
  const before = await launched(WS_A);

  const result = await recordRelaunch(WS_A, before._id, {
    ...launchInput({
      googleCampaignId: "222",
      googleBudgetId: "922",
      campaignName: "Shopify [pipeline pipeline-one] (relaunch 1)",
      adGroups: [
        {
          googleAdGroupId: "221",
          name: "Shopify Development",
          finalUrl: "https://example.com",
          keywordCount: 11,
          ad: { googleAdId: "321", headlineCount: 15, descriptionCount: 4 },
        },
      ],
    }),
    expectedGoogleCampaignId: "111",
  });

  assert.equal(result.ok, true);

  // Read back from the database, not from the returned object: the history is
  // the field most likely to be dropped by a stale model, and only a re-read
  // would notice.
  const stored = await findCampaignForPipeline(WS_A, PIPE);
  assert.equal(stored?.googleCampaignId, "222");
  assert.deepEqual(stored?.previousGoogleCampaignIds, ["111"]);
  assert.equal(stored?.campaignName, "Shopify [pipeline pipeline-one] (relaunch 1)");
  assert.equal(stored?.googleBudgetId, "922");
  assert.ok(stored?.relaunchedAt);
});

test("THE ROW IS THE SAME ROW — a relaunch never adds a second campaign", async () => {
  // The unique index makes a second row impossible; this asserts the design
  // that respects it rather than the index that would refuse it.
  const before = await launched(WS_A);
  await recordRelaunch(WS_A, before._id, {
    ...launchInput({ googleCampaignId: "222" }),
    expectedGoogleCampaignId: "111",
  });

  const rows = await Campaign.find({ workspaceId: WS_A, pipelineId: PIPE }).lean();
  assert.equal(rows.length, 1);
  assert.equal(String(rows[0]._id), before._id);
});

test("two relaunches accumulate BOTH old ids, oldest first", async () => {
  const before = await launched(WS_A);
  await recordRelaunch(WS_A, before._id, {
    ...launchInput({ googleCampaignId: "222" }),
    expectedGoogleCampaignId: "111",
  });
  await recordRelaunch(WS_A, before._id, {
    ...launchInput({ googleCampaignId: "333" }),
    expectedGoogleCampaignId: "222",
  });

  const stored = await findCampaignForPipeline(WS_A, PIPE);
  assert.equal(stored?.googleCampaignId, "333");
  assert.deepEqual(stored?.previousGoogleCampaignIds, ["111", "222"]);
});

// ── the conditional write ───────────────────────────────────────────────────

test("A SECOND RELAUNCH OF AN ID ALREADY REPLACED WRITES NOTHING", async () => {
  // The duplicate-submit case that gets past every earlier guard: two jobs, both
  // created a campaign, both come back to record it. Without the condition the
  // second would overwrite the first and one live campaign would vanish from
  // our records entirely — invisible, unpausable, still spending.
  const before = await launched(WS_A);
  await recordRelaunch(WS_A, before._id, {
    ...launchInput({ googleCampaignId: "222" }),
    expectedGoogleCampaignId: "111",
  });

  const second = await recordRelaunch(WS_A, before._id, {
    ...launchInput({ googleCampaignId: "444" }),
    expectedGoogleCampaignId: "111",
  });

  assert.equal(second.ok, false);
  assert.equal(second.ok === false && second.reason, "superseded");

  const stored = await findCampaignForPipeline(WS_A, PIPE);
  assert.equal(stored?.googleCampaignId, "222");
  assert.deepEqual(stored?.previousGoogleCampaignIds, ["111"]);
});

// ── the structure is replaced, not appended to ──────────────────────────────

test("the old ad groups and ads are replaced, so nothing addresses a dead campaign", async () => {
  const before = await launched(WS_A);

  await recordRelaunch(WS_A, before._id, {
    ...launchInput({
      googleCampaignId: "222",
      adGroups: [
        {
          googleAdGroupId: "221",
          name: "Shopify Development",
          finalUrl: "https://example.com",
          keywordCount: 11,
          ad: { googleAdId: "321", headlineCount: 15, descriptionCount: 4 },
        },
        {
          googleAdGroupId: "222b",
          name: "Shopify Migration",
          finalUrl: null,
          keywordCount: 4,
          ad: null,
        },
      ],
    }),
    expectedGoogleCampaignId: "111",
  });

  const groups = await listAdGroups(WS_A, before._id);
  assert.equal(groups.length, 2);
  assert.deepEqual(
    groups.map((group) => group.googleAdGroupId).sort(),
    ["221", "222b"],
  );
  // The group belonging to the deleted campaign is GONE, not kept alongside.
  assert.equal(
    groups.filter((group) => group.googleAdGroupId === "211").length,
    0,
  );

  const ads = await CampaignAd.find({ workspaceId: WS_A, campaignId: before._id }).lean();
  assert.equal(ads.length, 1);
  assert.equal(ads[0].googleAdId, "321");
});

// ── tenancy, with both tenants' rows present ────────────────────────────────

test("one workspace cannot relaunch another's campaign", async () => {
  const mine = await launched(WS_A, "111");
  const theirs = await launched(WS_B, "555");

  const attempt = await recordRelaunch(WS_B, mine._id, {
    ...launchInput({ googleCampaignId: "999" }),
    expectedGoogleCampaignId: "111",
  });

  assert.equal(attempt.ok, false);

  const untouched = await findCampaignForPipeline(WS_A, PIPE);
  assert.equal(untouched?.googleCampaignId, "111");
  assert.deepEqual(untouched?.previousGoogleCampaignIds, []);

  const other = await findCampaignForPipeline(WS_B, PIPE);
  assert.equal(other?.googleCampaignId, "555");
  assert.equal(other?._id, theirs._id);
});

test("a relaunch in one workspace leaves the other's ad groups alone", async () => {
  const mine = await launched(WS_A, "111");
  const theirs = await launched(WS_B, "555");

  await recordRelaunch(WS_A, mine._id, {
    ...launchInput({ googleCampaignId: "222" }),
    expectedGoogleCampaignId: "111",
  });

  const otherGroups = await listAdGroups(WS_B, theirs._id);
  assert.equal(otherGroups.length, 1);
  assert.equal(otherGroups[0].googleAdGroupId, "211");
});

// ── the absence that is not an error ────────────────────────────────────────

test("a never-launched build has no row to move, and says so rather than creating one", async () => {
  const attempt = await recordRelaunch(WS_A, "no-such-campaign", {
    ...launchInput({ googleCampaignId: "222" }),
    expectedGoogleCampaignId: "111",
  });

  assert.equal(attempt.ok, false);
  assert.equal(await Campaign.countDocuments({}), 0);
});

test("a first launch records an EMPTY history rather than leaving the field absent", async () => {
  // So the overview and the relaunch review can read it without defaulting, and
  // so "this build has never been relaunched" is a stored fact.
  const campaign = await launched(WS_A);
  const stored = await Campaign.findById(campaign._id).lean();
  assert.deepEqual(stored?.previousGoogleCampaignIds, []);
  assert.equal(stored?.relaunchedAt, null);
});
