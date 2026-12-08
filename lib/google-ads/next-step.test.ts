import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { nextStepFor, type NextStepInput } from "./next-step";

const base: NextStepInput = {
  workspaceId: "w1",
  pipelineId: "p1",
  campaignType: "rsa",
  feedLabel: null,
  keywordsAdded: 0,
  keywordsSelected: 0,
  groupBased: false,
  groupsTotal: 0,
  groupsWithCopy: 0,
  campaignCopySendable: false,
  stage: "draft",
  launched: false,
};
const step = (over: Partial<NextStepInput>) => nextStepFor({ ...base, ...over });

test("the next step follows the order of the work", () => {
  assert.equal(step({})?.id, "add_keywords");
  assert.equal(step({ keywordsAdded: 5 })?.id, "select_keywords");
  assert.equal(step({ keywordsAdded: 5, keywordsSelected: 3 })?.id, "write_copy");
  assert.equal(step({ keywordsAdded: 5, keywordsSelected: 3, campaignCopySendable: true })?.id, "launch");
});

test("each step names where to go", () => {
  assert.equal(step({})?.href, "/app/pipelines/p1/keywords");
  assert.equal(step({ keywordsAdded: 5, keywordsSelected: 3 })?.href, "/app/pipelines/p1/ad-copy");
  assert.equal(step({ keywordsAdded: 5, keywordsSelected: 3, campaignCopySendable: true })?.href, "/app/pipelines/p1#launch");
});

test("a Shopping campaign without a feed label is told to add one first", () => {
  const s = step({ campaignType: "shopping", keywordsAdded: 5, keywordsSelected: 3, campaignCopySendable: true });
  assert.equal(s?.id, "feed_label");
  assert.match(s?.detail ?? "", /country code/);
  assert.equal(step({ campaignType: "shopping", feedLabel: "IN" })?.id, "add_keywords");
  assert.equal(step({ campaignType: "rsa" })?.id, "add_keywords", "Search never asks for one");
});

test("group-based copy is finished only when EVERY ad group has its own, and says how many are left", () => {
  const some = step({ keywordsAdded: 5, keywordsSelected: 3, groupBased: true, groupsTotal: 4, groupsWithCopy: 1 });
  assert.equal(some?.id, "write_copy");
  assert.match(some?.title ?? "", /3 ad groups left/);
  assert.match(step({ keywordsAdded: 5, keywordsSelected: 3, groupBased: true, groupsTotal: 4, groupsWithCopy: 3 })?.title ?? "", /1 ad group left/);
  assert.equal(step({ keywordsAdded: 5, keywordsSelected: 3, groupBased: true, groupsTotal: 4, groupsWithCopy: 4 })?.id, "launch");
  assert.equal(step({ keywordsAdded: 5, keywordsSelected: 3, groupBased: true, groupsTotal: 0, groupsWithCopy: 0 })?.id, "write_copy", "no planned groups is not 'done'");
});

test("a failed launch points at what went wrong; a launched campaign has no next step", () => {
  assert.equal(step({ keywordsAdded: 5, keywordsSelected: 3, campaignCopySendable: true, stage: "launch_failed" })?.id, "fix_launch");
  assert.equal(step({ launched: true }), null);
});

test("the banner is wired into the campaign page and the launch anchor exists", () => {
  const page = readFileSync("app/app/pipelines/[pipelineId]/page.tsx", "utf8") /* Phase 7: re-pointed (S3) */;
  assert.match(page, /<NextStepBanner\s+step=\{nextStep\}/);
  assert.match(page, /id="launch"/);
  assert.doesNotMatch(readFileSync("lib/google-ads/next-step.ts", "utf8"), /fetch\(|await |process\.env/);
});

test("the feed label step is finished on the spot, not by sending the person to another screen", () => {
  const page = readFileSync("app/app/pipelines/[pipelineId]/page.tsx", "utf8") /* Phase 7: re-pointed (S3) */;
  assert.match(page, /nextStep\.id === "feed_label"/);
  assert.match(page, /<FeedLabelForm/);
  const form = readFileSync("components/campaigns/FeedLabelForm.tsx", "utf8");
  assert.match(form, /method: "PATCH"/);
  assert.match(form, /router\.refresh\(\)/);
  assert.match(form, /\^\[A-Za-z0-9_-\]\{1,20\}\$/);
  assert.match(step({ campaignType: "shopping" })?.detail ?? "", /Type it below and press Save/);
});

test("every place that asks for the feed label also says where to find it, in numbered steps", () => {
  const help = readFileSync("components/campaigns/FeedLabelHelp.tsx", "utf8");
  assert.match(help, /Where do I find my feed label\?/);
  assert.match(help, /<s-ordered-list>/); // Phase 7: the numbered list is Polaris (`<ol>` → `s-ordered-list`)
  assert.match(help, /merchants\.google\.com/);
  assert.match(help, /country code/);
  // Phase 7: Polaris `s-link` has no `rel` prop, so the SaaS `rel="noopener noreferrer"` cannot be
  // written; what is asserted is that Merchant Center opens in its own tab, outside the admin.
  assert.match(help, /href="https:\/\/merchants\.google\.com\/" target="_blank"/);
  for (const file of [
    "components/campaigns/FeedLabelForm.tsx",
    "components/campaigns/CreateCampaignWizard.tsx",
    "components/campaigns/BuildRowActions.tsx",
  ]) {
    assert.match(readFileSync(file, "utf8"), /<FeedLabelHelp/, file);
  }
  assert.match(readFileSync("app/app/pipelines/[pipelineId]/page.tsx", "utf8") /* Phase 7: re-pointed (S3) */, /merchantCenterId=\{view\.google\?\.merchantCenterId/);
});
