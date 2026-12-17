import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { buildLaunchPlan, defaultCampaignName, asValidateOnly } from "./campaign-plan";
import { prepareKeywords } from "../keywords/match-types";
import { repoRel, readSourceText } from "../testing/source-scan";

// ─────────────────────────────────────────────────────────────────────────────
// THE SAFETY PROPERTIES OF A LAUNCH, ASSERTED WHERE THEY CAN BE.
//
// `launchCampaign` reaches Mongo and Google through five repositories and the
// metered transport, so exercising it needs both — and Step 5 has neither a
// Google credential nor a reason to hit the database from a unit test. What CAN
// be asserted without them is everything that decides whether a merchant's
// money is safe, and that is what this file does:
//
//   · the pure plan is the same object the validate pass and the mutate use
//   · the reconcile's identity (the deterministic name) survives
//   · the source-level ORDER of the launch: reconcile → validate → mutate
//   · nothing in the launch path constructs a request or logs a payload
//
// The last two are static scans, which is the honest tool for "this happens
// before that" in a function that cannot be run here. The Step-3 credential
// boundary test uses the same technique for the same reason.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const PIPELINE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

function source(rel: string): string {
  return stripComments(readSourceText(join(REPO_ROOT, rel)));
}

const LAUNCH = source("lib/google-ads/launch.ts");

// ── the order of operations IS the safety model ─────────────────────────────

test("THE RECONCILE HAPPENS BEFORE THE MUTATE", () => {
  // The atomic batch means a FAILED launch leaves nothing behind. The one
  // surviving failure mode is "Google succeeded and our write failed", and the
  // reconcile is the only thing standing between that and a second campaign
  // spending the same merchant's budget. If it ever moved after the mutate it
  // would be decoration.
  const ownRecord = LAUNCH.indexOf("findCampaignForPipeline");
  const googleRecord = LAUNCH.indexOf("adoptExistingCampaign");
  const mutate = LAUNCH.indexOf("body: plan.body");

  assert.ok(ownRecord > 0, "the launch does not check our own record");
  assert.ok(googleRecord > 0, "the launch does not reconcile against Google");
  assert.ok(mutate > 0, "the launch does not send the plan");
  assert.ok(ownRecord < mutate, "our own record is checked after the mutate");
  assert.ok(googleRecord < mutate, "Google is reconciled after the mutate");
});

test("A VALIDATE-ONLY PASS PRECEDES EVERY REAL MUTATE", () => {
  // A launch that would fail on an asset or a criterion must fail BEFORE
  // anything exists, which is what makes the atomicity claim worth having.
  const validate = LAUNCH.indexOf("asValidateOnly(plan.body)");
  const mutate = LAUNCH.indexOf("body: plan.body");
  assert.ok(validate > 0, "no validate-only pass");
  assert.ok(validate < mutate, "the real mutate is sent before the validation");
});

test("the pipeline is marked launched only AFTER the campaign is recorded", () => {
  // Advancing the stage first would leave a pipeline claiming `launched` with
  // no campaign row, which the unique index would then stop from ever being
  // fixed by a retry.
  const record = LAUNCH.indexOf("recordLaunch(");
  const advance = LAUNCH.indexOf('advanceStage(request.workspaceId, request.pipelineId, "launched")');
  assert.ok(record > 0 && advance > 0);
  assert.ok(record < advance, "the stage advances before the campaign is recorded");
});

// ── the reconcile depends on a deterministic identity ──────────────────────

test("THE RECONCILE SEARCHES BY THE SAME NAME THE PLAN SENDS", () => {
  // If the search key and the created name could differ, the reconcile would
  // never find a previous attempt — and the double-spend it prevents would be
  // guaranteed rather than prevented.
  assert.match(LAUNCH, /plan\.summary\.campaignName/, "the reconcile does not use the plan's name");
  assert.match(LAUNCH, /campaign\.name = /, "the reconcile does not search by name");

  // And the name is stable across builds of the same pipeline.
  assert.equal(defaultCampaignName(PIPELINE, "X"), defaultCampaignName(PIPELINE, "X"));
});

test("the reconcile escapes a quote in the campaign name", () => {
  // A merchant naming a campaign "Ravin's Candles" would otherwise break the
  // GAQL string and, worse, could shape the query.
  assert.match(LAUNCH, /replace\(\/'\/g/, "the GAQL name is not escaped");
});

test("an adopted campaign is NEVER re-created", () => {
  // The adopt path must end in `finishLaunch`, not fall through to the mutate.
  const adopt = LAUNCH.slice(
    LAUNCH.indexOf("async function adoptExistingCampaign"),
    LAUNCH.indexOf("function stringifyId"),
  );
  assert.ok(adopt.length > 200, "could not isolate the adopt path");
  assert.equal(
    /mutateGoogleAds/.test(adopt),
    false,
    "the adopt path sends a mutate — it must only ever record",
  );
  assert.match(adopt, /finishLaunch\(/);
});

test("a campaign already claimed by another pipeline is REFUSED, not adopted", () => {
  const adopt = LAUNCH.slice(
    LAUNCH.indexOf("async function adoptExistingCampaign"),
    LAUNCH.indexOf("function stringifyId"),
  );
  assert.match(adopt, /findCampaignByGoogleId/);
  assert.match(adopt, /already_launched/);
});

// ── no request, no credential, no log ───────────────────────────────────────

test("THE LAUNCH PATH BUILDS NO REQUEST OF ITS OWN", () => {
  // Every Google call goes through the metered transport, which is what makes
  // §3.6.5's rate limits and cost ceilings true of launches too.
  for (const rel of [
    "lib/google-ads/launch.ts",
    "lib/google-ads/campaign-plan.ts",
    "lib/queue/handlers/campaign-launch.ts",
  ]) {
    const text = source(rel);
    assert.equal(/fetch\s*\(/.test(text), false, `${rel} calls fetch directly`);
    assert.equal(/googleads\.googleapis\.com/.test(text), false, `${rel} names the API host`);
    assert.equal(
      /decryptCredential\s*\(/.test(text),
      false,
      `${rel} decrypts a credential`,
    );
  }
});

test("the launch path logs NOTHING — not a plan, not a response, not an error", () => {
  // A mutate body carries a merchant's own campaign structure and a GAQL
  // response is raw Google data (§3.5). One console.error here would put both
  // in a log aggregator.
  for (const rel of ["lib/google-ads/launch.ts", "lib/google-ads/campaign-plan.ts"]) {
    assert.equal(/console\./.test(source(rel)), false, `${rel} logs`);
  }
});

// Changed after Phase 4 (user decision, 2026-12-04). The SaaS version also forbade any log
// line in the worker handler, which contradicts the later `launch-retry.test.ts` ("the
// worker logs which refusal or platform stage stopped a launch, as codes only") — the test
// failed in the SaaS on every OS. The handler's log lines are now held to that rule
// instead: `[launch]` lines whose every interpolation is an id, a code, a flag, or the
// classifier's OWN sentence (our wording plus Google's enum codes, never Google's text).
test("the launch handler logs ONLY `[launch]` lines of ids, codes and our own sentences", () => {
  const handler = source("lib/queue/handlers/campaign-launch.ts");
  const calls = [...handler.matchAll(/console\.\w+\(([\s\S]*?)\);/g)].map((m) => m[1]);
  assert.ok(calls.length > 0, "expected the codes-only log lines launch-retry requires");

  const allowed = new Set([
    "pipelineIdForLog",
    "relaunching",
    "refusal.code",
    "refusal.failure.code",
    "refusal.failure.classified.code",
    "refusal.failure.classified.requiresReconnect",
    "refusal.failure.classified.message",
  ]);
  for (const call of calls) {
    assert.match(call.trim(), /^`\[launch\] /, `a launch log line must start with [launch]: ${call}`);
    for (const [, expr] of call.matchAll(/\$\{([^}]*)\}/g)) {
      assert.ok(allowed.has(expr.trim()), `the launch handler logs a value that is not an id or a code: ${expr}`);
    }
    assert.equal(/\b(plan|body|response|payload|token|err|error|headers)\b(?!\w)/.test(call.replace(/`[^`]*`/g, "")), false, call);
  }
});

test("a failed launch records the CLASSIFIED code, never a provider message", () => {
  const fail = LAUNCH.slice(LAUNCH.indexOf("async function failLaunch"));
  assert.match(fail, /failure\.classified\.code/);
  // The page shows WHY a launch failed, so a REASON is stored beside the code — but only
  // `classified.message` (our own sentence, built from Google's enum names and our
  // meaning table, see error-details.ts), never the raw provider message.
  assert.equal(/failure\.message/.test(fail), false, "a failed launch persists the provider's raw message");
  assert.match(fail, /failure\.classified\.message/);
});

// ── the final URL ───────────────────────────────────────────────────────────

test("THE FINAL URL IS RE-VALIDATED BEFORE IT REACHES GOOGLE", () => {
  // §3.7 says "before every fetch and before every persist". Sending a URL to
  // Google as a Final URL is a THIRD use, which is exactly why it needs saying:
  // an internal address reaching a merchant's live ad is its own problem.
  assert.match(LAUNCH, /assertPublicHttpUrl\(/);
  const assemble = LAUNCH.indexOf("assertPublicHttpUrl(");
  const build = LAUNCH.indexOf("buildLaunchPlan({");
  assert.ok(assemble > 0 && build > 0);
  assert.ok(assemble < build, "the URL is validated after the plan is built");
});

// ── the check and the launch use ONE plan ───────────────────────────────────

test("THE PRE-LAUNCH CHECK AND THE LAUNCH ASSEMBLE THE SAME PLAN", () => {
  // A check that built its own view of the campaign would be a second
  // implementation free to disagree — and the disagreement would surface as a
  // launch failing after a merchant was told it would work.
  assert.match(LAUNCH, /export async function checkLaunch/);
  const check = LAUNCH.slice(
    LAUNCH.indexOf("export async function checkLaunch"),
    LAUNCH.indexOf("export async function launchCampaign"),
  );
  assert.match(check, /assembleLaunchPlan\(request\)/, "checkLaunch builds its own plan");
  assert.equal(
    /buildLaunchPlan\(/.test(check),
    false,
    "checkLaunch calls the builder directly instead of the shared assembler",
  );

  const launch = LAUNCH.slice(LAUNCH.indexOf("export async function launchCampaign"));
  assert.match(launch, /assembleLaunchPlan\(request\)/);
});

test("the check NEVER sends a real mutate", () => {
  const check = LAUNCH.slice(
    LAUNCH.indexOf("export async function checkLaunch"),
    LAUNCH.indexOf("export async function launchCampaign"),
  );
  assert.match(check, /asValidateOnly\(/);
  assert.equal(
    /body: assembled\.plan\.body\s*[,}]/.test(check),
    false,
    "the pre-launch check sends the un-flagged body",
  );
});

// ── validate-only really is a dry run ──────────────────────────────────────

test("asValidateOnly changes nothing but the flag", () => {
  const plan = buildLaunchPlan({
    customerId: "1",
    pipelineId: PIPELINE,
    campaignType: "rsa",
    objective: "sales",
    campaignName: "c",
    budgetName: "b",
    budgetDailyMicros: 1_000_000,
    locationCode: 2356,
    adGroups: [
      {
        name: "a",
        finalUrl: null,
        keywords: prepareKeywords([{ text: "candles", matchType: "exact" }]).accepted.map(
          (keyword) => ({ ...keyword, adGroupName: "a" }),
        ),
        headlines: ["one headline", "two headline", "three headline"],
        descriptions: ["a description long enough", "another description here"],
      },
    ],
    finalUrl: "https://example.com",
  });

  const dry = asValidateOnly(plan.body);
  assert.equal(dry.validateOnly, true);
  assert.equal(plan.body.validateOnly, false, "the original was mutated");
  assert.deepEqual({ ...dry, validateOnly: false }, plan.body);
});

// ── every launch mutation is change-logged ──────────────────────────────────

test("EVERY EXIT PATH RECORDS SOMETHING — success, adoption or failure", () => {
  // §3.6.4 requires every mutating platform operation in the change log, and
  // `outcome: "failed"` exists so a failed attempt is distinguishable from one
  // never made.
  assert.ok(
    (LAUNCH.match(/recordChange\(/g) ?? []).length >= 4,
    "not every launch outcome is change-logged",
  );
  assert.match(LAUNCH, /outcome: "applied"/);
  assert.match(LAUNCH, /outcome: "failed"/);
});

// ── the whole Step-5 surface, scanned once ─────────────────────────────────

test("NO STEP-5 MODULE READS A MERCHANT CREDENTIAL FROM THE ENVIRONMENT", () => {
  // The single-tenant assumption this project exists to remove. There is no
  // GOOGLE_ADS_CUSTOMER_ID, no GOOGLE_ADS_REFRESH_TOKEN — every one of those is
  // a credential shared across every Workspace.
  const forbidden =
    /process\.env\.(GOOGLE_ADS_CUSTOMER_ID|GOOGLE_ADS_LOGIN_CUSTOMER_ID|GOOGLE_ADS_REFRESH_TOKEN|GOOGLE_ADS_MERCHANT_ID|GOOGLE_MERCHANT_REFRESH_TOKEN|DATAFORSEO_LOCATION_CODE)/;

  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === ".next" || entry === ".git") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
        if (forbidden.test(stripComments(readSourceText(full)))) {
          offenders.push(repoRel(REPO_ROOT, full));
        }
      }
    }
  };
  walk(join(REPO_ROOT, "lib"));
  walk(join(REPO_ROOT, "app"));

  assert.deepEqual(offenders, [], `single-tenant credential reads: ${offenders.join(", ")}`);
});

test("EVERY campaign route resolves through assertWorkspaceAccess", () => {
  // Tenancy invariant 2. No route writes an inline owner predicate.
  const routes = [
    "app/api/pipelines/route.ts", // Phase 7: re-pointed (S3)
    "app/api/pipelines/[pipelineId]/launch/route.ts", // Phase 7: re-pointed (S3)
    "app/api/pipelines/[pipelineId]/keywords/route.ts", // Phase 7: re-pointed (S3)
    "app/api/pipelines/[pipelineId]/copy/route.ts", // Phase 7: re-pointed (S3)
    "app/api/campaigns/route.ts", // Phase 7: re-pointed (S3)
  ];

  for (const rel of routes) {
    const text = source(rel);
    // Phase 7: a ported route authorizes with `requireWorkspace(request)` (S3) — the one helper
    // that verifies the session and then calls `assertWorkspaceAccess`, so the chain is the same.
    assert.match(text, /assertWorkspaceAccess\(|requireWorkspace\(request\)/, `${rel} does not authorize`);
    assert.equal(
      /ownerId:\s*session/.test(text),
      false,
      `${rel} inlines an owner predicate instead of using the helper`,
    );
  }
});

test("the create route enforces the SAME availability gate the picker renders", () => {
  // A merchant who sees Shopping disabled with a reason and posts anyway gets
  // THAT reason back, byte for byte — one function, so the two cannot drift.
  const text = source("app/api/pipelines/route.ts"); // Phase 7: re-pointed (S3)
  assert.match(text, /campaignTypeAvailability\(/);
  assert.match(text, /campaignTypeOptions\(/);
  assert.match(text, /availability\.reason/);
});
