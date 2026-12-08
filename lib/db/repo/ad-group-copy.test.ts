import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { AdCopy, AdGroupCopy, PipelineAdGroup } from "../models";
import { connectMongo } from "../mongo";
import { replaceAdGroupPlan, updateAdGroupPlan } from "./campaign-structure";
import { upsertAdCopy } from "./campaign-build";
import {
  listAdGroupCopy,
  findAdGroupCopy,
  upsertAdGroupCopy,
  saveAdGroupCopyPolicy,
  deleteAdGroupCopy,
  deleteAdGroupCopyForPipeline,
  deleteAdGroupCopyForWorkspace,
} from "./ad-group-copy";
import { loadAdGroupCopyContext } from "../../copy/load-context";
import { isSendable } from "../../copy/rsa";
import { adCopyFingerprint, reviewFreshness } from "../../copy/copy-fingerprint";

// ─────────────────────────────────────────────────────────────────────────────
// ONE AD GROUP'S COPY, AND WHOSE IT IS.
//
// The whole point of this collection is that three ad groups in one campaign
// hold three DIFFERENT ads. So the properties worth proving are all about
// separation: a write addressed to one group must not land on another, a read
// must not return another tenant's row, and the unique key must be enforced by
// the DATABASE rather than by the repository remembering to filter.
//
// None of that can be shown by a pure test — "the query returns only mine" is a
// claim about what happens when somebody else's rows are physically present, so
// every isolation test below seeds BOTH tenants under the SAME pipeline id.
//
// Runs against `mongodb-memory-server`, exactly as
// `repo/campaign-structure.test.ts` does and for the same reasons.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const PIPE_1 = "pipeline-one";
const PIPE_2 = "pipeline-two";

const H = ["One", "Two", "Three"];
const D = ["First description here.", "Second description here."];

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await AdGroupCopy.syncIndexes();
  await PipelineAdGroup.syncIndexes();
  await AdCopy.syncIndexes();
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([
    AdGroupCopy.deleteMany({}),
    PipelineAdGroup.deleteMany({}),
    AdCopy.deleteMany({}),
  ]);
});

/** Two real ad groups on one campaign, as the plan would create them. */
async function seedGroups(workspaceId: string, pipelineId: string) {
  const groups = await replaceAdGroupPlan(workspaceId, pipelineId, [
    { name: "Shoes" },
    { name: "Boots" },
  ]);
  return groups.map((group) => String(group._id));
}

// ── the index is real, not merely declared ──────────────────────────────────

test("the unique key is BUILT, and it is the tenant, the campaign and the group", async () => {
  const indexes = await AdGroupCopy.collection.indexes();
  const unique = indexes.find(
    (index) =>
      JSON.stringify(index.key) ===
      JSON.stringify({ workspaceId: 1, pipelineId: 1, adGroupId: 1 }),
  );
  assert.ok(unique, "the compound index was not built");
  assert.equal(unique?.unique, true);
  // Every compound index leads with the tenant, so no index makes an untenanted
  // cross-workspace read cheap.
  for (const index of indexes) {
    const keys = Object.keys(index.key);
    if (keys.length > 1 && keys[0] !== "_id") {
      assert.equal(keys[0], "workspaceId", `${JSON.stringify(index.key)} does not lead with the tenant`);
    }
  }
});

test("a second row for the same ad group is refused by the DATABASE", async () => {
  const [shoes] = await seedGroups(WS_A, PIPE_1);
  await upsertAdGroupCopy(WS_A, PIPE_1, shoes, { headlines: H, descriptions: D });

  await assert.rejects(
    () => AdGroupCopy.create({ workspaceId: WS_A, pipelineId: PIPE_1, adGroupId: shoes }),
    (err: { code?: number }) => err.code === 11000,
  );
});

// ── write and read back ─────────────────────────────────────────────────────

test("a group's copy is written and read back intact, and reports as sendable", async () => {
  const [shoes] = await seedGroups(WS_A, PIPE_1);
  const saved = await upsertAdGroupCopy(WS_A, PIPE_1, shoes, {
    headlines: H,
    descriptions: D,
    editedHeadlineIndexes: [1],
  });

  assert.equal(saved?.adGroupId, shoes);
  const read = await findAdGroupCopy(WS_A, PIPE_1, shoes);
  assert.deepEqual(read?.headlines, H);
  assert.deepEqual(read?.descriptions, D);
  assert.deepEqual(read?.editedHeadlineIndexes, [1]);
  assert.equal(isSendable({ headlines: read?.headlines ?? [], descriptions: read?.descriptions ?? [] }), true);
  // Ours, not a Mongo ObjectId.
  assert.match(String(read?._id), /^[0-9a-f-]{36}$/);
  // Nothing has reviewed it, and the row says so rather than implying a pass.
  assert.equal(read?.policyStatus, "unknown");
  assert.equal(read?.reviewFingerprint, undefined);
});

test("saving twice UPDATES the one row rather than adding a second", async () => {
  const [shoes] = await seedGroups(WS_A, PIPE_1);
  const first = await upsertAdGroupCopy(WS_A, PIPE_1, shoes, { headlines: H, descriptions: D });
  const second = await upsertAdGroupCopy(WS_A, PIPE_1, shoes, {
    headlines: ["Changed", "Two", "Three"],
    descriptions: D,
  });

  assert.equal(String(second?._id), String(first?._id));
  assert.equal(second?.headlines[0], "Changed");
  assert.equal(await AdGroupCopy.countDocuments({ workspaceId: WS_A, pipelineId: PIPE_1 }), 1);
  // `createdAt` belongs to the row, not to the save that touched it.
  assert.equal(second?.createdAt.getTime(), first?.createdAt.getTime());
});

// ── THE POINT: one group's copy is not another's ────────────────────────────

test("ONE GROUP'S COPY CANNOT OVERWRITE ANOTHER'S, in the same campaign", async () => {
  const [shoes, boots] = await seedGroups(WS_A, PIPE_1);

  await upsertAdGroupCopy(WS_A, PIPE_1, shoes, {
    headlines: ["Shoes One", "Shoes Two", "Shoes Three"],
    descriptions: ["A description about shoes."],
  });
  await upsertAdGroupCopy(WS_A, PIPE_1, boots, {
    headlines: ["Boots One", "Boots Two", "Boots Three"],
    descriptions: ["A description about boots."],
  });

  assert.equal((await findAdGroupCopy(WS_A, PIPE_1, shoes))?.headlines[0], "Shoes One");
  assert.equal((await findAdGroupCopy(WS_A, PIPE_1, boots))?.headlines[0], "Boots One");
  assert.equal(await AdGroupCopy.countDocuments({ workspaceId: WS_A, pipelineId: PIPE_1 }), 2);

  const listed = await listAdGroupCopy(WS_A, PIPE_1);
  assert.equal(listed.length, 2);
  assert.deepEqual(new Set(listed.map((row) => row.adGroupId)), new Set([shoes, boots]));
});

test("a read for a group that has no copy yet is NULL, never another group's", async () => {
  const [shoes, boots] = await seedGroups(WS_A, PIPE_1);
  await upsertAdGroupCopy(WS_A, PIPE_1, shoes, { headlines: H, descriptions: D });

  assert.equal(await findAdGroupCopy(WS_A, PIPE_1, boots), null);
});

test("THE CAMPAIGN-LEVEL `AdCopy` IS NOT A FALLBACK — it is a different row entirely", async () => {
  // Campaign copy exists and this group has none. The group must read as empty,
  // because showing the campaign's text here would show a merchant something a
  // per-group launch would not send.
  const [shoes] = await seedGroups(WS_A, PIPE_1);
  await upsertAdCopy(WS_A, PIPE_1, {
    headlines: ["Campaign One", "Campaign Two", "Campaign Three"],
    descriptions: D,
  });

  assert.equal(await findAdGroupCopy(WS_A, PIPE_1, shoes), null);
  assert.deepEqual(await listAdGroupCopy(WS_A, PIPE_1), []);
  // And writing the group's copy leaves the campaign's alone.
  await upsertAdGroupCopy(WS_A, PIPE_1, shoes, { headlines: H, descriptions: D });
  const campaign = await AdCopy.findOne({ workspaceId: WS_A, pipelineId: PIPE_1 }).lean();
  assert.equal(campaign?.headlines[0], "Campaign One");
});

// ── tenancy, with both tenants' rows physically present ─────────────────────

test("one workspace cannot read, write or delete another's group copy", async () => {
  const [mine] = await seedGroups(WS_A, PIPE_1);
  const [theirs] = await seedGroups(WS_B, PIPE_1);

  await upsertAdGroupCopy(WS_A, PIPE_1, mine, { headlines: H, descriptions: D });
  await upsertAdGroupCopy(WS_B, PIPE_1, theirs, {
    headlines: ["Theirs One", "Theirs Two", "Theirs Three"],
    descriptions: D,
  });

  // B asking for A's group id, under the same pipeline id, gets nothing.
  assert.equal(await findAdGroupCopy(WS_B, PIPE_1, mine), null);
  assert.equal(await findAdGroupCopy(WS_A, PIPE_1, theirs), null);

  // A write from B addressed at A's group creates B's OWN row; it does not
  // touch A's. The tenant is part of the key, so there is nothing to collide.
  await upsertAdGroupCopy(WS_B, PIPE_1, mine, {
    headlines: ["Hijack", "Two", "Three"],
    descriptions: D,
  });
  assert.equal((await findAdGroupCopy(WS_A, PIPE_1, mine))?.headlines[0], "One");

  // And a delete from B cannot reach A's row.
  assert.equal(await deleteAdGroupCopy(WS_B, PIPE_1, mine), 1);
  assert.equal((await findAdGroupCopy(WS_A, PIPE_1, mine))?.headlines[0], "One");
});

test("the same ad group id under a DIFFERENT pipeline is a different row", async () => {
  const [shoes] = await seedGroups(WS_A, PIPE_1);
  await upsertAdGroupCopy(WS_A, PIPE_1, shoes, { headlines: H, descriptions: D });
  await upsertAdGroupCopy(WS_A, PIPE_2, shoes, {
    headlines: ["Other One", "Other Two", "Other Three"],
    descriptions: D,
  });

  assert.equal((await findAdGroupCopy(WS_A, PIPE_1, shoes))?.headlines[0], "One");
  assert.equal((await findAdGroupCopy(WS_A, PIPE_2, shoes))?.headlines[0], "Other One");
  assert.deepEqual((await listAdGroupCopy(WS_A, PIPE_1)).map((r) => r.headlines[0]), ["One"]);
});

test("the two scoped deletes remove one tenant's rows and only that tenant's", async () => {
  const [aShoes, aBoots] = await seedGroups(WS_A, PIPE_1);
  const [bShoes] = await seedGroups(WS_B, PIPE_1);
  await upsertAdGroupCopy(WS_A, PIPE_1, aShoes, { headlines: H, descriptions: D });
  await upsertAdGroupCopy(WS_A, PIPE_1, aBoots, { headlines: H, descriptions: D });
  await upsertAdGroupCopy(WS_B, PIPE_1, bShoes, { headlines: H, descriptions: D });

  assert.equal(await deleteAdGroupCopyForPipeline(WS_A, PIPE_1), 2);
  assert.equal(await AdGroupCopy.countDocuments({ workspaceId: WS_B }), 1);

  await upsertAdGroupCopy(WS_A, PIPE_1, aShoes, { headlines: H, descriptions: D });
  assert.equal(await deleteAdGroupCopyForWorkspace(WS_A), 1);
  assert.equal(await AdGroupCopy.countDocuments({ workspaceId: WS_B }), 1);
});

// ── a group leaving the plan takes its copy with it ─────────────────────────

test("REMOVING AN AD GROUP FROM THE PLAN REMOVES ITS COPY, and only its copy", async () => {
  const [shoes, boots] = await seedGroups(WS_A, PIPE_1);
  await upsertAdGroupCopy(WS_A, PIPE_1, shoes, { headlines: H, descriptions: D });
  await upsertAdGroupCopy(WS_A, PIPE_1, boots, { headlines: H, descriptions: D });

  // The merchant drops "Boots" from the plan.
  await replaceAdGroupPlan(WS_A, PIPE_1, [{ name: "Shoes" }]);

  assert.equal(await findAdGroupCopy(WS_A, PIPE_1, boots), null);
  assert.ok(await findAdGroupCopy(WS_A, PIPE_1, shoes), "the surviving group lost its copy");
  assert.equal(await AdGroupCopy.countDocuments({ workspaceId: WS_A, pipelineId: PIPE_1 }), 1);
});

test("A RENAME KEEPS THE COPY — the cleanup is by id, never by name", async () => {
  // `updateAdGroupPlan` renames in place, so the id survives and a re-save of
  // the plan under the new name must not read as "the old group is gone".
  const [shoes] = await seedGroups(WS_A, PIPE_1);
  await upsertAdGroupCopy(WS_A, PIPE_1, shoes, { headlines: H, descriptions: D });

  await updateAdGroupPlan(WS_A, PIPE_1, shoes, { name: "Footwear" });
  await replaceAdGroupPlan(WS_A, PIPE_1, [{ name: "Footwear" }, { name: "Boots" }]);

  const kept = await findAdGroupCopy(WS_A, PIPE_1, shoes);
  assert.deepEqual(kept?.headlines, H);
});

test("an empty plan clears every group's copy with the groups", async () => {
  const [shoes, boots] = await seedGroups(WS_A, PIPE_1);
  await upsertAdGroupCopy(WS_A, PIPE_1, shoes, { headlines: H, descriptions: D });
  await upsertAdGroupCopy(WS_A, PIPE_1, boots, { headlines: H, descriptions: D });

  await replaceAdGroupPlan(WS_A, PIPE_1, []);

  assert.equal(await AdGroupCopy.countDocuments({ workspaceId: WS_A, pipelineId: PIPE_1 }), 0);
});

test("one workspace's plan save cannot delete another's group copy", async () => {
  const [mine] = await seedGroups(WS_A, PIPE_1);
  const [theirs] = await seedGroups(WS_B, PIPE_1);
  await upsertAdGroupCopy(WS_A, PIPE_1, mine, { headlines: H, descriptions: D });
  await upsertAdGroupCopy(WS_B, PIPE_1, theirs, { headlines: H, descriptions: D });

  // A drops every group; B's identically-named group and its copy are untouched.
  await replaceAdGroupPlan(WS_A, PIPE_1, []);

  assert.ok(await findAdGroupCopy(WS_B, PIPE_1, theirs));
  assert.equal(await AdGroupCopy.countDocuments({ workspaceId: WS_B }), 1);
});

// ── the generation verdict, and the text it describes ───────────────────────

test("A GENERATION VERDICT ROUND-TRIPS, fingerprint and all", async () => {
  const [shoes] = await seedGroups(WS_A, PIPE_1);
  await upsertAdGroupCopy(WS_A, PIPE_1, shoes, { headlines: H, descriptions: D });

  const saved = await saveAdGroupCopyPolicy(WS_A, PIPE_1, shoes, {
    policyStatus: "manual_review",
    policyIssues: [
      { field: "headline", index: 0, text: "One", reason: "Unsubstantiated claim.", severity: "block" },
    ],
    policyAttempts: 2,
    policySummary: "One claim needs a person.",
    policyQualityRating: "moderate",
    policyQualityReasoning: "Reads well, one claim unsupported.",
    policyPerformanceChecks: [{ check: "groundedness", passed: false, note: "Claim not evidenced." }],
    policyHistory: [{ attempt: 1 }, { attempt: 2 }],
    policyCheckedAt: new Date("2026-09-21T10:00:00Z"),
    reviewFingerprint: adCopyFingerprint(H, D),
  });

  assert.equal(saved?.policyStatus, "manual_review");
  assert.equal(saved?.policyAttempts, 2);
  assert.equal(saved?.policyIssues?.[0]?.reason, "Unsubstantiated claim.");
  assert.equal(saved?.policyPerformanceChecks?.[0]?.passed, false);
  assert.equal(saved?.policyQualityRating, "moderate");

  // Read back through the repository, not from the write's return value.
  const read = await findAdGroupCopy(WS_A, PIPE_1, shoes);
  assert.equal(read?.reviewFingerprint, adCopyFingerprint(H, D));
  assert.equal(read?.policyCheckedAt?.toISOString(), "2026-09-21T10:00:00.000Z");
  // The verdict describes exactly the text stored beside it.
  assert.equal(reviewFreshness(read ?? { headlines: [], descriptions: [] }), "current");
});

test("EDITING THE COPY AFTERWARDS MAKES THE VERDICT READ STALE — nothing is cleared", async () => {
  const [shoes] = await seedGroups(WS_A, PIPE_1);
  await upsertAdGroupCopy(WS_A, PIPE_1, shoes, { headlines: H, descriptions: D });
  await saveAdGroupCopyPolicy(WS_A, PIPE_1, shoes, {
    policyStatus: "passed",
    reviewFingerprint: adCopyFingerprint(H, D),
  });

  await upsertAdGroupCopy(WS_A, PIPE_1, shoes, {
    headlines: ["One changed", "Two", "Three"],
    descriptions: D,
  });

  const read = await findAdGroupCopy(WS_A, PIPE_1, shoes);
  // The verdict and its fingerprint SURVIVE the save — the evidence of what was
  // checked is what makes "out of date" knowable rather than a guess.
  assert.equal(read?.policyStatus, "passed");
  assert.equal(read?.reviewFingerprint, adCopyFingerprint(H, D));
  assert.equal(reviewFreshness(read ?? { headlines: [], descriptions: [] }), "stale");
});

test("THE WHOLE LIFECYCLE: generated → unreviewed, reviewed → current, edited → stale", async () => {
  const [shoes] = await seedGroups(WS_A, PIPE_1);

  // 1. GENERATION. The route's only write is the copy itself — no verdict, no
  //    fingerprint — so the group reads `unreviewed`, which blocks nothing and
  //    is the truth: nothing has reviewed the copy that was saved.
  const generated = await upsertAdGroupCopy(WS_A, PIPE_1, shoes, {
    headlines: H,
    descriptions: D,
  });
  assert.equal(generated?.policyStatus, "unknown");
  assert.equal(generated?.reviewFingerprint, undefined);
  assert.equal(generated?.policyCheckedAt, undefined);
  assert.equal(reviewFreshness(generated ?? { headlines: [], descriptions: [] }), "unreviewed");

  // 2. THE MANUAL REVIEW is the only thing that writes a verdict.
  const reviewed = await saveAdGroupCopyPolicy(WS_A, PIPE_1, shoes, {
    policyStatus: "passed",
    policyAttempts: 1,
    policySummary: "Clean pass.",
    policyCheckedAt: new Date(),
    reviewFingerprint: adCopyFingerprint(H, D),
  });
  assert.equal(reviewed?.policyStatus, "passed");
  assert.equal(reviewFreshness(reviewed ?? { headlines: [], descriptions: [] }), "current");

  // 3. AN EDIT makes it stale again, with the verdict left intact as evidence
  //    of what was checked — and a re-review is what makes it current again.
  await upsertAdGroupCopy(WS_A, PIPE_1, shoes, {
    headlines: ["One edited", "Two", "Three"],
    descriptions: D,
  });
  const edited = await findAdGroupCopy(WS_A, PIPE_1, shoes);
  assert.equal(edited?.policyStatus, "passed");
  assert.equal(reviewFreshness(edited ?? { headlines: [], descriptions: [] }), "stale");

  // 4. REGENERATING does not quietly make it current again either.
  await upsertAdGroupCopy(WS_A, PIPE_1, shoes, {
    headlines: ["One regenerated", "Two", "Three"],
    descriptions: D,
  });
  const regenerated = await findAdGroupCopy(WS_A, PIPE_1, shoes);
  assert.equal(reviewFreshness(regenerated ?? { headlines: [], descriptions: [] }), "stale");
  assert.equal(regenerated?.reviewFingerprint, adCopyFingerprint(H, D));
});

test("a verdict cannot create a row, and cannot reach another tenant's", async () => {
  const [mine] = await seedGroups(WS_A, PIPE_1);
  await seedGroups(WS_B, PIPE_1);

  // No copy row yet — the verdict has nothing to describe and writes nothing.
  assert.equal(
    await saveAdGroupCopyPolicy(WS_A, PIPE_1, mine, {
      policyStatus: "passed",
      reviewFingerprint: "abc-1",
    }),
    null,
  );
  assert.equal(await AdGroupCopy.countDocuments({}), 0);

  // And B writing a verdict at A's group id reaches nothing of A's.
  await upsertAdGroupCopy(WS_A, PIPE_1, mine, { headlines: H, descriptions: D });
  assert.equal(
    await saveAdGroupCopyPolicy(WS_B, PIPE_1, mine, {
      policyStatus: "manual_review",
      reviewFingerprint: "hijack-1",
    }),
    null,
  );
  assert.equal((await findAdGroupCopy(WS_A, PIPE_1, mine))?.policyStatus, "unknown");
});

// ── the loader refuses a group that is not this campaign's ──────────────────

test("a nonexistent, wrong-workspace or wrong-pipeline group is REFUSED, identically", async () => {
  // All three answer `group_not_found`. Answering differently for "exists but
  // is not yours" would confirm which ids exist in other workspaces.
  const [mine] = await seedGroups(WS_A, PIPE_1);

  assert.deepEqual(await loadAdGroupCopyContext(WS_A, PIPE_1, "no-such-group"), {
    ok: false,
    reason: "group_not_found",
  });
  assert.deepEqual(await loadAdGroupCopyContext(WS_B, PIPE_1, mine), {
    ok: false,
    reason: "group_not_found",
  });
  assert.deepEqual(await loadAdGroupCopyContext(WS_A, PIPE_2, mine), {
    ok: false,
    reason: "group_not_found",
  });
});

// ── the routes are wired to the shared pieces, not to a second implementation ─

const COPY_ROUTE = readFileSync(
  "app/api/pipelines/[pipelineId]/ad-groups/[adGroupId]/copy/route.ts",
  "utf8",
);
const GENERATE_ROUTE = readFileSync(
  "app/api/pipelines/[pipelineId]/ad-groups/[adGroupId]/copy/generate/route.ts",
  "utf8",
);

/** Comments explain what the code must not do; only the code is scanned. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/** One file's code, comments stripped. */
function stripped(path: string): string {
  return code(readFileSync(path, "utf8"));
}

/**
 * Every route and library source file, for a "who calls this" scan.
 *
 * Walked from disk rather than listed by `git ls-files`: an UNTRACKED new file
 * is exactly the one a scan like this has to catch, and git would not list it.
 */
function sourceFiles(dir = "app", found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) sourceFiles(path, found);
    else if (path.endsWith(".ts") && !path.endsWith(".test.ts")) found.push(path);
  }
  if (dir === "app") sourceFiles("lib", found);
  return found;
}

test("both routes authorize through the shared ad-group guard before anything else", () => {
  for (const source of [COPY_ROUTE, GENERATE_ROUTE]) {
    // Phase 7: the guard now also takes the request (it verifies the Shopify session first, S3).
    assert.match(code(source), /guardAdGroupCopyRoute\(request, ctx\.params\)/);
    assert.match(code(source), /if \(!guard\.ok\) return guard\.response;/);
  }
});

test("the save path REFUSES rather than truncating, using the shared validator", () => {
  assert.match(code(COPY_ROUTE), /validateRsaAssets/);
  assert.ok(!code(COPY_ROUTE).includes("prepareRsaAssets"), "a human's copy must not be clamped");
  assert.match(code(COPY_ROUTE), /status: 400/);
});

test("generation reuses the campaign generator and the scoped loader — no second pipeline", () => {
  assert.match(code(GENERATE_ROUTE), /loadAdGroupCopyContext\(/);
  assert.match(code(GENERATE_ROUTE), /generateAdCopy\(/);
  assert.match(code(GENERATE_ROUTE), /mergeEditedLines\(/);
  assert.match(code(GENERATE_ROUTE), /upsertAdGroupCopy\(/);
  // No second drafting loop and no second prompt builder in the route.
  assert.ok(!code(GENERATE_ROUTE).includes("callAnthropicJson"));
  assert.ok(!code(GENERATE_ROUTE).includes("renderDrafterPrompt"));
});

test("neither route reads or writes the campaign-level AdCopy", () => {
  for (const source of [COPY_ROUTE, GENERATE_ROUTE]) {
    assert.ok(!code(source).includes("findAdCopy("), "campaign copy must not be a fallback");
    assert.ok(!code(source).includes("upsertAdCopy("), "a group save must not touch campaign copy");
  }
});

test("GENERATION DOES NOT PERSIST AN OFFICIAL VERDICT", () => {
  // `generateAdCopy` still reviews its own drafts — that is what drives the
  // retry loop and the repair pass — but that review judged a DRAFT, mid-loop,
  // and the set finally saved can differ again because `mergeEditedLines` puts
  // a merchant's own lines back afterwards. Storing it as the group's verdict
  // made a freshly generated group read `current` with nothing having reviewed
  // the saved copy, which is the "checked and fine" reading `unreviewed`
  // exists to prevent.
  assert.ok(
    !code(GENERATE_ROUTE).includes("saveAdGroupCopyPolicy("),
    "generation is writing an official policy verdict",
  );
  assert.ok(!code(GENERATE_ROUTE).includes("reviewFingerprint"));
  assert.ok(!code(GENERATE_ROUTE).includes("policyStatus"));
  // The copy itself is still written, and still only on success.
  assert.match(code(GENERATE_ROUTE), /upsertAdGroupCopy\(/);
});

test("GENERATION'S INTERNAL REVIEW IS UNCHANGED — only the persistence went", () => {
  // The route still calls the same generator, which still reviews and repairs
  // internally. Nothing about generation quality changed.
  assert.match(code(GENERATE_ROUTE), /generateAdCopy\(/);
  assert.match(code(GENERATE_ROUTE), /unavailable: siblingLines/);
  assert.match(code(GENERATE_ROUTE), /mergeEditedLines\(/);
});

test("ONLY THE MANUAL REVIEW ROUTE MAY WRITE A GROUP'S VERDICT", () => {
  // The strongest form of the rule: one caller, asserted across the tree, the
  // same way the credential boundary asserts its own single decrypt site.
  // A CALL, not the declaration — `function saveAdGroupCopyPolicy(` in the
  // repository is the definition and is obviously allowed to exist.
  const callsIt = /(?<!function )\bsaveAdGroupCopyPolicy\(/;
  const callers = sourceFiles()
    .filter((path) => callsIt.test(stripped(path)))
    .sort();

  assert.deepEqual(callers, [
    "app/api/pipelines/[pipelineId]/copy/policy-review/route.ts",
  ]);
});

test("A SAVE writes no verdict either — a human edit is not a review", () => {
  // The stored verdict and its fingerprint are left alone, which is what lets
  // the freshness comparison report `stale` rather than erasing the evidence.
  assert.ok(!code(COPY_ROUTE).includes("saveAdGroupCopyPolicy"));
  assert.ok(!code(COPY_ROUTE).includes("reviewFingerprint"));
  assert.ok(!code(COPY_ROUTE).includes("reviewAdCopyPolicy"));
});

test("LEGACY CAMPAIGN-LEVEL GENERATION IS UNTOUCHED — it still persists its verdict", () => {
  // Long-standing behaviour on the campaign path, and out of scope: changing
  // it would alter what every build made before per-group copy existed does.
  const legacy = stripped(
    "app/api/pipelines/[pipelineId]/copy/generate/route.ts",
  );
  assert.match(legacy, /saveAdCopyPolicy\(/);
  assert.match(legacy, /policyCheckedAt: new Date\(\)/);
});

test("a per-group save does not advance the campaign's forward-only stage", () => {
  for (const source of [COPY_ROUTE, GENERATE_ROUTE]) {
    assert.ok(!code(source).includes("advanceStage"), "one group's copy is not the campaign's");
  }
});
