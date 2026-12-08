import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { boundedFanOut, flattenCampaignAssets, REVIEW_CONCURRENCY } from "./policy-fanout";
import { assetPolicyFingerprint, assetReviewFreshness } from "./copy-fingerprint";

// ─────────────────────────────────────────────────────────────────────────────
// ONE REVIEW CALL PER AD GROUP, PLUS ONE FOR THE EXTENSIONS. **PURE.**
// ─────────────────────────────────────────────────────────────────────────────

// ── the fan-out ─────────────────────────────────────────────────────────────

test("every group is reviewed, and the results line up with the inputs", async () => {
  const outcome = await boundedFanOut(["a", "b", "c", "d", "e"], async (item) => item.toUpperCase());

  assert.deepEqual(outcome.results, ["A", "B", "C", "D", "E"]);
  assert.equal(outcome.completed, 5);
  assert.equal(outcome.failed, 0);
});

test("IT IS BOUNDED — twenty groups never put twenty calls in flight at once", async () => {
  // Unbounded, this would meter twenty requests into a per-workspace rate limit
  // sized for a handful and lose most of them to a limiter this app set itself.
  let inFlight = 0;
  let peak = 0;

  await boundedFanOut(Array.from({ length: 20 }, (_, i) => i), async (n) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 1));
    inFlight -= 1;
    return n;
  });

  assert.ok(peak > 1, "it is not running them in parallel at all");
  assert.ok(peak <= REVIEW_CONCURRENCY, `peak concurrency was ${peak}`);
});

test("ONE GROUP'S FAILURE DOES NOT DISCARD THE OTHERS' VERDICTS", async () => {
  // `Promise.all` — the obvious way to write this — rejects on the first
  // failure and abandons the rest. Those verdicts cost real money.
  const outcome = await boundedFanOut(["a", "b", "c", "d"], async (item) => {
    if (item === "b") throw new Error("provider down");
    if (item === "c") return null;
    return item.toUpperCase();
  });

  assert.deepEqual(outcome.results, ["A", null, null, "D"]);
  assert.equal(outcome.completed, 2);
  assert.equal(outcome.failed, 2);
});

test("an empty campaign fans out to nothing rather than hanging", async () => {
  const outcome = await boundedFanOut([], async () => "never");
  assert.deepEqual(outcome.results, []);
  assert.equal(outcome.completed, 0);
});

test("every task runs exactly once", async () => {
  const seen: number[] = [];
  await boundedFanOut(Array.from({ length: 9 }, (_, i) => i), async (n) => {
    seen.push(n);
    return n;
  });
  assert.deepEqual([...seen].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
});

// ── the extensions, flattened for the same reviewer ─────────────────────────

const ASSETS = [
  {
    kind: "sitelink",
    linkText: "Our Work",
    description1: "Case studies from real builds.",
    description2: "See the results.",
    finalUrl: "https://example.com/work",
  },
  { kind: "callout", calloutText: "Free Consultation" },
  { kind: "structured_snippet", snippetHeader: "Services", snippetValues: ["Builds", "Migrations"] },
];

test("assets are flattened into the two slots the reviewer reads", () => {
  const flat = flattenCampaignAssets(ASSETS);

  assert.deepEqual(flat.headlines, ["Our Work", "Free Consultation", "Services: Builds, Migrations"]);
  assert.deepEqual(flat.descriptions, ["Case studies from real builds.", "See the results."]);
});

test("empty and blank asset fields are skipped rather than reviewed as empty lines", () => {
  const flat = flattenCampaignAssets([
    { kind: "callout", calloutText: "   " },
    { kind: "sitelink", linkText: "Ok", description1: null, description2: undefined },
    { kind: "structured_snippet", snippetHeader: "Brands", snippetValues: [] },
  ]);

  assert.deepEqual(flat.headlines, ["Ok", "Brands"]);
  assert.deepEqual(flat.descriptions, []);
});

// ── the asset fingerprint ───────────────────────────────────────────────────

test("the same extensions fingerprint the same, in any order", () => {
  const reordered = [ASSETS[2], ASSETS[0], ASSETS[1]];
  assert.equal(assetPolicyFingerprint(ASSETS), assetPolicyFingerprint(reordered));
});

test("A SITELINK'S URL IS PART OF ITS IDENTITY", () => {
  // Same label, different destination — a different asset, and one a review
  // has not seen.
  const moved = [{ ...ASSETS[0], finalUrl: "https://example.com/portfolio" }, ASSETS[1], ASSETS[2]];
  assert.notEqual(assetPolicyFingerprint(ASSETS), assetPolicyFingerprint(moved));
});

test("the snippet HEADER is part of the identity, not just its values", () => {
  const reheaded = [ASSETS[0], ASSETS[1], { ...ASSETS[2], snippetHeader: "Brands" }];
  assert.notEqual(assetPolicyFingerprint(ASSETS), assetPolicyFingerprint(reheaded));
});

test("editing, adding or removing an extension changes the fingerprint", () => {
  const origin = assetPolicyFingerprint(ASSETS);
  assert.notEqual(origin, assetPolicyFingerprint([...ASSETS, { kind: "callout", calloutText: "New" }]));
  assert.notEqual(origin, assetPolicyFingerprint(ASSETS.slice(0, 2)));
  assert.notEqual(
    origin,
    assetPolicyFingerprint([{ ...ASSETS[0], linkText: "Our Portfolio" }, ASSETS[1], ASSETS[2]]),
  );
});

test("EDITED EXTENSIONS GO STALE, and an unreviewed set is not a finding", () => {
  const reviewed = assetPolicyFingerprint(ASSETS);

  assert.equal(assetReviewFreshness(ASSETS, null), "unreviewed");
  assert.equal(assetReviewFreshness(ASSETS, "  "), "unreviewed");
  assert.equal(assetReviewFreshness(ASSETS, reviewed), "current");
  assert.equal(
    assetReviewFreshness([{ ...ASSETS[0], linkText: "Changed" }, ASSETS[1], ASSETS[2]], reviewed),
    "stale",
  );
});

// ── the route uses it the one way ───────────────────────────────────────────

const ROUTE = readFileSync(
  "app/api/pipelines/[pipelineId]/copy/policy-review/route.ts",
  "utf8",
);

function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

test("the review FANS OUT per group and stores each verdict on its own row", () => {
  assert.match(code(ROUTE), /boundedFanOut\(targets/);
  assert.match(code(ROUTE), /saveAdGroupCopyPolicy\(/);
  assert.match(code(ROUTE), /reviewFingerprint: adCopyFingerprint\(headlines, descriptions\)/);
  // Each group is judged against ITS OWN context, not the campaign's.
  assert.match(code(ROUTE), /loadAdGroupCopyContext\(workspaceId, pipelineId, adGroupId\)/);
});

test("the extensions get ONE call of their own and their own stored verdict", () => {
  assert.match(code(ROUTE), /flattenCampaignAssets\(approved\)/);
  assert.match(code(ROUTE), /saveAdCopyAssetPolicy\(/);
  assert.match(code(ROUTE), /assetReviewFingerprint: assetPolicyFingerprint\(approved\)/);
});

test("A GROUP-BASED CAMPAIGN GETS NO CAMPAIGN-LEVEL RSA REVIEW", () => {
  const source = code(ROUTE);
  // `saveAdCopyPolicy` (the campaign RSA verdict) is reachable only from the
  // legacy branch.
  const legacyAt = source.indexOf("if (groupBased) {");
  const elseAt = source.indexOf("  } else {", legacyAt);
  const rsaSaveAt = source.indexOf("saveAdCopyPolicy(");
  assert.ok(rsaSaveAt > elseAt, "the campaign RSA verdict is written outside the legacy branch");
});

test("the review reads SAVED copy and never generates", () => {
  assert.ok(!code(ROUTE).includes("generateAdCopy"));
  assert.ok(!code(ROUTE).includes("upsertAdGroupCopy"));
  assert.ok(!code(ROUTE).includes("upsertAdCopy("));
  // A group with nothing saved is skipped and reported, not reviewed empty.
  assert.match(code(ROUTE), /skipped\.push\(/);
});

test("a provider refusal stores NOTHING for that group — it keeps its old verdict", () => {
  const source = code(ROUTE);
  const failAt = source.indexOf("if (!reviewed.ok) {");
  const saveAt = source.indexOf("saveAdGroupCopyPolicy(");
  assert.ok(failAt > 0 && failAt < saveAt, "the refusal is not checked before the write");
  assert.match(source, /failures\.push\(group\.name\)/);
});
