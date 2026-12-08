import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { googleLaunchProgress, metaLaunchProgress } from "./launch-progress";

const statuses = (steps: { key: string; status: string }[]) => Object.fromEntries(steps.map((s) => [s.key, s.status]));

test("Meta: just submitted, a worker has not been seen yet", () => {
  const s = statuses(metaLaunchProgress({ state: "launching", created: [], failedStep: null }));
  assert.deepEqual(s, { worker: "active", campaign: "pending", ad_set: "pending", ad: "pending" });
});

test("Meta: no worker after the grace period is 'waiting', not endless spinning", () => {
  const steps = metaLaunchProgress({ state: "launching", created: [], failedStep: null, workerStalled: true });
  assert.equal(steps[0].status, "waiting");
  assert.match(steps[0].detail ?? "", /worker is not running/);
  assert.equal(steps[1].status, "pending");
});

test("Meta: each created object is done and the next one is the active step", () => {
  const afterCampaign = statuses(metaLaunchProgress({ state: "launching", created: ["campaign"], failedStep: null }));
  assert.deepEqual(afterCampaign, { worker: "done", campaign: "done", ad_set: "active", ad: "pending" });
  const afterAdSet = statuses(metaLaunchProgress({ state: "launching", created: ["campaign", "ad_set"], failedStep: null }));
  assert.deepEqual(afterAdSet, { worker: "done", campaign: "done", ad_set: "done", ad: "active" });
});

test("Meta: a failure marks the failing step, keeps what exists as done, and leaves the rest pending", () => {
  const steps = metaLaunchProgress({
    state: "failed",
    created: ["campaign"],
    failedStep: "ad_set",
    failureMessage: "The budget is too low.",
  });
  assert.deepEqual(statuses(steps), { worker: "done", campaign: "done", ad_set: "failed", ad: "pending" });
  assert.equal(steps[2].detail, "The budget is too low.");
});

test("Meta: a failure on the very first step still shows that a worker ran", () => {
  const s = statuses(metaLaunchProgress({ state: "failed", created: [], failedStep: "campaign" }));
  assert.deepEqual(s, { worker: "done", campaign: "failed", ad_set: "pending", ad: "pending" });
});

test("Meta: launched means every step is done", () => {
  const s = statuses(metaLaunchProgress({ state: "launched", created: ["campaign", "ad_set", "ad"], failedStep: null }));
  assert.deepEqual(s, { worker: "done", campaign: "done", ad_set: "done", ad: "done" });
});

test("Meta: nothing is marked done without an object behind it", () => {
  const s = statuses(metaLaunchProgress({ state: "launching", created: ["ad_set"], failedStep: null }));
  // The ad set exists, so it is done; the campaign has no evidence and is not.
  assert.equal(s.ad_set, "done");
  assert.notEqual(s.campaign, "done");
});

test("Google: one atomic request, so three honest steps and no invented per-object progress", () => {
  const submitted = googleLaunchProgress({ state: "submitted" });
  assert.equal(submitted.length, 3);
  assert.deepEqual(statuses(submitted), { submitted: "done", worker: "active", campaign: "pending" });
  assert.deepEqual(statuses(googleLaunchProgress({ state: "submitted", workerStalled: true })), {
    submitted: "done",
    worker: "waiting",
    campaign: "pending",
  });
  assert.deepEqual(statuses(googleLaunchProgress({ state: "failed" })), { submitted: "done", worker: "done", campaign: "failed" });
  assert.deepEqual(statuses(googleLaunchProgress({ state: "launched" })), { submitted: "done", worker: "done", campaign: "done" });
  assert.deepEqual(statuses(googleLaunchProgress({ state: "ready" })), { submitted: "pending", worker: "pending", campaign: "pending" });
});

test("the screens render the progress, and the component decides nothing", () => {
  for (const file of [
    "components/campaigns/preview/MetaLaunchReviewModal.tsx",
    "components/campaigns/MetaBuildWorkspace.tsx",
    "components/campaigns/LaunchReviewModal.tsx",
  ]) {
    assert.match(readFileSync(file, "utf8"), /<LaunchProgress/, file);
  }
  const component = readFileSync("components/campaigns/LaunchProgress.tsx", "utf8");
  assert.doesNotMatch(component, /fetch\(|useEffect|useState/);
  // The Meta page keeps the live step list fresh while polling.
  assert.match(readFileSync("components/campaigns/preview/AdPreviewWorkspace.tsx", "utf8"), /progress view moves/);
});
