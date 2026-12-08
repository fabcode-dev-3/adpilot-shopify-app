import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { GLOSSARY, type GlossaryId } from "./glossary";

test("every term has a meaning and an example, in plain length", () => {
  for (const [id, e] of Object.entries(GLOSSARY)) {
    assert.ok(e.term.length > 2, id);
    assert.ok(e.meaning.length >= 25 && e.meaning.length <= 260, `${id} meaning length ${e.meaning.length}`);
    assert.ok(e.example.length >= 15 && e.example.length <= 200, `${id} example length ${e.example.length}`);
  }
});

test("examples carry no currency symbol, and no claim about the merchant's own account", () => {
  for (const [id, e] of Object.entries(GLOSSARY)) {
    assert.doesNotMatch(`${e.meaning} ${e.example}`, /[₹$€£]/, id);
    assert.doesNotMatch(e.meaning, /\byour (account|campaign) (is|has)\b/i, id);
  }
});

test("the terms the product shows beginners are all explained", () => {
  const needed: GlossaryId[] = [
    "search_campaign", "bid_cap", "roas", "target_roas", "cpa", "cpc", "ctr", "impressions", "daily_budget",
    "negative_keyword", "match_type", "pixel", "advantage_audience", "reach", "frequency",
  ];
  for (const id of needed) assert.ok(GLOSSARY[id], id);
});

test("the info tip is a button that opens on press, not hover, and is wired into the screens", () => {
  // Phase 7: the SaaS `InfoTip` is `components/polaris/GlossaryTip.tsx`: an `s-button` that
  // toggles an `s-popover` on press (`command="--toggle"`), never on hover. Polaris' popover
  // closes on Escape itself, so there is no hand-written Escape handler left to scan for.
  const tip = readFileSync("components/polaris/GlossaryTip.tsx", "utf8");
  assert.match(tip, /<s-button[\s\S]*?commandFor=\{id\}[\s\S]*?command="--toggle"/);
  assert.doesNotMatch(tip, /onMouseEnter|onMouseOver|interestFor/);
  assert.match(tip, /<s-popover id=\{id\}/);
  for (const file of [
    "components/campaigns/keywords/KeywordResearchPanel.tsx",
    "components/campaigns/CreateCampaignWizard.tsx",
    "components/campaigns/stats/StatsWorkspace.tsx",
    "components/campaigns/meta-stats/MetaStatsSections.tsx",
    "components/campaigns/ReportTable.tsx",
    "components/campaigns/adset/AdSetWorkspace.tsx",
  ]) {
    // Phase 7: `<InfoTip term=` → `<GlossaryTip term=` (components/polaris/GlossaryTip.tsx).
    assert.match(readFileSync(file, "utf8"), /<GlossaryTip term=/, file);
  }
});

test("the info card is portaled, so it is never a <p>/<div> inside a <p>", () => {
  // Phase 7: Polaris renders `s-popover` in the top layer (above an open modal too), which is
  // what the SaaS portal and its `closest("dialog")` lookup achieved. The card is a sibling of
  // the button — after it, never inside it — and not inside a paragraph.
  const tip = readFileSync("components/polaris/GlossaryTip.tsx", "utf8");
  assert.ok(tip.indexOf("<s-popover") > tip.indexOf("<s-button"), "the card follows the button");
  assert.match(tip, /\/>\s*<s-popover/, "the button is closed before the card opens");
  assert.doesNotMatch(tip, /<s-paragraph>[\s\S]*<s-popover/);
});

test("the campaign type boxes carry the info icon right after the name, never a button inside a button", () => {
  const wizard = readFileSync("components/campaigns/CreateCampaignWizard.tsx", "utf8");
  const box = wizard.slice(wizard.indexOf("function TypeOption"));
  // Phase 7 (changed 2026-12-07 at the user's request): the WHOLE card is the one control —
  // an `s-clickable` holding the name (and the rest of the card) — and the `GlossaryTip`
  // (SaaS `InfoTip`) sits right after it, outside it, so it is never a button in a button.
  assert.match(box, /<GlossaryTip term=\{info\}/);
  const control = box.slice(box.indexOf("<s-clickable onClick={onSelect}"), box.indexOf("</s-clickable>"));
  assert.ok(control.length > 0, "the card's control is an s-clickable that selects the type");
  assert.match(control, /\{capability\.label\}/, "the name is inside the control");
  assert.doesNotMatch(control, /<GlossaryTip|<s-button/, "no button nested in the control");
  assert.doesNotMatch(box, /<s-button|<button/, "no second button in the card");
  assert.ok(box.indexOf("</s-clickable>") < box.indexOf("<GlossaryTip"), "the icon sits after the control, outside it");
  assert.doesNotMatch(wizard, /Not sure which to pick\? Tap the i/, "the separate row is gone");
});
