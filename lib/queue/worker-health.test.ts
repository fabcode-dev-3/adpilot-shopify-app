import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { WORKER_GRACE_MS, workerNotPickingUp } from "./worker-health";
import { classifyGoogleError } from "../google-ads/error-details";

const t0 = new Date("2026-11-06T10:00:00Z");
const after = (ms: number) => new Date(t0.getTime() + ms);

test("a job accepted moments ago is just queued, not a missing worker", () => {
  assert.equal(workerNotPickingUp({ enqueuedAt: t0, claimedAt: null, now: after(WORKER_GRACE_MS) }), false);
  assert.equal(workerNotPickingUp({ enqueuedAt: t0, claimedAt: null, now: after(5_000) }), false);
});

test("unclaimed after the grace period means no worker is processing jobs", () => {
  assert.equal(workerNotPickingUp({ enqueuedAt: t0, claimedAt: null, now: after(WORKER_GRACE_MS + 1) }), true);
});

test("a claim made after the enqueue means a worker is running", () => {
  assert.equal(workerNotPickingUp({ enqueuedAt: t0, claimedAt: after(1_000), now: after(120_000) }), false);
});

test("a claim from an EARLIER attempt does not hide a retry nobody picked up", () => {
  const earlier = new Date(t0.getTime() - 60_000);
  assert.equal(workerNotPickingUp({ enqueuedAt: t0, claimedAt: earlier, now: after(60_000) }), true);
});

test("nothing enqueued means nothing to report", () => {
  assert.equal(workerNotPickingUp({ enqueuedAt: null, claimedAt: null, now: after(999_999) }), false);
});

test("the Google and Meta launch screens both show it, from one shared message", () => {
  for (const file of [
    "components/campaigns/LaunchReviewModal.tsx",
    "components/campaigns/preview/MetaLaunchReviewModal.tsx",
    "components/campaigns/MetaBuildWorkspace.tsx",
  ]) {
    const source = readFileSync(file, "utf8");
    assert.match(source, /NO_WORKER_TITLE/, file);
    assert.match(source, /NO_WORKER_MESSAGE/, file);
  }
  assert.match(readFileSync("app/api/pipelines/[pipelineId]/review/route.ts", "utf8"), /workerStalled/); // Phase 7: re-pointed (S3)
  assert.match(readFileSync("lib/meta-ads/launch-status.ts", "utf8"), /workerNotPickingUp/);
});

test("Google's 'project not approved' error is a server setup problem, not a reconnect", () => {
  const classified = classifyGoogleError({ code: "CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION" });
  assert.equal(classified.code, "service_disabled");
  assert.equal(classified.requiresReconnect, false);
  assert.match(classified.message, /Google Cloud project/);
  assert.match(classified.message, /Basic access/);
});

test("the developer token is optional: no request is refused for lacking one", () => {
  const api = readFileSync("lib/google-ads/api.ts", "utf8");
  assert.doesNotMatch(api, /not configured to call the Google Ads API/);
  assert.match(api, /if \(developerToken\) headers\["developer-token"\]/);
  const accounts = readFileSync("lib/google-ads/accounts.ts", "utf8");
  assert.match(accounts, /developerToken\?: string \| null/);
  const list = readFileSync("lib/google-ads/account-list.ts", "utf8");
  assert.doesNotMatch(list, /not configured to read Google Ads accounts/);
});

test("Meta asks in a modal before disconnecting, like Google", () => {
  for (const file of [
    "components/settings/MetaConnectionPanel.tsx",
    // Phase 5: Shopify is not listed. There is no disconnect to confirm — uninstalling the
    // app is the disconnect (S4/S5); the Polaris products panel has no Remove action.
    "components/settings/GoogleConnectionPanel.tsx",
  ]) {
    const source = readFileSync(file, "utf8");
    assert.match(source, /<ConfirmModal/, file);
    assert.match(source, /Are you sure you want to remove or disconnect this account\?/, file);
    assert.match(source, />\s*Remove account\s*</, file);
  }
});
