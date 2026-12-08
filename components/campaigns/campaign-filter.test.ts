import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { filterRows, isFiltering, matchesName, platformAllowed, readCampaignFilter } from "./campaign-filter";

test("the filter is read from the URL, and anything unknown means no filter", () => {
  assert.deepEqual(readCampaignFilter({}), { query: "", platform: "all" });
  assert.deepEqual(readCampaignFilter({ q: "  Summer ", platform: "meta" }), { query: "Summer", platform: "meta" });
  assert.equal(readCampaignFilter({ platform: "tiktok" }).platform, "all");
  assert.equal(readCampaignFilter({ q: ["a", "b"] }).query, "a");
  assert.equal(readCampaignFilter({ q: "x".repeat(500) }).query.length, 100);
  assert.equal(isFiltering(readCampaignFilter({})), false);
  assert.equal(isFiltering(readCampaignFilter({ q: "a" })), true);
});

test("name matching is case-insensitive, and an empty query matches everything", () => {
  assert.equal(matchesName("Summer Sale", "summer"), true);
  assert.equal(matchesName("Summer Sale", "WINTER"), false);
  assert.equal(matchesName("Anything", ""), true);
  assert.equal(matchesName(null, "x"), false);
  assert.equal(matchesName(undefined, ""), true);
});

test("filterRows applies platform and name together", () => {
  const rows = [
    { name: "Mugs search", platform: "google" as const },
    { name: "Mugs social", platform: "meta" as const },
    { name: "Plates", platform: "google" as const },
  ];
  assert.deepEqual(filterRows(rows, { query: "mugs", platform: "all" }).map((r) => r.name), ["Mugs search", "Mugs social"]);
  assert.deepEqual(filterRows(rows, { query: "mugs", platform: "meta" }).map((r) => r.name), ["Mugs social"]);
  assert.equal(filterRows(rows, { query: "", platform: "all" }).length, 3);
  assert.equal(platformAllowed("google", { query: "", platform: "meta" }), false);
});

test("the page filters every list, keeps header counts on the whole business, and the form is a plain GET", () => {
  const page = readFileSync("app/app/campaigns/page.tsx", "utf8");
  assert.match(page, /readCampaignFilter\(await searchParams\)/);
  assert.match(page, /allActiveRows\.length\} launched/);
  assert.match(page, /shownGooglePipelines/);
  assert.match(page, /filter=\{filter\}/);
  const form = readFileSync("components/campaigns/CampaignFilters.tsx", "utf8");
  assert.match(form, /method="get"/);
  // Phase 7: a native GET inside the admin iframe would drop the embedded app's own query
  // params, so the submit navigates with `router.push` to the same URL — the filter still
  // lives in the URL, with no client state and no per-keystroke handler.
  assert.equal(/useState|useEffect|onChange|onInput/.test(form), false);
  assert.match(form, /router\.push\(/);
});
