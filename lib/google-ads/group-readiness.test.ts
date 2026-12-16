import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { reviewLaunch } from "./launch-readiness";
import { validateRsaAssets } from "../copy/rsa";

// ─────────────────────────────────────────────────────────────────────────────
// READINESS FOR A CAMPAIGN WHERE EVERY AD GROUP HAS ITS OWN AD. **PURE.**
//
// ── AN AD GROUP'S OWN VERDICT GATES THE LAUNCH ──
//
// Only a CURRENT `passed` verdict lets a group through. Unreviewed, stale,
// still-running and `manual_review` are BLOCKERS (`needs_revision` is only a WARNING
// since 2026-12-16: craft checks, no policy or truth problem): the ad
// that is about to serve is the ad group's, and none of those states means
// anything has cleared the text going out. A review that could not run leaves
// the stored status where it was, so a provider failure blocks through the
// same path rather than needing one of its own.
//
// TWO THINGS ARE DELIBERATELY NOT GATED, and each has a test below: the
// campaign's EXTENSIONS (optional — a campaign is valid with none, so an
// unreviewed sitelink must not hold an otherwise-ready launch) and the LEGACY
// campaign-level path (unchanged, to the letter).
//
// What also blocks, as before, is copy that is missing or too short to be an
// ad — already a blocker campaign-wide and now one per group.
// ─────────────────────────────────────────────────────────────────────────────

const FULL = {
  headlines: Array.from({ length: 15 }, (_, i) => `Headline number ${i + 1}`),
  descriptions: Array.from({ length: 4 }, (_, i) => `Description ${i + 1} explains a benefit.`),
};

function group(name: string, partial: Record<string, unknown> = {}) {
  return {
    name,
    keywordCount: 9,
    finalUrl: "https://example.com",
    copy: FULL,
    policyStatus: "passed" as const,
    reviewFreshness: "current" as const,
    ...partial,
  };
}

/** A group-based campaign that is otherwise ready. One thing changes per test. */
function ready(partial: Partial<Parameters<typeof reviewLaunch>[0]> = {}) {
  return {
    campaignType: "rsa" as const,
    objective: "leads" as const,
    groupBased: true,
    adGroups: [group("Shopify Development"), group("Migrations")],
    // Deliberately EMPTY: a group-based campaign has no campaign-level ad, and
    // readiness must not read these. A test below proves it does not.
    headlines: [],
    descriptions: [],
    keywordCount: 18,
    reservedKeywordCount: 0,
    negativeCount: 4,
    sitelinkCount: 4,
    calloutCount: 4,
    snippetCount: 2,
    unapprovedAssetCount: 0,
    locationCodes: [2124],
    languageCodes: [1000],
    budgetDailyMicros: 7_800_000_000,
    budgetVerdict: { severity: "ok" as const, message: "Fine." },
    budgetBlockers: [],
    policyStatus: "unknown" as const,
    connectionStatus: "connected" as const,
    connectionCustomerId: "123-456-7890",
    merchantCenterId: null,
    createdPaused: true,
    ...partial,
  };
}

const at = (input: Parameters<typeof reviewLaunch>[0], severity: string) =>
  reviewLaunch(input).filter((finding) => finding.severity === severity);

// ── the campaign-level copy is not read at all ──────────────────────────────

test("a group-based campaign with every group complete has NO copy or policy blockers", () => {
  const found = reviewLaunch(ready()).filter(
    (f) => f.severity === "blocker" && (f.area === "copy" || f.area === "policy"),
  );
  assert.deepEqual(found, []);
});

test("THE EMPTY CAMPAIGN-LEVEL COPY IS IGNORED — it is not a blocker on this path", () => {
  // `headlines: []` would be two blockers on the legacy path. Here it must
  // produce none, because a group-based campaign has no campaign-level ad.
  const messages = reviewLaunch(ready()).map((f) => f.message);
  assert.ok(!messages.some((m) => /Google needs at least 3 headlines and this ad has 0/.test(m)));
});

test("the CAMPAIGN'S policy status is ignored; the groups' own statuses are read", () => {
  // Campaign status says `manual_review`, both groups say `passed`. A
  // group-based campaign must report the groups.
  const findings = reviewLaunch(ready({ policyStatus: "manual_review" }));
  assert.deepEqual(findings.filter((f) => f.area === "policy"), []);
});

// ── every group is evaluated, independently ─────────────────────────────────

test("MULTIPLE GROUPS CARRY INDEPENDENT VERDICTS, each reported by name", () => {
  const findings = reviewLaunch(
    ready({
      adGroups: [
        group("Shopify Development", { policyStatus: "manual_review" }),
        group("Migrations", { policyStatus: "passed" }),
        group("Support", { policyStatus: "needs_revision" }),
      ],
    }),
  ).filter((f) => f.area === "policy");

  assert.equal(findings.length, 2);
  // `manual_review` blocks; `needs_revision` (craft checks only) is a warning.
  assert.equal(findings.find((f) => f.message.includes("Shopify Development"))?.severity, "blocker");
  assert.equal(findings.find((f) => f.message.includes("Support"))?.severity, "warning");
  assert.ok(findings.some((f) => f.message.startsWith('Ad group "Shopify Development":')));
  assert.ok(findings.some((f) => f.message.startsWith('Ad group "Support":')));
  // The passing group says nothing, exactly as a passing campaign does.
  assert.ok(!findings.some((f) => f.message.includes("Migrations")));
});

test("ONE GROUP MISSING ITS COPY IS A BLOCKER, and the others are unaffected", () => {
  const found = at(
    ready({ adGroups: [group("Shopify Development"), group("Migrations", { copy: null })] }),
    "blocker",
  );

  assert.equal(found.length, 1);
  assert.equal(found[0].area, "copy");
  assert.match(found[0].message, /"Migrations" has no ad copy of its own/);
  assert.ok(found[0].fix);
});

test("INCOMPLETE group copy is a blocker, naming the group", () => {
  const found = at(
    ready({
      adGroups: [
        group("Shopify Development"),
        group("Migrations", { copy: { headlines: ["Only one"], descriptions: ["Only one."] } }),
      ],
    }),
    "blocker",
  );

  assert.equal(found.length, 2);
  assert.ok(found.every((f) => f.message.startsWith('Ad group "Migrations":')));
  assert.ok(found.some((f) => /at least 3 headlines/.test(f.message)));
  assert.ok(found.some((f) => /at least 2 descriptions/.test(f.message)));
});

test("a prohibited symbol in ONE group blocks, and says which group", () => {
  const found = at(
    ready({
      adGroups: [
        group("Migrations", {
          copy: { headlines: [...FULL.headlines.slice(0, 14), "Best Prices ★"], descriptions: FULL.descriptions },
        }),
      ],
    }),
    "blocker",
  );

  assert.equal(found.length, 1);
  assert.equal(found[0].area, "policy");
  assert.match(found[0].message, /^Ad group "Migrations": Headline 15:/);
});

// ── the policy rule, unchanged from the project's existing one ──────────────

test("AN UNREVIEWED GROUP BLOCKS THE LAUNCH — nothing has cleared the ad going out", () => {
  const findings = reviewLaunch(
    ready({ adGroups: [group("Migrations", { policyStatus: "unknown", reviewFreshness: "unreviewed" })] }),
  ).filter((f) => f.area === "policy");

  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, "blocker");
  assert.match(findings[0].message, /has not been through a policy review/);
  // STILL NOT AN ACCUSATION. It blocks because nothing has looked, not
  // because something was found — the sentence keeps saying so.
  assert.match(findings[0].message, /does not mean anything is wrong/);
  assert.ok(findings[0].fix);
});

test("A STALE GROUP BLOCKS TOO — a verdict about text that is gone clears nothing", () => {
  // A verdict whose fingerprint no longer matches describes text that is GONE,
  // so the current text is copy nothing has reviewed. `passed` on the row is
  // not `passed` on what would be sent, which is why it gates — and why the
  // stored status is still not reported beside it.
  const findings = reviewLaunch(
    ready({ adGroups: [group("Migrations", { policyStatus: "passed", reviewFreshness: "stale" })] }),
  ).filter((f) => f.area === "policy");

  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, "blocker");
  assert.match(findings[0].message, /ran BEFORE this copy was edited/);
  assert.ok(findings[0].fix);
  assert.equal(at(ready({ adGroups: [group("M", { reviewFreshness: "stale" })] }), "blocker").length, 1);
});

test("a STALE group does not report its old verdict alongside the staleness", () => {
  // "passed" about text that no longer exists is worse than silence.
  const findings = reviewLaunch(
    ready({ adGroups: [group("Migrations", { policyStatus: "manual_review", reviewFreshness: "stale" })] }),
  ).filter((f) => f.area === "policy");

  assert.equal(findings.length, 1);
  assert.ok(!/flagged a claim/.test(findings[0].message));
});

test("manual_review BLOCKS; needs_revision (craft checks only) WARNS and does not hold the launch", () => {
  const blocked = reviewLaunch(
    ready({ adGroups: [group("Migrations", { policyStatus: "manual_review" })] }),
  ).filter((f) => f.area === "policy");
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].severity, "blocker");
  // It says what to do, because it stops a launch.
  assert.ok(blocked[0].fix);

  const warned = reviewLaunch(
    ready({ adGroups: [group("Migrations", { policyStatus: "needs_revision" })] }),
  ).filter((f) => f.area === "policy");
  assert.equal(warned.length, 1);
  assert.equal(warned[0].severity, "warning");
  assert.ok(/will launch as it is/.test(warned[0].message));
});

test("a still-RUNNING review blocks, rather than letting a launch race it", () => {
  const findings = reviewLaunch(
    ready({ adGroups: [group("Migrations", { policyStatus: "pending" })] }),
  ).filter((f) => f.area === "policy");

  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, "blocker");
});

test("ONLY A CURRENT `passed` OR `needs_revision` VERDICT LETS A GROUP THROUGH — the whole allow-list", () => {
  // The positive case, stated once: every group current and passed produces no
  // policy finding at all, so nothing gates and the launch is reachable.
  assert.deepEqual(reviewLaunch(ready()).filter((f) => f.area === "policy"), []);

  // And every other combination of the two fields does gate. (`needs_revision` is a
  // warning, not a blocker — see the test above.)
  for (const status of ["unknown", "pending", "manual_review"] as const) {
    const gated = reviewLaunch(
      ready({ adGroups: [group("Migrations", { policyStatus: status })] }),
    ).filter((f) => f.area === "policy" && f.severity === "blocker");
    assert.equal(gated.length, 1, status);
  }
  for (const freshness of ["unreviewed", "stale"] as const) {
    const gated = reviewLaunch(
      ready({ adGroups: [group("Migrations", { policyStatus: "passed", reviewFreshness: freshness })] }),
    ).filter((f) => f.area === "policy" && f.severity === "blocker");
    assert.equal(gated.length, 1, freshness);
  }
});

test("ONE UNRESOLVED GROUP GATES THE WHOLE CAMPAIGN, and names only itself", () => {
  const findings = reviewLaunch(
    ready({
      adGroups: [group("Shopify Development"), group("Migrations", { policyStatus: "manual_review" })],
    }),
  ).filter((f) => f.area === "policy");

  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, "blocker");
  assert.match(findings[0].message, /^Ad group "Migrations":/);
});

test("a group with NO copy gets one blocker, not a second finding about its verdict", () => {
  const findings = reviewLaunch(
    ready({ adGroups: [group("Migrations", { copy: null, policyStatus: "unknown" })] }),
  );
  assert.equal(findings.filter((f) => f.area === "policy").length, 0);
  assert.equal(findings.filter((f) => f.area === "copy" && f.severity === "blocker").length, 1);
});

// ── the extensions, judged on their own ─────────────────────────────────────

test("THE ASSETS GET THEIR OWN FINDING, separate from any ad group's", () => {
  const findings = reviewLaunch(
    ready({ assetReview: { status: "unknown", freshness: "unreviewed" } }),
  ).filter((f) => f.area === "policy");

  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /^Ad group "campaign extensions":/);
  assert.equal(findings[0].severity, "note");
});

test("stale ASSETS do not make the ad copy stale, and vice versa", () => {
  const findings = reviewLaunch(
    ready({ assetReview: { status: "passed", freshness: "stale" } }),
  ).filter((f) => f.area === "policy");

  // Only the extensions are reported; both ad groups are current.
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /campaign extensions/);
});

test("with no approved extensions there is nothing to review and nothing is said", () => {
  const findings = reviewLaunch(
    ready({
      sitelinkCount: 0,
      calloutCount: 0,
      snippetCount: 0,
      assetReview: { status: "unknown", freshness: "unreviewed" },
    }),
  ).filter((f) => f.area === "policy");

  assert.deepEqual(findings, []);
});

// ── legacy is untouched ─────────────────────────────────────────────────────

test("LEGACY IS UNCHANGED: without `groupBased` the campaign-level copy is what is read", () => {
  const legacy = reviewLaunch(
    ready({
      groupBased: false,
      adGroups: [{ name: "Shopify Development", keywordCount: 9, finalUrl: "https://example.com" }],
      headlines: FULL.headlines,
      descriptions: FULL.descriptions,
      policyStatus: "manual_review",
    }),
  );

  const policy = legacy.filter((f) => f.area === "policy");
  assert.equal(policy.length, 1);
  assert.equal(policy[0].severity, "warning");
  // No group prefix on the legacy path — the finding is about the campaign.
  assert.ok(!policy[0].message.startsWith("Ad group"));
  assert.equal(legacy.filter((f) => f.severity === "blocker").length, 0);
});

test("a legacy campaign with a group carrying copy data still ignores it", () => {
  // `groupBased` is the switch, not the presence of the field. A caller that
  // passed per-group copy without setting the flag must get legacy behaviour.
  const found = at(
    ready({
      groupBased: false,
      headlines: FULL.headlines,
      descriptions: FULL.descriptions,
      adGroups: [group("Shopify Development", { copy: null })],
    }),
    "blocker",
  );
  assert.deepEqual(found, []);
});

// ── Shopping and Performance Max ────────────────────────────────────────────

test("SHOPPING IS NEVER BLOCKED BY RSA REQUIREMENTS, group-based or not", () => {
  for (const groupBased of [true, false]) {
    const found = at(
      ready({
        campaignType: "shopping",
        groupBased,
        headlines: [],
        descriptions: [],
        merchantCenterId: "12345",
        adGroups: [group("All products", { copy: null, keywordCount: 0 })],
      }),
      "blocker",
    );
    assert.deepEqual(
      found.filter((f) => f.area === "copy" || f.area === "policy"),
      [],
      `shopping groupBased=${groupBased}`,
    );
  }
});

test("PERFORMANCE MAX keeps its existing campaign-level copy checks", () => {
  // `groupBased` is confined to `rsa`, so pmax cannot acquire a per-group
  // blocker — it reads the campaign-level copy exactly as it always has.
  const found = at(
    ready({
      campaignType: "pmax",
      groupBased: true,
      headlines: FULL.headlines,
      descriptions: FULL.descriptions,
      adGroups: [group("Asset group", { copy: null, keywordCount: 0 })],
    }),
    "blocker",
  );
  assert.deepEqual(found.filter((f) => f.area === "copy"), []);
});

// ── the server gate enforces the same thing ─────────────────────────────────

const LAUNCH = readFileSync("lib/google-ads/launch.ts", "utf8");
const PLAN = readFileSync("lib/google-ads/campaign-plan.ts", "utf8");
const REVIEW_ROUTE = readFileSync(
  "app/api/pipelines/[pipelineId]/review/route.ts", // Phase 7: re-pointed (S3)
  "utf8",
);

function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

test("EVERY GROUP-COPY BLOCKER THE SCREEN REPORTS IS ALSO REFUSED SERVER-SIDE", () => {
  // Missing copy → `group_copy_missing` in `assembleLaunchPlan`.
  assert.match(code(LAUNCH), /code: "group_copy_missing"/);
  // Incomplete copy, duplicates and prohibited symbols → the plan builder runs
  // the SAME `validateRsaAssets` PER AD GROUP, which makes the plan unsendable
  // and the launch refuse with `plan_invalid`.
  assert.match(code(PLAN), /validateRsaAssets\(\{\s*headlines: group\.headlines/);
  assert.match(code(PLAN), /kind: "rsa_asset"/);

  // And the two agree about the rule itself, because it is one function: a
  // group the screen blocks on is a group `validateRsaAssets` refuses.
  const short = { headlines: ["Only one"], descriptions: ["Only one."] };
  assert.ok(validateRsaAssets(short).length > 0);
  assert.equal(
    at(ready({ adGroups: [group("Migrations", { copy: short })] }), "blocker").length,
    validateRsaAssets(short).length,
  );
});

test("the screen derives group-based mode the SAME WAY the launch does", () => {
  assert.match(code(REVIEW_ROUTE), /const groupBased = pipeline.campaignType === "rsa" && groupCopyRows.length > 0;/);
  assert.match(code(LAUNCH), /const groupBased = pipeline.campaignType === "rsa" && groupCopyRows.length > 0;/);
});

test("the review screen reads each group's OWN copy and freshness", () => {
  assert.match(code(REVIEW_ROUTE), /reviewFreshness\(own\)/);
  assert.match(code(REVIEW_ROUTE), /copyByGroupId\.get\(String\(saved\._id\)\)/);
  // And never falls back to the campaign's copy for a group.
  assert.ok(!/copy: \{ headlines: copy\?\.headlines/.test(code(REVIEW_ROUTE)));
});
