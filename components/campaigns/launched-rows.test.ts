import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { partitionLaunched, isRemoved, type LaunchedRow } from "./launched-rows";
import {
  displayCampaignName,
  campaignRowName,
  hasPipelineMarker,
} from "../../lib/google-ads/campaign-name";
import { defaultCampaignName, relaunchCampaignName } from "../../lib/google-ads/campaign-plan";

// ─────────────────────────────────────────────────────────────────────────────
// THE CAMPAIGNS LIST: WHICH SECTION, AND WHAT NAME.
//
// Two reported problems, and the tests are shaped to the failures rather than
// to the functions: a removed campaign sitting in "Launched" looking healthy,
// and a merchant reading a UUID where a campaign name should be. The third
// thing asserted is the failure in the OTHER direction — `unknown` must never
// be upgraded into `removed`, because that would offer a relaunch for a live
// campaign and create a second one on the same budget.
// ─────────────────────────────────────────────────────────────────────────────

// Ported from the SaaS `components/campaigns/launched-rows.test.ts` (Phase 7). Phase 7: the
// campaigns page is `app/app/campaigns/page.tsx` and build links are `/app/...` (S3).

const REPO_ROOT = join(import.meta.dirname, "..", "..");

/**
 * Comments stripped BEFORE scanning.
 *
 * The first version of the "no platform call" scan below matched the campaigns
 * page's own comment explaining that the reconcile finds a campaign by its
 * stored name — a file's EXPLANATION of the thing it forbids, which this
 * project has now recorded three times (Step 3's import tracer, Step 4's error
 * message, Step 5's crawl scans). Same lesson, same fix.
 */
function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

const PIPE = "b181b8c1-6cca-4aa5-ad0b-886e506f64bc";

function row(partial: Partial<LaunchedRow> = {}): LaunchedRow {
  return {
    id: "campaign-1",
    name: "test00",
    platform: "google",
    type: "rsa",
    status: "paused",
    statusConfirmedAt: "2026-09-15T09:00:00.000Z",
    launchedAt: "2026-09-14T09:00:00.000Z",
    budgetLabel: { micros: 7_800_000_000, currency: "INR" },
    pipelineId: PIPE,
    ...partial,
  };
}

// ── 1. a confirmed REMOVED campaign is not a normal launched campaign ───────

test("A CONFIRMED `removed` CAMPAIGN LEAVES THE LAUNCHED SECTION", () => {
  // The reported bug, as a test: `test00` was deleted in Google Ads and the
  // list still showed it beside the live campaigns.
  const { active, removed } = partitionLaunched([
    row({ id: "live", status: "enabled" }),
    row({ id: "gone", status: "removed" }),
  ]);

  assert.deepEqual(active.map((r) => r.id), ["live"]);
  assert.deepEqual(removed.map((r) => r.id), ["gone"]);
});

test("the table itself filters too, so a second caller cannot reintroduce the bug", () => {
  assert.match(source("components/campaigns/LaunchedTable.tsx"), /partitionLaunched\(given\)/);
});

// ── 2. `unknown` stays `unknown` ────────────────────────────────────────────

test("`unknown` IS NOT UPGRADED INTO `removed`", () => {
  // `unknown` means nobody has asked Google, or the read failed. Treating it as
  // a deletion would offer a relaunch for a campaign that may still be running
  // — two campaigns, one budget. "A failed read is never a finding."
  const { active, removed } = partitionLaunched([row({ status: "unknown" })]);
  assert.equal(removed.length, 0);
  assert.equal(active.length, 1);
  assert.equal(active[0].status, "unknown");
});

test("no status other than `removed` counts as removed", () => {
  for (const status of ["enabled", "paused", "unknown", "", "REMOVED", "deleted", "removed_"]) {
    assert.equal(isRemoved({ status }), false, `${status} must not read as removed`);
  }
  assert.equal(isRemoved({ status: "removed" }), true);
});

test("a campaign never confirmed since launch is still not removed", () => {
  const { removed } = partitionLaunched([
    row({ status: "unknown", statusConfirmedAt: null }),
  ]);
  assert.equal(removed.length, 0);
});

// ── 3. the name, without the pipeline UUID ──────────────────────────────────

test("THE PIPELINE UUID IS NOT SHOWN", () => {
  const stored = defaultCampaignName(PIPE, "test00");
  assert.equal(stored, `test00 [pipeline ${PIPE}]`);
  assert.equal(displayCampaignName(stored), "test00");
  assert.equal(hasPipelineMarker(displayCampaignName(stored)), false);
});

test("a RELAUNCHED campaign's name loses the marker and keeps the attempt", () => {
  // The marker sits in the MIDDLE of a relaunch name, so an end-anchored
  // pattern would match nothing here and put the UUID back on screen for
  // exactly the campaigns this batch is about.
  const stored = relaunchCampaignName(PIPE, "test00", 2);
  assert.match(stored, /\[pipeline /);
  assert.equal(displayCampaignName(stored), "test00 (relaunch 2)");
});

test("a build with no label falls back to the build's name, never to the UUID", () => {
  const stored = defaultCampaignName(PIPE);
  assert.equal(stored, `[pipeline ${PIPE}]`);
  assert.equal(displayCampaignName(stored, "Spring sale"), "Spring sale");
  // And with nothing to fall back to it still does not leak the id.
  assert.equal(displayCampaignName(stored), "Untitled campaign");
  assert.equal(hasPipelineMarker(displayCampaignName(stored)), false);
});

test("THE PAGE RENDERS THE DISPLAY NAME, never the stored one", () => {
  // The logic above is only worth having if the list actually calls it — and
  // both platforms must, or a Meta campaign keeps whatever its stored name is.
  const page = source("app/app/campaigns/page.tsx");
  assert.equal(
    (page.match(/campaignRowName\(/g) ?? []).length,
    2,
    "both the Google and the Meta row must go through campaignRowName",
  );
  assert.doesNotMatch(page, /name: campaign\.campaignName/);
});

// ── the two names, once a build has been renamed ────────────────────────────

test("A RENAMED BUILD'S REMOVED ROW SHOWS THE NEW NAME", () => {
  // The reported bug: the build was renamed `test00` → `Testing-saas`, the
  // overview and the Edit dialog both showed `Testing-saas`, and the Needs
  // attention row still read `test00` — the deleted campaign's name, above
  // three controls that all act on the build.
  assert.equal(
    campaignRowName({
      storedCampaignName: `test00 [pipeline ${PIPE}]`,
      buildName: "Testing-saas",
      removed: true,
    }),
    "Testing-saas",
  );
});

test("a LIVE campaign still shows the name that is really on the account", () => {
  // The build cannot be renamed while it is live (the route refuses the edit),
  // so the two cannot drift here — and if they somehow did, what is serving is
  // the truth.
  assert.equal(
    campaignRowName({
      storedCampaignName: `test00 [pipeline ${PIPE}]`,
      buildName: "Testing-saas",
      removed: false,
    }),
    "test00",
  );
});

test("a removed row with no build left falls back rather than showing nothing", () => {
  // The cascade now deletes the launch record with the build, so this should
  // not occur — but an older orphan row must still render a name, and it must
  // still not be a UUID.
  const name = campaignRowName({
    storedCampaignName: `test00 [pipeline ${PIPE}]`,
    buildName: null,
    removed: true,
  });
  assert.equal(name, "test00");
  assert.equal(hasPipelineMarker(name), false);
});

test("the build name is never shown with a marker, even if one were stored in it", () => {
  assert.equal(
    campaignRowName({
      storedCampaignName: "whatever",
      buildName: "   ",
      removed: true,
    }),
    "whatever",
  );
});

test("a name with no marker is left exactly as it is", () => {
  // Adopted campaigns, and anything a merchant renamed in Google Ads.
  assert.equal(displayCampaignName("Winter Promo"), "Winter Promo");
  assert.equal(displayCampaignName(null, "Fallback"), "Fallback");
});

test("THE STORED NAME IS NEVER REWRITTEN — this is display only", () => {
  const text = source("lib/google-ads/campaign-name.ts");
  // No repository, no model, no transport: it cannot persist or send anything.
  assert.doesNotMatch(text, /from "\.\.\/db|repo\/|mutateGoogleAds|searchGoogleAds/);

  // And the launch still builds the name WITH the marker, which is what the
  // reconcile finds a campaign by.
  assert.match(relaunchCampaignName(PIPE, "test00", 1), new RegExp(`\\[pipeline ${PIPE}\\]`));
});

// ── 4. a removed campaign has a relaunch action ─────────────────────────────

test("A REMOVED ROW OFFERS A RELAUNCH, ON BOTH PLATFORMS", () => {
  const list = source("components/campaigns/RemovedCampaignList.tsx");
  assert.ok((list.match(/>\s*Relaunch\s*</g) ?? []).length >= 2);
  assert.match(list, /Removed/);
  // Meta now has a relaunch path: the button links to the page carrying the
  // control, which asks Meta before anything changes.
  assert.doesNotMatch(list, /not built yet/);
});

test("the relaunch action goes to the campaign's own overview, not a second flow", () => {
  // The overview already carries the deleted banner, the review modal, the
  // approval summary and the route to ad copy. A control mounted in the list
  // would be a second entry point into a flow designed to have one.
  const list = source("components/campaigns/RemovedCampaignList.tsx");
  // Phase 7: `/app/...` link with no workspace id (S3).
  assert.match(list, /`\/app\/pipelines\/\$\{row\.pipelineId\}`/);
  assert.doesNotMatch(list, /RelaunchControl|RelaunchReviewModal/);
});

// ── 5. navigation is unchanged ──────────────────────────────────────────────

test("EVERY ROW STILL LINKS TO ITS BUILD, removed or not", () => {
  const removedList = source("components/campaigns/RemovedCampaignList.tsx");
  const table = source("components/campaigns/LaunchedTable.tsx");

  for (const [name, text] of [["removed list", removedList], ["launched table", table]] as const) {
    assert.match(text, /pipelines\/\$\{/, `${name} lost its build link`);
    assert.match(text, /meta-pipelines\/\$\{/, `${name} lost its Meta build link`);
  }
});

test("the pipeline id is still carried on every row — it is the link, not the label", () => {
  const { active, removed } = partitionLaunched([
    row({ status: "removed" }),
    row({ id: "b", status: "paused" }),
  ]);
  assert.equal(removed[0].pipelineId, PIPE);
  assert.equal(active[0].pipelineId, PIPE);
});

// ── 6. nothing on this page asks Google ─────────────────────────────────────

test("THE LIST PAGE MAKES NO PLATFORM CALL — the status is the stored one", () => {
  // §3.6.5: no API call on page load. A per-row presence read would be one
  // Google call per campaign on every render, and the existing mechanism (the
  // overview's `Refresh status`) is the only one.
  const page = source("app/app/campaigns/page.tsx");
  // CALLS, not the words. A comment naming the reconcile is an explanation; a
  // call to it on a page render is one Google request per campaign per view.
  assert.doesNotMatch(
    page,
    /readCampaignPresence\(|readCampaignStructure\(|searchGoogleAds\(|mutateGoogleAds\(|\/reconcile/,
  );
  assert.match(page, /campaign\.localStatus/);
});

test("the page points at the existing Refresh status rather than adding a second one", () => {
  // NOT comment-stripped: the sentence is rendered text, and that is the point.
  const page = readFileSync(
    join(REPO_ROOT, "app/app/campaigns/page.tsx"),
    "utf8",
  );
  assert.match(page, /Refresh status/);
});

// ── ordering survives the split ─────────────────────────────────────────────

test("each section stays newest-first, so a row only changes section", () => {
  const { active, removed } = partitionLaunched([
    row({ id: "old-live", launchedAt: "2026-01-01T00:00:00.000Z" }),
    row({ id: "new-live", launchedAt: "2026-09-01T00:00:00.000Z" }),
    row({ id: "old-gone", status: "removed", launchedAt: "2026-02-01T00:00:00.000Z" }),
    row({ id: "new-gone", status: "removed", launchedAt: "2026-08-01T00:00:00.000Z" }),
  ]);
  assert.deepEqual(active.map((r) => r.id), ["new-live", "old-live"]);
  assert.deepEqual(removed.map((r) => r.id), ["new-gone", "old-gone"]);
});

test("partitioning does not mutate the array it was given", () => {
  const rows = [row({ id: "a" }), row({ id: "b", status: "removed" })];
  partitionLaunched(rows);
  assert.deepEqual(rows.map((r) => r.id), ["a", "b"]);
});
