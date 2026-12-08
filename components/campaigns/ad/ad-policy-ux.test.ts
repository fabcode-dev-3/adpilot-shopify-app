import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// THE POLICY REVIEW SCREEN.
//
// Source scans, because what is asserted is which component renders what and
// where a control points. The judgement it renders is pure and is tested
// directly in `lib/creative/meta-policy-language.test.ts`; nothing here
// re-tests it.
//
// COMMENTS ARE STRIPPED BEFORE SCANNING, and every scan matches a CODE SHAPE
// rather than a word — this project has six recorded occasions where a scanner
// fired on a file's own explanation of the rule it was checking.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ");
}

const PANEL = source("components/campaigns/ad/AdPolicyPanel.tsx");
const EDITOR = source("components/campaigns/ad/AdWorkspace.tsx");
const PAGE = source(
  "app/app/meta-pipelines/[metaPipelineId]/ad/page.tsx",
);
const LANGUAGE = source("lib/creative/meta-policy-language.ts");

// ── the panel decides nothing ────────────────────────────────────────────────

test("THE PANEL READS THE PURE SUMMARY — it does not re-derive a status", () => {
  assert.match(PANEL, /summariseReview\(\{/);
  // No second opinion about which of the four states this is.
  assert.doesNotMatch(PANEL, /status === "passed"/);
  assert.doesNotMatch(PANEL, /status === "needs_revision"/);
  assert.doesNotMatch(PANEL, /freshness === "stale"/);
});

test("the per-finding wording comes from the shared module, not from here", () => {
  assert.match(PANEL, /findingLanguage\(finding\.code, field\)/);
  assert.match(PANEL, /findingFix\(\{ \.\.\.finding, field \}\)/);
  assert.match(PANEL, /severityLabel\(finding\.severity\)/);
  // The panel holds no table of its own that could drift from the real one.
  assert.doesNotMatch(PANEL, /prohibited_claim/);
  assert.doesNotMatch(PANEL, /before_after/);
  assert.doesNotMatch(PANEL, /cta_mismatch/);
});

// ── the top summary ──────────────────────────────────────────────────────────

test("the summary shows the status, all three counts and when it last ran", () => {
  assert.match(PANEL, /\{summary\.label\}/);
  assert.match(PANEL, /\{summary\.blocking\}/);
  assert.match(PANEL, /\{summary\.warnings\}/);
  assert.match(PANEL, /\{summary\.clear\}/);
  assert.match(PANEL, /\{summary\.checked\}/);
  assert.match(PANEL, /\{summary\.lastRun\}/);
  assert.match(PANEL, /\{summary\.headline\}/);
});

test("NO DATE IS FORMATTED IN THE BROWSER'S LOCALE", () => {
  // The recorded hydration trap, in a client component whose buttons only work
  // once hydrated. The one timestamp comes from the pure module, in UTC.
  assert.doesNotMatch(PANEL, /toLocaleString|toLocaleDateString|toLocaleTimeString/);
  assert.match(LANGUAGE, /UTC/);
  assert.doesNotMatch(LANGUAGE, /toLocale/);
});

// ── each finding ─────────────────────────────────────────────────────────────

test("a finding shows severity, field, title, problem, why and the fix", () => {
  assert.match(PANEL, /\{severityLabel\(finding\.severity\)\}/);
  assert.match(PANEL, /\{fieldLabel\(field\)\}/);
  assert.match(PANEL, /\{language\.title\}/);
  assert.match(PANEL, /Problem:/);
  assert.match(PANEL, /\{finding\.message\}/);
  assert.match(PANEL, /Why:/);
  assert.match(PANEL, /\{language\.why\}/);
  assert.match(PANEL, /Suggested fix:/);
  // THE FINDING'S OWN fix, never the bare per-code rule — `findingFix` owns the
  // fallback for an old row.
  assert.match(PANEL, /\{fix\.text\}/);
  assert.match(PANEL, /\{fix\.replacement\}/);
  assert.doesNotMatch(PANEL, /\{language\.fix\}/);
});

test("A MISSING FIX IS EXPLAINED, never left blank and never filled in", () => {
  // `findingFix` is null only when a finding has no suggestion AND its code has
  // no rule. The panel must say so rather than render an empty row a reader
  // takes for a bug — and ONLY then (see the next test).
  assert.match(PANEL, /\{fix \? \(/);
  assert.match(PANEL, /recorded no suggested wording/i);
});

test("WARNINGS ARE VISUALLY DISTINCT from blocking findings", () => {
  // The reported defect: both drew the same neutral box, so severity could only
  // be read off the badge text.
  const card = PANEL.slice(PANEL.indexOf("function FindingCard"));
  // Phase 8: a blocking finding gets the heavy strong border and the strong background
  // (Polaris boxes take no critical tint), a warning the plain one; the badge is critical.
  assert.match(card, /border=\{blocking\s*\n?\s*\?\s*"large-100 strong"\s*\n?\s*:\s*"base"\}/);
  assert.match(card, /background=\{blocking \? "strong" : "subdued"\}/);
  assert.match(card, /tone=\{blocking \? "critical" : "warning"\}/);
});

// ── the fix action points at a control that exists ───────────────────────────

test("EVERY FINDING IS ITS OWN CARD, with its own Edit to the step that owns the field", () => {
  // One card per finding, not one group per field with a shared header.
  assert.match(PANEL, /ordered\.map\(\(finding, index\) => \(\s*<FindingCard/);
  assert.doesNotMatch(PANEL, /group\.findings/);
  // The Edit is a LINK resolved from the shared table — Review has no editor,
  // so a scroll-to-id would land on nothing.
  assert.match(PANEL, /const target = fieldEditTarget\(editBase, field\)/);
  assert.match(PANEL, /<s-button href=\{target\.href\}/); // Phase 8: ButtonLink → s-button href
  assert.doesNotMatch(PANEL, /document\.getElementById/);
  assert.doesNotMatch(PANEL, /fieldsWithoutEditor/);

  // The deep-link anchors still resolve to the controls the editor renders.
  assert.match(EDITOR, /from "@\/lib\/creative\/meta-policy-language"/);
  for (const field of ["primaryText", "headline", "description", "callToAction"]) {
    assert.match(EDITOR, new RegExp(`id=\\{FIELD_IDS\\.${field}\\}`), field);
  }

  assert.doesNotMatch(PAGE, /AdPolicyPanel/, "the creative page no longer mounts the review");
  const REVIEW_PAGE = source(
    "app/app/meta-pipelines/[metaPipelineId]/review/page.tsx",
  );
  assert.match(REVIEW_PAGE, /<AdPolicyPanel/);
  assert.match(REVIEW_PAGE, /editBase=\{base\}/);
  // NO GLOBAL EDIT: the header no longer carries a generic "Edit the ad".
  assert.doesNotMatch(REVIEW_PAGE, /actions=\{/);
  assert.doesNotMatch(REVIEW_PAGE, /Edit the ad/);
  // No Preview/Launch CONTROL inside Review — that is Step 6. The page's one
  // bottom Next link goes to that step; the panel links nowhere near it.
  assert.doesNotMatch(PANEL, /\/preview|\/launch/);
  // A launch ROUTE or a POST — the launch-state loader (`lib/meta-ads/launch-status`)
  // is a read, and is how Review knows the ad is not yet launched.
  assert.doesNotMatch(REVIEW_PAGE, /\/launch["'`/]|method: "POST"/);
});

test("ONE BACK AND ONE NEXT, at the bottom — no other navigation in the content", () => {
  const REVIEW_PAGE = source(
    "app/app/meta-pipelines/[metaPipelineId]/review/page.tsx",
  );
  // Phase 8: the bottom nav is the last inline s-stack holding the Back button (no <nav>),
  // and the Next link is an s-button whose label follows its props.
  const navAt = REVIEW_PAGE.lastIndexOf("<s-stack", REVIEW_PAGE.indexOf("Back: Ad images"));
  const nav = REVIEW_PAGE.slice(navAt);
  assert.match(nav, /href=\{`\$\{base\}\/ad-images`\}[\s\S]*Back: Ad images/);
  assert.match(nav, /href=\{`\$\{base\}\/preview`\}>\s*Next: Preview &amp; launch/);
  // The nav is the last thing on the page, after the summaries.
  assert.ok(navAt > 0 && REVIEW_PAGE.indexOf("<AdStateSummary") < navAt);
  // The summaries are a summary, not a second menu.
  const SUMMARY = source("components/campaigns/review/AdStateSummary.tsx");
  assert.doesNotMatch(SUMMARY, /ButtonLink|href=/);
  assert.doesNotMatch(REVIEW_PAGE, /<AdStateSummary[^>]*base=/);
});

test("READY FOR PREVIEW and a blocking outcome are stated before the findings", () => {
  const ready = PANEL.indexOf("Ready for preview");
  const blocked = PANEL.indexOf("Not ready for preview");
  const list = PANEL.indexOf("ordered.map(");
  assert.ok(ready > 0 && blocked > 0 && ready < list && blocked < list);
  assert.match(PANEL, /summary\.blocking > 0 \? \(\s*<s-banner tone="critical"/); // Phase 8: Alert danger → s-banner critical
});

test("a card reads Severity → Field → Problem → Why → Suggested fix → Edit", () => {
  const card = PANEL.slice(PANEL.indexOf("function FindingCard"));
  const order = [
    "severityLabel(finding.severity)",
    "fieldLabel(field)",
    "Problem:",
    "Why:",
    "Suggested fix:",
    "<s-button href={target.href}", // Phase 8: ButtonLink → s-button
  ].map((marker) => card.indexOf(marker));
  for (const [i, at] of order.entries()) assert.ok(at > 0, `marker ${i} missing`);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test("the edit action is not offered on a launched ad", () => {
  assert.match(PANEL, /target && !locked/);
});

// ── the three things that must not change ────────────────────────────────────

test("RE-CHECK IS STILL EXPLICIT, and nothing reviews on mount", () => {
  assert.doesNotMatch(PANEL, /useEffect/);
  assert.match(PANEL, /onClick=\{run\}/);
  assert.match(PANEL, /Run review/);
  assert.match(PANEL, /Re-check/);
  assert.match(PANEL, /method: "POST"/);
});

test("NOTHING HERE REWRITES THE MERCHANT'S COPY", () => {
  assert.doesNotMatch(PANEL, /Fix (it|this) for me/i);
  assert.doesNotMatch(PANEL, /\bsetPrimaryText\b|\bsetHeadline\b|\bsetDescription\b/);
  assert.doesNotMatch(PANEL, /method: "PUT"/);
  assert.match(PANEL, /never rewrites your copy/i);
});

test("THE PANEL NEVER CLAIMS META APPROVED OR REJECTED THE AD", () => {
  for (const claim of [
    /Meta (has )?(accepted|approved|rejected|refused)/i,
    /Meta violation/i,
  ]) {
    assert.doesNotMatch(PANEL, claim, `the panel must not say ${claim}`);
  }
  // And it says which review this is, rather than leaving it to be assumed.
  assert.match(PANEL, /not an approval from Meta/i);
  assert.match(PANEL, /Meta reviews an ad after it is submitted/i);
});

test("a clean review reaches a stated READY FOR PREVIEW state", () => {
  assert.match(PANEL, /summary\.readyForPreview/);
  assert.match(PANEL, /Ready for preview/);
});

test("a stale review lists no findings from the text it no longer describes", () => {
  assert.match(PANEL, /summary\.status !== "not_checked" && review\.findings\.length > 0/);
});
