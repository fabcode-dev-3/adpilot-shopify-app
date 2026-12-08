import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { approvalNotice } from "./approval-notice";

test("no extensions means no banner", () => {
  assert.equal(approvalNotice([]), null);
});

test("everything already approved means no banner", () => {
  assert.equal(approvalNotice([{ approved: true }, { approved: true }]), null);
});

test("pending extensions are counted, with singular and plural wording", () => {
  const many = approvalNotice([{ approved: false }, { approved: false }, { approved: true }]);
  assert.equal(many?.pending, 2);
  assert.equal(many?.total, 3);
  assert.match(many?.title ?? "", /2 generated extensions are waiting/);
  assert.match(approvalNotice([{ approved: false }])?.title ?? "", /1 generated extension is waiting/);
});

test("the message says unapproved extensions are never sent", () => {
  assert.match(approvalNotice([{ approved: false }])?.message ?? "", /Nothing unapproved is sent/);
});

test("the page shows it only while the campaign is editable and links to the extensions", () => {
  const page = readFileSync("app/app/pipelines/[pipelineId]/ad-copy/page.tsx", "utf8");
  assert.match(page, /notice && !locked/);
  assert.match(page, /href="#ad-extensions"/);
  assert.match(readFileSync("components/campaigns/AdAssetsPanel.tsx", "utf8"), /id="ad-extensions"/);
});
