import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// STACKED TABLES. Ported (Phase 7) from ../adpilot-saas/components/campaigns/stack-tables.test.ts
// and ADAPTED TO POLARIS. The SaaS stacked its own `<table className="stack-table">` below the
// phone breakpoint with CSS, labelling each cell from its `data-label`. In the admin, `s-table`
// does that itself: on a narrow screen it renders each row as a list item, labelled from the
// table's own headers. So the rule a cell "must carry its label" becomes: the table is an
// `s-table` (never a raw `<table>`), it names a primary column for the list layout, and every
// row has exactly one cell per header — a cell with no header would render beside nothing.
//
// Not ported: the globals.css test (there is no stylesheet in a Polaris app; the layout is
// Shopify's). Phase 8: the Meta stats sections (components/campaigns/meta-stats/) are back in
// the list, and — because that file holds two tables (daily spend, and the ad set / ad
// performance table) — a test below checks EVERY table in it, not only the first.

const STACKED = [
  "components/campaigns/ReportTable.tsx",
  "components/campaigns/stats/KeywordBreakdown.tsx",
  "components/campaigns/stats/PerformanceCharts.tsx",
  "components/campaigns/ExistingCampaignDetail.tsx",
  "components/campaigns/meta-stats/MetaStatsSections.tsx",
];

/** Comments stripped, so an explanation cannot satisfy a scan. */
function source(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

for (const file of STACKED) {
  test(`${file}: an s-table with a primary column, and one cell per header in every row`, () => {
    const src = source(file);
    assert.match(src, /<s-table>/);
    assert.doesNotMatch(src, /<table\b|<td\b|<th\b/);
    assert.match(src, /<s-table-header listSlot="primary"/);

    const head = src.slice(src.indexOf("<s-table-header-row>"), src.indexOf("</s-table-header-row>"));
    const headers = (head.match(/<s-table-header\b(?!-row)/g) ?? []).length;
    const bodyStart = src.indexOf("<s-table-body>");
    const body = src.slice(bodyStart, src.indexOf("</s-table-body>", bodyStart));
    const rowStart = body.indexOf("<s-table-row");
    const row = body.slice(rowStart, body.indexOf("</s-table-row>", rowStart));
    const cells = (row.match(/<s-table-cell\b/g) ?? []).length;
    assert.ok(headers > 0, "no headers found");
    assert.equal(cells, headers, `${cells} cells for ${headers} headers`);
  });
}

test("components/campaigns/meta-stats/MetaStatsSections.tsx: every table has a primary column and one cell per header", () => {
  // Phase 8: the SaaS checked every `<td>` in the file; here every `s-table` in it is checked.
  // A conditional header (the ads table's "Ad set") is matched by the same conditional cell.
  const src = source("components/campaigns/meta-stats/MetaStatsSections.tsx");
  const tables = src.split("<s-table>").slice(1).map((t) => t.slice(0, t.indexOf("</s-table>")));
  assert.equal(tables.length, 2, "the daily spend table and the performance table");
  for (const table of tables) {
    assert.match(table, /<s-table-header listSlot="primary"/);
    const head = table.slice(table.indexOf("<s-table-header-row>"), table.indexOf("</s-table-header-row>"));
    const headers = (head.match(/<s-table-header\b(?!-row)/g) ?? []).length;
    const row = table.slice(table.indexOf("<s-table-row"), table.indexOf("</s-table-row>"));
    const cells = (row.match(/<s-table-cell\b/g) ?? []).length;
    assert.ok(headers > 0, "no headers found");
    assert.equal(cells, headers, `${cells} cells for ${headers} headers`);
    assert.equal((head.match(/showParent \?/g) ?? []).length, (row.match(/showParent \?/g) ?? []).length);
  }
});

test("the campaigns list carries one stats link, used by the single table on every screen size", () => {
  // The SaaS rendered a desktop row and a mobile card, each with the link (2). One `s-table`
  // now serves both layouts, so the link is built once and is never a link to a missing page.
  const src = readFileSync("components/campaigns/LaunchedTable.tsx", "utf8");
  assert.equal((src.match(/liveHref\(statsHref\(row\)\)/g) ?? []).length, 1);
  assert.match(src, /href=\{stats\}/);
});
