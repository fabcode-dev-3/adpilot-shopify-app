import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { selectAdGroupAd } from "./ad-group-ads";

// ─────────────────────────────────────────────────────────────────────────────
// WHICH AD REACHES A MERCHANT'S ACCOUNT. **PURE.**
//
// The one decision that determines what is actually created, so every branch is
// exercised here rather than only through `assembleLaunchPlan`, which cannot run
// without a database, a credential and a Google call.
// ─────────────────────────────────────────────────────────────────────────────

const OWN = { headlines: ["Own One", "Own Two"], descriptions: ["Own description."] };
const CAMPAIGN = { headlines: ["Campaign One"], descriptions: ["Campaign description."] };

// ── group-based ─────────────────────────────────────────────────────────────

test("a group-based campaign sends THE GROUP'S OWN copy", () => {
  const ad = selectAdGroupAd({
    campaignType: "rsa",
    groupBased: true,
    own: OWN,
    campaignCopy: CAMPAIGN,
  });

  assert.deepEqual(ad.headlines, OWN.headlines);
  assert.deepEqual(ad.descriptions, OWN.descriptions);
  assert.equal(ad.missing, false);
});

test("THE CAMPAIGN'S COPY IS NOT A FALLBACK — a group with none is MISSING", () => {
  // The failure this exists to prevent: the launch succeeds, and one ad group
  // quietly runs an ad about another group's theme.
  const ad = selectAdGroupAd({
    campaignType: "rsa",
    groupBased: true,
    own: null,
    campaignCopy: CAMPAIGN,
  });

  assert.equal(ad.missing, true);
  assert.deepEqual(ad.headlines, []);
  assert.deepEqual(ad.descriptions, []);
});

test("half a row is not an ad: headlines without descriptions is MISSING", () => {
  for (const own of [
    { headlines: ["One"], descriptions: [] },
    { headlines: [], descriptions: ["One."] },
    { headlines: [], descriptions: [] },
  ]) {
    const ad = selectAdGroupAd({ campaignType: "rsa", groupBased: true, own, campaignCopy: CAMPAIGN });
    assert.equal(ad.missing, true, `${JSON.stringify(own)} should not launch`);
    assert.deepEqual(ad.headlines, []);
  }
});

test("an undefined row — a bucket with no saved ad group at all — is MISSING", () => {
  const ad = selectAdGroupAd({
    campaignType: "rsa",
    groupBased: true,
    own: undefined,
    campaignCopy: CAMPAIGN,
  });
  assert.equal(ad.missing, true);
});

test("the returned arrays are COPIES, so the plan cannot mutate a stored row", () => {
  const own = { headlines: ["One", "Two"], descriptions: ["A."] };
  const ad = selectAdGroupAd({ campaignType: "rsa", groupBased: true, own, campaignCopy: null });
  ad.headlines.push("Three");
  assert.deepEqual(own.headlines, ["One", "Two"]);
});

// ── legacy ──────────────────────────────────────────────────────────────────

test("LEGACY IS UNCHANGED: with no per-group copy, every group gets the campaign's ad", () => {
  const ad = selectAdGroupAd({
    campaignType: "rsa",
    groupBased: false,
    own: null,
    campaignCopy: CAMPAIGN,
  });

  assert.deepEqual(ad.headlines, CAMPAIGN.headlines);
  assert.deepEqual(ad.descriptions, CAMPAIGN.descriptions);
  // Never `missing` — the legacy path has nothing per-group to be missing.
  assert.equal(ad.missing, false);
});

test("a legacy campaign with no copy at all yields empty rather than missing", () => {
  // `assembleLaunchPlan` already refused earlier with `no_copy`; this must not
  // become a second, differently-worded refusal for the same state.
  const ad = selectAdGroupAd({
    campaignType: "rsa",
    groupBased: false,
    own: null,
    campaignCopy: null,
  });
  assert.deepEqual(ad.headlines, []);
  assert.equal(ad.missing, false);
});

// ── the campaign types that carry no RSA ────────────────────────────────────

test("Shopping and Performance Max carry no RSA, so nothing is selected or missing", () => {
  for (const campaignType of ["shopping", "pmax"] as const) {
    for (const groupBased of [true, false]) {
      const ad = selectAdGroupAd({ campaignType, groupBased, own: null, campaignCopy: CAMPAIGN });
      assert.deepEqual(ad.headlines, []);
      assert.deepEqual(ad.descriptions, []);
      assert.equal(ad.missing, false, `${campaignType} must never block a launch on RSA copy`);
    }
  }
});

// ── the launch uses it, and uses it the one way ─────────────────────────────

const LAUNCH = readFileSync("lib/google-ads/launch.ts", "utf8");

/** Comments state what the code must not do; only the code is scanned. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

test("the launch builds every ad group's ad through this one function", () => {
  assert.match(code(LAUNCH), /selectAdGroupAd\(\{/);
  assert.match(code(LAUNCH), /headlines: ad\.headlines/);
  assert.match(code(LAUNCH), /descriptions: ad\.descriptions/);
  // The old behaviour — the campaign's copy pasted onto every group — is gone.
  assert.ok(
    !/headlines:\s*pipeline\.campaignType === "rsa" \? copy\.headlines/.test(code(LAUNCH)),
    "the campaign-level RSA is still being copied onto every ad group",
  );
});

test("group-based mode is DERIVED from the rows, not from a flag or a campaign field", () => {
  assert.match(code(LAUNCH), /const groupBased = pipeline.campaignType === "rsa" && groupCopyRows.length > 0;/);
  assert.match(code(LAUNCH), /listAdGroupCopy\(/);
});

test("THE JOIN IS THE AD GROUP ID, never the name", () => {
  assert.match(code(LAUNCH), /copyByGroupId\.get\(String\(settings\._id\)\)/);
  assert.ok(
    !/copyByGroupId\.get\(name\)/.test(code(LAUNCH)),
    "copy must not be looked up by ad group name",
  );
});

test("a missing group ad REFUSES the launch before the plan is built or sent", () => {
  const source = code(LAUNCH);
  const refusalAt = source.indexOf('code: "group_copy_missing"');
  const buildAt = source.indexOf("const plan = buildLaunchPlan(");
  assert.ok(refusalAt > 0, "there is no refusal for an ad group with no ad");
  assert.ok(buildAt > refusalAt, "the plan is built before the refusal — it must not be");
  // The refusal names the groups, so one pass fixes all of them.
  assert.match(source, /groups: withoutOwnCopy/);
});

test("the `no_copy` refusal now applies to LEGACY campaigns only", () => {
  // A group-based campaign legitimately has no campaign-level `AdCopy` at all,
  // and refusing it for that would make per-group copy unlaunchable.
  assert.match(code(LAUNCH), /if \(!groupBased && !copy\)/);
});
