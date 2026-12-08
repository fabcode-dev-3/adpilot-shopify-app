import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// THE CAMPAIGN DETAIL PAGE: ONE STATS LINK.
//
// Ported (Phase 7) from ../adpilot-saas/components/campaigns/campaign-detail-page.test.ts —
// the part that pins a file of this slice: the status bar must not carry a second
// "Campaign stats" button pointing at the reports page rather than this campaign's stats.
//
// The rest of the SaaS file pins the build pages (pipelines/[pipelineId], meta-pipelines/…),
// CampaignOverview and GooglePolicySummary, which other slices and Phase 8 port; it is not
// duplicated here.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

/** Comments stripped before scanning, so an explanation cannot satisfy a scan. */
function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

const STATUS_BAR = source("components/campaigns/CampaignStatusBar.tsx");

test("the status bar carries no Campaign stats link, and no link to the reports page", () => {
  assert.doesNotMatch(STATUS_BAR, /Campaign stats/);
  assert.doesNotMatch(STATUS_BAR, /\/reports/);
  // Phase 7: the SaaS `ButtonLink` has no Polaris twin; no link-styled button of any kind.
  assert.doesNotMatch(STATUS_BAR, /ButtonLink|<s-button[^>]*\bhref=/);
});

test("the stats page mounts the status bar and links back to the build, not to reports", () => {
  const page = source("app/app/campaigns/[campaignId]/stats/page.tsx");
  assert.match(page, /<CampaignStatusBar/);
  assert.match(page, /href=\{`\/app\/pipelines\/\$\{campaign\.pipelineId\}`\}/);
  assert.doesNotMatch(page, /\/reports/);
});
