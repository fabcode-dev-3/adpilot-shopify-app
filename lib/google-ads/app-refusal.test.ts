import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { googleRefusedError } from "./error-details";

// The four locations Google returned for an App campaign whose app id
// (`com.example.app`) is not a published app — measured 2026-12-02 through a
// validate-only call. Only the first is the cause; the rest point at the
// campaign that was therefore never made.
const MEASURED = [
  { index: 1, path: ["campaign_operation", "create", "app_campaign_setting", "app_id"], code: "RESOURCE_NOT_FOUND" },
  { index: 2, path: ["campaign_criterion_operation", "create", "campaign"], code: "RESOURCE_NOT_FOUND" },
  { index: 3, path: ["ad_group_operation", "create", "campaign"], code: "RESOURCE_NOT_FOUND" },
  { index: 4, path: ["ad_group_ad_operation", "create", "ad_group"], code: "RESOURCE_NOT_FOUND" },
];

test("an app Google cannot find is named as THE APP, with a fix, not as a generic knock-on", () => {
  const classified = googleRefusedError(["RESOURCE_NOT_FOUND"], MEASURED);
  assert.equal(classified.googleRefused, true);
  assert.match(classified.message, /could not find this app/);
  assert.doesNotMatch(classified.message, /points at something Google did not create/);
  assert.ok(classified.refusalFixes?.some((fix) => /Edit/.test(fix) && /App ID or store link/.test(fix)));
  assert.deepEqual(classified.refusalLocations, MEASURED, "the locations are still reported");
});

test("RESOURCE_NOT_FOUND anywhere else keeps its generic meaning", () => {
  const classified = googleRefusedError(["RESOURCE_NOT_FOUND"], MEASURED.slice(1));
  assert.doesNotMatch(classified.message, /could not find this app/);
  assert.match(classified.message, /points at something Google did not create/);
});

test("a draft App campaign's app can be changed, parsed by the create form's own rule", () => {
  const route = readFileSync("app/api/pipelines/[pipelineId]/route.ts", "utf8"); // Phase 7: re-pointed (S3)
  assert.match(route, /appInput: z\.string\(\)/);
  assert.match(route, /campaignType !== "app"/, "only an App campaign has an app");
  assert.match(route, /parseAppStoreInput\(/);
  const dialog = readFileSync("components/campaigns/BuildRowActions.tsx", "utf8");
  assert.match(dialog, /App ID or store link/);
});
