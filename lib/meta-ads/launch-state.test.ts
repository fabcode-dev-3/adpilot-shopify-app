import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { metaLaunchState } from "./launch-state";
import { launchReadiness, type LaunchReview } from "./launch-review";

// ─────────────────────────────────────────────────────────────────────────────
// THE META LAUNCH STATE — "accepted" is not "launched", and a partial launch is
// a FAILED one that says exactly what exists.
//
// The 2026-09-24 incident: the campaign was created, the ad set create failed
// (a budget below Meta's minimum, misreported as `invalid_grant`), and every
// Meta page said "This ad has been launched" because a campaign row existed.
// ─────────────────────────────────────────────────────────────────────────────

const BASE = {
  stage: "draft",
  hasCampaign: false,
  hasAdSet: false,
  hasAd: false,
  lastErrorCode: null,
  failedStep: null,
  jobStatus: null,
} as const;

test("1. CAMPAIGN CREATED, AD SET FAILED → FAILED, never launched", () => {
  const state = metaLaunchState({
    ...BASE,
    stage: "launch_failed",
    hasCampaign: true,
    lastErrorCode: "budget_too_low",
    failedStep: "ad_set",
    jobStatus: "failed",
  });
  assert.equal(state.state, "failed");
  assert.deepEqual(state.created, ["campaign"]);
  assert.equal(state.failedStep, "ad_set");
  assert.equal(state.failureCode, "budget_too_low");
  assert.equal(state.resumable, true);
  // The REAL reason and the REAL step, and it never claims more than exists.
  assert.match(state.failureMessage ?? "", /daily budget/i);
  assert.match(state.failureMessage ?? "", /stopped at the ad set/);
  assert.match(state.failureMessage ?? "", /Already on Meta, paused: the campaign/);
  assert.doesNotMatch(state.failureMessage ?? "", /Nothing was created/);
});

test("2. CAMPAIGN + AD SET CREATED, AD FAILED → FAILED", () => {
  const state = metaLaunchState({
    ...BASE,
    stage: "launch_failed",
    hasCampaign: true,
    hasAdSet: true,
    lastErrorCode: "invalid_request",
    failedStep: "ad",
  });
  assert.equal(state.state, "failed");
  assert.deepEqual(state.created, ["campaign", "ad_set"]);
  assert.equal(state.failedStep, "ad");
  assert.match(state.failureMessage ?? "", /the campaign and the ad set/);
});

test("3. ALL THREE CREATED → LAUNCHED, whatever else the rows say", () => {
  const state = metaLaunchState({
    ...BASE,
    stage: "launched",
    hasCampaign: true,
    hasAdSet: true,
    hasAd: true,
  });
  assert.equal(state.state, "launched");
  assert.equal(state.failureMessage, null);
  assert.equal(state.resumable, false);
});

test("A campaign row alone, with no failure recorded, is NOT launched", () => {
  // A run cut off mid-way — incomplete is not launched, and the retry resumes.
  const state = metaLaunchState({ ...BASE, stage: "draft", hasCampaign: true });
  assert.equal(state.state, "failed");
  assert.equal(state.failedStep, "ad_set");
});

test("4. ACCEPTED → LAUNCHING until the worker reaches an outcome", () => {
  for (const jobStatus of [null, "claimed"]) {
    const state = metaLaunchState({ ...BASE, stage: "launch_pending", jobStatus });
    assert.equal(state.state, "launching", String(jobStatus));
  }
  // A failed claim row wins over a stale pending stage.
  assert.equal(
    metaLaunchState({ ...BASE, stage: "launch_pending", jobStatus: "failed" }).state,
    "failed",
  );
});

test("nothing attempted → NOT_LAUNCHED", () => {
  assert.equal(metaLaunchState(BASE).state, "not_launched");
});

// ── the Launch button, fed the state ────────────────────────────────────────

const CLEAR_REVIEW: LaunchReview = { blockers: [], warnings: [] } as unknown as LaunchReview;

test("6. A LAUNCHING campaign cannot be launched again, and says why", () => {
  const readiness = launchReadiness({ review: CLEAR_REVIEW, check: null, launch: "launching" });
  assert.equal(readiness.canLaunch, false);
  assert.equal(readiness.state, "launching");
  assert.match(readiness.explanation, /not a result yet/);
});

test("5. A FAILED launch reopens READY TO RETRY, not as launched", () => {
  const readiness = launchReadiness({ review: CLEAR_REVIEW, check: null, launch: "failed" });
  assert.notEqual(readiness.state, "launched");
  assert.equal(readiness.canLaunch, true);
});

// ── the wiring, scanned ─────────────────────────────────────────────────────

const ROOT = join(import.meta.dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const LAUNCH_ROUTE = read("app/api/meta-pipelines/[metaPipelineId]/launch/route.ts"); // Phase 8: re-pointed (S3)
const SCREEN = read("components/campaigns/preview/AdPreviewWorkspace.tsx");
const MODAL = read("components/campaigns/preview/MetaLaunchReviewModal.tsx");
const BUILD = read("components/campaigns/MetaBuildWorkspace.tsx");

test("6. THE POST refuses a second launch BEFORE readiness and BEFORE the enqueue", () => {
  const post = LAUNCH_ROUTE.slice(LAUNCH_ROUTE.indexOf("export async function POST"));
  // The refusal is conditioned on the STORED launch state being in flight.
  const guard = post.search(/loadMetaLaunchState\([^)]*\);\s*if \(current\?\.state === "launching"\) \{\s*return NextResponse\.json\(/);
  assert.ok(guard > 0, "the POST must refuse while the stored state is launching");
  assert.ok(post.indexOf('code: "already_launching"') > guard);
  assert.ok(guard < post.indexOf("checkMetaLaunchReadiness("), "before readiness");
  assert.ok(guard < post.indexOf("enqueueWorkspaceJob("), "before the enqueue");
  // A finished job's id is released so a retry after a FAILURE can be queued,
  // and a job still queued/running is reported as a duplicate, not re-queued.
  assert.match(post, /replaceFinished: true/);
  assert.equal((post.match(/code: "already_launching"/g) ?? []).length, 2);
});

test("THE 202 SAYS ACCEPTED, and never that the campaign was launched", () => {
  const post = LAUNCH_ROUTE.slice(LAUNCH_ROUTE.indexOf("export async function POST"));
  assert.match(post, /accepted: true/);
  assert.match(post, /not a result yet/);
  assert.doesNotMatch(post, /has been launched|was launched/i);
});

test("4. A 202 puts the screen into LAUNCHING and polls the status route", () => {
  assert.match(SCREEN, /\$\{base\}\/status/);
  assert.match(SCREEN, /if \(launchView\.state !== "launching"\) return;/);
  assert.match(SCREEN, /return \(\) => clearInterval\(timer\)/);
  assert.match(SCREEN, /LAUNCH_POLL_MAX_ATTEMPTS/);
  // "Launched" is the modal's done state ONLY for a launched readiness.
  assert.match(MODAL, /readiness\.state === "launched"/);
});

test("5. A FAILED launch is shown with its reason on reopen", () => {
  assert.match(MODAL, /launch\.state === "failed"/);
  assert.match(MODAL, /launch\.failureMessage/);
  assert.match(BUILD, /launch\.failureMessage/);
  // The old, false sentence is gone from the campaign screen's OUTPUT. Comments
  // are stripped first — the file's own comment explains what it replaced.
  const code = BUILD.replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(code, /Nothing was created/);
});

test("NO META PAGE treats a campaign row as a launch any more", () => {
  const dir = "app/app/meta-pipelines/[metaPipelineId]"; // Phase 8: re-pointed (S3)
  const pages = [
    `${dir}/page.tsx`,
    ...readdirSync(join(ROOT, dir), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => `${dir}/${e.name}/page.tsx`),
  ].filter((p) => {
    try {
      read(p);
      return true;
    } catch {
      return false;
    }
  });
  assert.ok(pages.length >= 6, `expected every Meta step page, found ${pages.length}`);
  for (const page of pages) {
    const body = read(page);
    assert.doesNotMatch(body, /Boolean\(launchedCampaign\)\s*\|\|/, page);
    assert.match(body, /loadMetaLaunchState\(/, page);
  }
});
