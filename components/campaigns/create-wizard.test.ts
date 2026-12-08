import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// Ported from the SaaS `components/campaigns/create-wizard.test.ts` (Phase 7).
// Phase 7: the paths the wizard pushes are `/app/...` (S3, no workspace segment), and the
// keywords page is `app/app/pipelines/[pipelineId]/keywords/page.tsx`. Every assertion still
// checks the same fact.
//
// WHAT THE CREATE WIZARD SAYS, AND WHERE IT LANDS.
//
// Two reported problems, both about the moment a campaign comes into existence:
// the button called it a "build", which is this project's internal word for a
// campaign that has not launched and means nothing to a merchant; and it landed
// on the campaign overview, which for a campaign created thirty seconds ago is
// a summary of nothing whose only purpose is to send them one click further.
//
// Source scans, because the wizard is a client component wired to a router and
// a route — what is being asserted is the string it renders and the path it
// pushes, and both are literals in the file.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

const WIZARD = source("components/campaigns/CreateCampaignWizard.tsx");

// ── it is a campaign, in the merchant's words ───────────────────────────────

test("THE SUBMIT BUTTON SAYS CAMPAIGN, NOT BUILD", () => {
  assert.match(WIZARD, />\s*Create campaign\s*</);
  assert.doesNotMatch(WIZARD, />\s*Create build\s*</);
});

test("and neither does anything else the wizard puts on screen", () => {
  // "Build" is this project's internal word for a campaign that has not
  // launched. It is a useful distinction in the CODE and it is jargon on a
  // screen where someone is creating their first campaign.
  assert.doesNotMatch(WIZARD, /Creating the build/);
  assert.doesNotMatch(WIZARD, /This build is created/);
  assert.doesNotMatch(WIZARD, /final for this build/);
});

// ── it lands where the work continues ───────────────────────────────────────

test("A NEW GOOGLE CAMPAIGN OPENS AT THE KEYWORDS STEP", () => {
  // Phase 7: `/workspaces/${workspaceId}/pipelines/…` → `/app/pipelines/…` (S3).
  assert.match(WIZARD, /`\/app\/pipelines\/\$\{buildId\}\/keywords`/);
});

test("and that route exists, so the push cannot land on a 404", () => {
  // The half a string scan cannot prove on its own.
  assert.ok(existsSync(join(REPO_ROOT, "app/app/pipelines/[pipelineId]/keywords/page.tsx")));
});

test("the keywords step still leads BACK to the campaign, so nothing is skipped past", () => {
  // Landing a step in rather than at the overview is only safe if the overview
  // is still one click away — otherwise the summary, the launch control and the
  // ad copy step all become unreachable from where the merchant was put.
  const keywords = source("app/app/pipelines/[pipelineId]/keywords/page.tsx");
  // Phase 7: the breadcrumb href is `/app/pipelines/${pipelineId}` (S3).
  assert.match(keywords, /label: pipeline\.name, href: `\/app\/pipelines\/\$\{pipelineId\}`/);
});

test("META STILL GOES TO ITS OWN PAGE — a Meta ad has no keywords step", () => {
  // Targeting replaces keywords on Meta, so there is no equivalent route.
  // Pushing to one that does not exist, for consistency, would be worse than
  // the asymmetry.
  // Phase 7: `/workspaces/${workspaceId}/meta-pipelines/…` → `/app/meta-pipelines/…` (S3).
  assert.match(WIZARD, /`\/app\/meta-pipelines\/\$\{buildId\}`/);
  assert.doesNotMatch(WIZARD, /meta-pipelines\/\$\{buildId\}\/keywords/);
});
