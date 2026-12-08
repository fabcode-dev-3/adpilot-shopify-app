import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { classifyPresence, toLocalStatus } from "./reconcile";

// ─────────────────────────────────────────────────────────────────────────────
// THE `pageSize` REGRESSION, AND THE VERDICT IT WAS HIDING.
//
// ── WHAT ACTUALLY HAPPENED, MEASURED ──
//
// `searchGoogleAds` sent `pageSize` on every GAQL read. Against v25 that is a
// hard refusal, captured verbatim from the live account on 2026-09-15:
//
//   HTTP 400
//   { "errorCode": { "requestError": "PAGE_SIZE_NOT_SUPPORTED" },
//     "message": "Setting the page size is not supported. Search Responses
//                 will have fixed page size of '10000' rows." }
//
// The same query with the field removed returned the campaign, `status:
// "REMOVED"` — so nothing about the query, the id, the filter or the
// permissions was ever wrong.
//
// ── WHY NOBODY SAW A FAILURE ──
//
// The chain degraded exactly as designed, and that is the uncomfortable part:
// the 400 became an `unavailableReason`, which is `verified: false`, which is
// `unknown`, which blocks nothing and concludes nothing. "A failed read is
// never a finding" did its job perfectly and, in doing it, made a total
// transport outage look like a campaign nobody had got round to checking.
//
// So the test is on the REQUEST, not on the classification: the classification
// was right the whole time.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

// ── the request that broke every read ───────────────────────────────────────

test("NO GAQL SEARCH SENDS `pageSize` — v25 refuses it outright", () => {
  const api = source("lib/google-ads/api.ts");
  assert.doesNotMatch(
    api,
    /pageSize/,
    "the search body must not carry pageSize: v25 answers 400 PAGE_SIZE_NOT_SUPPORTED",
  );
});

test("and no CALLER passes one either, so the parameter cannot creep back", () => {
  // The parameter is GONE from the signature rather than ignored — a parameter
  // that silently does nothing is how a caller comes to believe it is bounded.
  for (const file of [
    "lib/google-ads/reconcile.ts",
    "lib/google-ads/launch.ts",
    "lib/google-ads/stats/sync.ts",
  ]) {
    assert.doesNotMatch(source(file), /pageSize/, `${file} still passes pageSize`);
  }
});

test("every row cap that pageSize used to provide now lives in the GAQL", () => {
  // Removing the request-level cap without moving it into the query would
  // silently widen four reads to Google's fixed 10,000-row page.
  const reconcile = source("lib/google-ads/reconcile.ts");
  assert.match(reconcile, /campaign\.id = \$\{id\} LIMIT 1/);
  assert.match(reconcile, /LIMIT 200/);

  const launch = source("lib/google-ads/launch.ts");
  assert.match(launch, /LIMIT 2/);
  assert.match(launch, /LIMIT 1/);

  const stats = source("lib/google-ads/stats/sync.ts");
  assert.match(stats, /LIMIT 400/);
  assert.match(stats, /LIMIT \$\{MAX_TOP_KEYWORDS\}/);
});

test("the presence read still filters by campaign.id, NOT by resource_name", () => {
  // `google-adsPilot` filters `campaign.resource_name =
  // 'customers/<customerId>/campaigns/<id>'`, and a live probe confirmed both
  // forms return the identical row (its form is cheaper: 66 vs 122 resource
  // units). It is deliberately NOT copied.
  //
  // The reference is single-tenant and reads its customer id from a `.env`
  // value it controls. Here it comes from a per-workspace account picker, and a
  // customer id stored with dashes — or belonging to a manager account — would
  // build a resource name that matches NOTHING. Zero rows is classified
  // `missing`, which sets `canRelaunch`, which offers to relaunch a campaign
  // that is still running and spending. `campaign.id` cannot fail that way:
  // the customer is already named in the request path.
  const reconcile = source("lib/google-ads/reconcile.ts");
  assert.match(reconcile, /FROM campaign WHERE campaign\.id = /);
  assert.doesNotMatch(reconcile, /campaign\.resource_name/);
});

// ── the verdict the outage was hiding ───────────────────────────────────────

test("GOOGLE'S OWN `REMOVED` BECOMES LOCAL `removed`", () => {
  // The live row, transcribed from the probe:
  //   { resourceName: "customers/8825230245/campaigns/24253987127",
  //     status: "REMOVED", name: "test00 [pipeline b181…]", id: "24253987127" }
  const presence = classifyPresence({
    googleCampaignId: "24253987127",
    rows: [{ id: "24253987127", name: "test00 [pipeline b181]", status: "REMOVED" }],
  });

  assert.equal(presence.state, "removed");
  assert.equal(presence.googleStatus, "REMOVED");
  assert.equal(presence.verified, true);
  assert.equal(presence.canRelaunch, true);
  assert.equal(toLocalStatus(presence.googleStatus ?? "UNKNOWN"), "removed");
});

test("a campaign Google no longer returns at all is also `removed` locally", () => {
  const presence = classifyPresence({ googleCampaignId: "24253987127", rows: [] });
  assert.equal(presence.state, "missing");
  assert.equal(presence.verified, true);
  assert.equal(presence.canRelaunch, true);
});

test("A FAILED READ IS STILL NEVER `removed` — including this exact 400", () => {
  // The safety rule, restated against the bug that motivated the fix: had the
  // transport failure been read as a deletion, every campaign in every
  // workspace would have been offered a relaunch during one outage.
  const presence = classifyPresence({
    googleCampaignId: "24253987127",
    rows: [],
    unavailableReason: "invalid_argument",
  });

  assert.equal(presence.state, "unknown");
  assert.equal(presence.verified, false);
  assert.equal(presence.canRelaunch, false);
  assert.equal(presence.googleStatus, null);
});

test("a still-serving campaign stays present and cannot be relaunched", () => {
  for (const status of ["ENABLED", "PAUSED", 2, 3]) {
    const presence = classifyPresence({
      googleCampaignId: "24253987127",
      rows: [{ id: "24253987127", name: "test00", status }],
    });
    assert.equal(presence.state, "present", `status ${status}`);
    assert.equal(presence.canRelaunch, false, `status ${status}`);
  }
});

// ── the route stops stamping a failed read as a confirmation ────────────────

test("AN UNVERIFIED READ CLEARS THE CONFIRMATION RATHER THAN INVENTING ONE", () => {
  // The reported screen: "This campaign's status has not been confirmed yet"
  // directly above "As last confirmed with Google on 15/09/2026, 16:52:17".
  // Both sentences came from the same write, and the second was false.
  const route = source(
    "app/api/campaigns/[campaignId]/reconcile/route.ts", // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  );
  assert.match(route, /markStatusUnconfirmed\(id, campaignId\)/);
  assert.doesNotMatch(route, /setLocalStatus\(id, campaignId, "unknown"/);

  const repo = source("lib/db/repo/campaigns.ts");
  assert.match(repo, /statusConfirmedAt: null/);
});

test("a CONFIRMED status still records the instant it was confirmed (D1)", () => {
  const route = source(
    "app/api/campaigns/[campaignId]/reconcile/route.ts", // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  );
  assert.match(route, /if \(presence\.verified\) \{/);
  assert.match(route, /await setLocalStatus\(id, campaignId, status, now\)/);
});

test("the route returns why a read could not complete, so Refresh is not silent", () => {
  const route = source(
    "app/api/campaigns/[campaignId]/reconcile/route.ts", // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  );
  assert.match(route, /unavailableReason: presence\.unavailableReason/);
  assert.match(route, /verified: presence\.verified/);

  const bar = source("components/campaigns/CampaignStatusBar.tsx");
  assert.match(bar, /presence\.verified === false/);
});
