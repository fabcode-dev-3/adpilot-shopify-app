import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { adGroupMetricsQuery, adMetricsQuery, keywordMetricsQuery, readKeywordMetrics, MAX_ENTITY_ROWS } from "./entity-reads";
import type { StatsWindow } from "./window";
import { repoRel, readSourceText } from "../../testing/source-scan";

// Phase B: the live, read-only per-entity Google reads the assistant uses.

const WINDOW: StatsWindow = { from: "2026-08-26", to: "2026-09-24", days: 30, timeZone: "Asia/Kolkata", label: "Last 30 days" } as StatsWindow;

test("every query is bounded: a date window, a LIMIT, one campaign, no removed rows", () => {
  for (const q of [keywordMetricsQuery("123", WINDOW, 50), adGroupMetricsQuery("123", WINDOW, 50), adMetricsQuery("123", WINDOW, 50)]) {
    assert.match(q, /WHERE campaign\.id = 123 AND segments\.date BETWEEN '2026-08-26' AND '2026-09-24'/);
    assert.match(q, /LIMIT 50$/);
    assert.match(q, /!= 'REMOVED'/);
    assert.doesNotMatch(q, /search_term_view|segments\.date,/, "no search terms (D8), and no per-day rows");
  }
  assert.match(keywordMetricsQuery("1", WINDOW, 1), /FROM keyword_view/);
  assert.match(adGroupMetricsQuery("1", WINDOW, 1), /FROM ad_group /);
  assert.match(adMetricsQuery("1", WINDOW, 1), /FROM ad_group_ad/);
  assert.ok(MAX_ENTITY_ROWS <= 200);
});

test("an id that is not digits is refused BEFORE any query is sent — nothing can be injected into GAQL", async () => {
  const r = await readKeywordMetrics({ workspaceId: "ws", customerId: "1 OR 1=1", googleCampaignId: "5", window: WINDOW });
  assert.equal(r.ok, false);
  const r2 = await readKeywordMetrics({ workspaceId: "ws", customerId: "123", googleCampaignId: "5; DROP", window: WINDOW });
  assert.equal(r2.ok, false);
});

const ROOT = join(import.meta.dirname, "..", "..", "..");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const full = join(dir, n);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

test("READ ONLY: the entity reads import no mutate, and only the assistant's intel/sources.ts reaches them", () => {
  const src = readSourceText(join(import.meta.dirname, "entity-reads.ts"));
  assert.doesNotMatch(src, /mutateGoogleAds|callGoogleAds\(\s*\{[^}]*operation:\s*"mutate"/);
  assert.match(src, /import \{ searchGoogleAds \} from "\.\.\/api"/, "the single metered door");

  const importers = [...walk(join(ROOT, "lib/assistant")), ...walk(join(ROOT, "components/assistant"))]
    .filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".test.ts"))
    .filter((f) => /^import\s+(?!type\b)[^;]*from\s+["'][^"']*entity-reads["']/m.test(readSourceText(f)))
    .map((f) => repoRel(ROOT, f));
  assert.deepEqual(importers, ["lib/assistant/intel/sources.ts"]);
});
