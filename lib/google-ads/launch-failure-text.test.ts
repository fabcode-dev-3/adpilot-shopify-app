import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { describeLaunchFailure } from "./launch-failure-text";
import { OBJECTIVE_LABELS } from "../../components/ui/format";
import { CAMPAIGN_OBJECTIVE_VALUES } from "../domain/vocabulary";

test("a launch AutoAds AI stopped is never described as Google refusing it", () => {
  const stopped = describeLaunchFailure("no_store_locations");
  assert.equal(stopped.stoppedByAdsPilot, true);
  assert.match(stopped.text, /Google Business Profile/);
  assert.doesNotMatch(stopped.text, /platform refused/i);

  const google = describeLaunchFailure("unknown");
  assert.equal(google.stoppedByAdsPilot, false);
  assert.match(google.text, /Google did not accept/);
});

test("every objective has a plain label, so no list shows a code word", () => {
  for (const objective of CAMPAIGN_OBJECTIVE_VALUES) {
    assert.ok(OBJECTIVE_LABELS[objective], `${objective} has no label`);
  }
});

test("a successful launch clears the earlier failure", () => {
  const launch = readFileSync("lib/google-ads/launch.ts", "utf8");
  const launched = launch.indexOf('advanceStage(request.workspaceId, request.pipelineId, "launched")');
  assert.ok(launched > 0);
  assert.ok(launch.indexOf("clearPipelineError(request.workspaceId, request.pipelineId)", launched) > launched);
});
