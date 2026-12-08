import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { classifyMetaError } from "./error-details";
import {
  launchFixTarget,
  launchReadiness,
  metaRefusalFindings,
  withMetaCheck,
  withServerRefusal,
  type LaunchReview,
} from "./launch-review";
import type { MetaLaunchRefusal } from "./launch";

// ─────────────────────────────────────────────────────────────────────────────
// A PERMISSION META REFUSES AT THE AD CREATIVE IS CAUGHT BEFORE LAUNCH.
//
// 2026-09-24: readiness passed, the launch created the campaign and the ad set,
// and Meta then refused the ad creative with #200/1487194 — on a connection
// holding every required permission. Meta's validate-only creative call returns
// the same refusal, so it is now part of the gate: "Validate with Meta", the
// POST before it queues, and the launch before its first create.
// ─────────────────────────────────────────────────────────────────────────────

const GRAPH_1487194 = {
  status: 400,
  error: { type: "OAuthException", code: 200, error_subcode: 1487194, message: "Permissions error" },
};

const REFUSAL: MetaLaunchRefusal = {
  code: "platform",
  step: "ad_creative",
  classifiedCode: "permission_denied",
  retryable: false,
  message: classifyMetaError(GRAPH_1487194).message,
};

const CLEAN: LaunchReview = { blockers: [], warnings: [] };

test("#200/1487194 is a permission refusal with an actionable reason — and NOT a reconnect", () => {
  const classified = classifyMetaError(GRAPH_1487194);
  assert.equal(classified.code, "permission_denied");
  // Every permission was granted when this was measured: a reconnect cannot fix
  // it, so it must not mark the connection broken.
  assert.equal(classified.requiresReconnect, false);
  assert.equal(classified.retryable, false);
  assert.match(classified.message, /Page/);
  assert.match(classified.message, /Business/);
  assert.match(classified.message, /Validate with Meta/);
  // A plain #200 without that subcode keeps its existing meaning.
  assert.equal(classifyMetaError({ error: { code: 200 } }).requiresReconnect, true);
});

test("1. MISSING AD-CREATIVE PERMISSION → a blocking item with a Fix, and Launch DISABLED", () => {
  const [finding] = metaRefusalFindings(REFUSAL);
  assert.equal(finding.area, "connection");
  assert.equal(finding.step, "connection");
  assert.equal(finding.source, "meta");
  assert.match(finding.field, /ad creative/);
  assert.match(finding.why, /Nothing has been created/);
  assert.deepEqual(launchFixTarget(finding.area, "ws", "mp"), {
    href: "/app/connections/meta",
    label: "Fix the Meta connection",
  });

  // Via "Validate with Meta" (the GET's structured blockers)…
  const viaValidate = withMetaCheck(CLEAN, { ready: false, message: REFUSAL.message, blockers: [finding] });
  assert.equal(viaValidate.blockers.length, 1);
  assert.equal(viaValidate.blockers[0].area, "connection");
  assert.equal(viaValidate.blockers[0].fromMeta, true);
  const r1 = launchReadiness({ review: viaValidate, check: { ready: false }, launch: "not_launched" });
  assert.equal(r1.canLaunch, false);
  assert.equal(r1.state, "not_ready");

  // …and via the POST's 409, when Validate was never pressed.
  const viaPost = withServerRefusal(CLEAN, [finding]);
  const r2 = launchReadiness({ review: viaPost, check: null, launch: "not_launched" });
  assert.equal(r2.canLaunch, false);
  assert.equal(viaPost.blockers[0].fromMeta, true);
});

test("2. VALID PERMISSIONS → the preflight passes and Launch is enabled", () => {
  const readiness = launchReadiness({ review: withMetaCheck(CLEAN, { ready: true }), check: { ready: true }, launch: "not_launched" });
  assert.equal(readiness.canLaunch, true);
  assert.equal(readiness.state, "ready");
});

test("a non-permission refusal stays Meta's own finding, with no invented step", () => {
  const [finding] = metaRefusalFindings({ ...REFUSAL, classifiedCode: "invalid_request" });
  assert.equal(finding.area, "meta");
  assert.equal(finding.step, null);
});

// ── the wiring ─────────────────────────────────────────────────────────────

const ROOT = join(import.meta.dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const ROUTE = read("app/api/meta-pipelines/[metaPipelineId]/launch/route.ts"); // Phase 8: re-pointed (S3)
const LAUNCH = read("lib/meta-ads/launch.ts");
const MODAL = read("components/campaigns/preview/MetaLaunchReviewModal.tsx");

test("4. THE POST runs Meta's validate-only check AFTER readiness and BEFORE the enqueue", () => {
  const post = ROUTE.slice(ROUTE.indexOf("export async function POST"));
  const readiness = post.indexOf("await checkMetaLaunchReadiness(");
  const meta = post.indexOf("await checkMetaLaunch(");
  const enqueue = post.indexOf("await enqueueWorkspaceJob(");
  assert.ok(readiness > 0 && meta > readiness && enqueue > meta, "readiness → Meta check → enqueue");
  // A refusal is a 409 with the structured blockers the screen renders.
  const refusal = post.slice(meta, enqueue);
  assert.match(refusal, /if \(!metaCheck\.ok\)/);
  assert.match(refusal, /metaRefusalFindings\(metaCheck\.refusal\)/);
  assert.match(refusal, /status: 409/);
});

test("THE GET (Validate with Meta) returns the same structured blockers", () => {
  const get = ROUTE.slice(0, ROUTE.indexOf("export async function POST"));
  assert.match(get, /blockers: metaRefusalFindings\(check\.refusal\)/);
});

test("4. THE EXECUTOR validates the ad creative before the step loop's first create", () => {
  const body = LAUNCH.slice(LAUNCH.indexOf("export async function launchMetaCampaign"));
  const preflight = body.indexOf('if (step.kind !== "ad_creative") continue;');
  const firstCreate = body.indexOf("const createResult = await ports.createObject(");
  assert.ok(preflight > 0 && preflight < firstCreate);
  assert.match(body.slice(preflight, firstCreate), /validateOnly: true/);
  // The check and the Validate button judge the same steps.
  assert.match(LAUNCH, /if \(!PREFLIGHT_STEPS\.includes\(step\.kind\)\) continue;/);
});

test("Validate stays pressable over a blocker META raised, so it can be re-checked", () => {
  assert.match(MODAL, /finding\.area !== "meta" && !finding\.fromMeta/);
});
