import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  AdSetSuggestionParseError,
  buildAdSetSuggestionPrompt,
  checkAdSetSuggestion,
  describeSuggestionBasis,
  parseAdSetSuggestion,
  type AdSetSuggestionContext,
} from "./ad-set-suggestion";
import { defaultAdSetPlan } from "./ad-set-plan";

// ─────────────────────────────────────────────────────────────────────────────
// AN AD SET THE MODEL PROPOSES — and the two properties that make it safe.
//
//   · IT CANNOT WRITE. Not "does not" — cannot: the route holds no writer and
//     no transport, and the only path into the ad set is the merchant's own
//     PUT. Asserted by scanning the route rather than by reading it once.
//   · IT IS CHECKED THE WAY A TYPED AD SET IS CHECKED. A model that proposes
//     ages 13–17 produces a REFUSED suggestion carrying the reason, not one the
//     merchant applies and the launch then rejects.
// ─────────────────────────────────────────────────────────────────────────────

const CONTEXT: AdSetSuggestionContext = {
  niche: "hand-thrown stoneware tableware",
  promptBlock: "Products: mugs, bowls, serving platters. Prices ₹800–₹4,000.",
  targetAudience: "home cooks who host",
  marketNames: ["India"],
  objective: "website_traffic",
};

const GOOD = {
  ageMin: 28,
  ageMax: 55,
  genders: "all",
  placements: { mode: "advantage" },
  reasons: {
    age: "The catalogue is mid-priced tableware, which suits established households.",
    genders: "Nothing in the catalogue is addressed to one gender.",
    placements: "Nothing here argues for narrowing, so Meta should place it.",
  },
};

// ── the prompt ──────────────────────────────────────────────────────────────

test("THE PROMPT NEVER ASKS FOR A MARKET, AND SAYS SO", () => {
  // Which countries a business sells to is a fact about that business —
  // shipping, fulfilment, language, law — and a crawl of its pages is no
  // evidence of it. A proposed market is a proposal to spend a merchant's
  // budget in a country they may not serve.
  const prompt = buildAdSetSuggestionPrompt(CONTEXT);
  assert.match(prompt, /DO NOT propose countries, cities, interests or a budget/);
  // The merchant's own markets go IN as context.
  assert.match(prompt, /Markets the merchant already chose: India/);
});

test("the prompt forbids exactly what the validator refuses", () => {
  // A model set up to produce values the app then throws away is a model being
  // paid for twice.
  const prompt = buildAdSetSuggestionPrompt(CONTEXT);
  assert.match(prompt, /Never propose under 18/);
  assert.match(prompt, /65 means "65 and over"/);
  assert.match(prompt, /every platform you list must also have at least one/);
});

test("the prompt refuses invented evidence, and carries the real evidence", () => {
  const prompt = buildAdSetSuggestionPrompt(CONTEXT);
  assert.match(prompt, /Never cite a statistic, a benchmark or an industry average/);
  assert.match(prompt, /hand-thrown stoneware tableware/);
  assert.match(prompt, /home cooks who host/);
});

test("a site with no stated audience says so rather than leaving a gap", () => {
  const prompt = buildAdSetSuggestionPrompt({ ...CONTEXT, targetAudience: null });
  assert.match(prompt, /The site does not state who it is for/);
});

// ── the parser: validated, never coerced ────────────────────────────────────

test("a well-formed reply parses into a proposal", () => {
  const parsed = parseAdSetSuggestion(GOOD);
  assert.equal(parsed.ageMin, 28);
  assert.equal(parsed.genders, "all");
  assert.deepEqual(parsed.placements, { mode: "advantage" });
  assert.match(parsed.reasons.age, /mid-priced/);
});

test("A MISSING FIELD IS A REFUSAL, never a default quietly filled in", () => {
  // A proposal a merchant is about to apply to their own spend must be the
  // model's, not half the model's and half ours.
  for (const broken of [
    null,
    "not an object",
    { ...GOOD, ageMin: undefined },
    { ...GOOD, ageMin: 28.5 },
    { ...GOOD, genders: "everyone" },
    { ...GOOD, reasons: undefined },
    { ...GOOD, reasons: { ...GOOD.reasons, age: "" } },
    { ...GOOD, reasons: { ...GOOD.reasons, placements: 7 } },
  ]) {
    assert.throws(() => parseAdSetSuggestion(broken), AdSetSuggestionParseError);
  }
});

test("an unrecognised placement value is DROPPED, not forwarded to Meta", () => {
  // Meta renames positions, and an unknown string on the wire is a rejection
  // mid-launch. The drop is then reported by the validator, because it leaves
  // the platform with no positions.
  const parsed = parseAdSetSuggestion({
    ...GOOD,
    placements: {
      mode: "manual",
      publisherPlatforms: ["instagram", "tiktok"],
      instagramPositions: ["stream", "hologram"],
    },
  });
  assert.deepEqual(parsed.placements.publisherPlatforms, ["instagram"]);
  assert.deepEqual(parsed.placements.instagramPositions, ["stream"]);
});

test("a manual proposal that loses every position is refused by the check", () => {
  const parsed = parseAdSetSuggestion({
    ...GOOD,
    placements: {
      mode: "manual",
      publisherPlatforms: ["instagram"],
      instagramPositions: ["hologram"],
    },
  });
  const problems = checkAdSetSuggestion(parsed, defaultAdSetPlan(2356));
  assert.ok(problems.some((problem) => /at least one placement for Instagram/.test(problem)));
});

// ── the proposal is checked like a typed one ────────────────────────────────

test("A PROPOSAL IS VALIDATED BY THE SAME FUNCTION AS A TYPED AD SET", () => {
  const under18 = parseAdSetSuggestion({ ...GOOD, ageMin: 13 });
  const problems = checkAdSetSuggestion(under18, defaultAdSetPlan(2356));
  assert.ok(problems.some((problem) => /youngest age this app will target is 18/.test(problem)));
});

test("the check judges the ad set the merchant would END UP with", () => {
  // Validating the proposal against a blank plan would report "choose a
  // country" about a choice the model was never asked to make.
  const parsed = parseAdSetSuggestion(GOOD);
  assert.deepEqual(checkAdSetSuggestion(parsed, defaultAdSetPlan(2356)), []);
  // With no market on the CURRENT plan, the missing country is reported — it is
  // a real problem with the ad set that would result.
  const noMarket = checkAdSetSuggestion(parsed, defaultAdSetPlan(null));
  assert.ok(noMarket.some((problem) => /at least one country/.test(problem)));
});

test("a proposal is never repaired to make it applicable", () => {
  const source = readFileSync(
    join(import.meta.dirname, "ad-set-suggestion.ts"),
    "utf8",
  );
  assert.doesNotMatch(source, /clamp|Math\.max\(18|repair/i);
});

// ── the basis line ──────────────────────────────────────────────────────────

test("THE BASIS NAMES WHAT IT CAME FROM, and denies what it did not", () => {
  // ✨ derived is only honest when something really was derived. No campaign
  // from this business has run, so the sentence says so outright rather than
  // letting a merchant read delivery evidence into it.
  const basis = describeSuggestionBasis(CONTEXT);
  assert.match(basis, /hand-thrown stoneware tableware/);
  assert.match(basis, /who the site says it is for/);
  assert.match(basis, /Nothing was measured from ad delivery/);

  const thin = describeSuggestionBasis({ ...CONTEXT, targetAudience: null });
  assert.doesNotMatch(thin, /who the site says it is for/);
});

// ── the route cannot write, structurally ────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

const SUGGEST = source(
  "app/api/meta-pipelines/[metaPipelineId]/ad-set/suggest/route.ts", // Phase 8: re-pointed (S3)
);

test("THE SUGGEST ROUTE IMPORTS NO WRITER AND NO TRANSPORT", () => {
  // Not "does not write" — CANNOT. The only write path into an ad set is the
  // merchant's own PUT, so a suggestion they never confirmed cannot launch.
  assert.doesNotMatch(SUGGEST, /upsertMetaAdSetPlan|updateMetaPipeline|setMetaCreative/);
  assert.doesNotMatch(SUGGEST, /meta-ads\/api|createMetaObject|setMetaObjectStatus/);
  assert.doesNotMatch(SUGGEST, /advanceMetaPipelineStage|recordMeta/);
});

test("it refuses BEFORE it spends when there is nothing to derive from", () => {
  const storeGate = SUGGEST.indexOf("loadStoreContext");
  const call = SUGGEST.indexOf("callAnthropicJson");
  assert.ok(storeGate > 0 && call > storeGate, "the crawl gate must precede the call");
  assert.match(SUGGEST, /has not read this business's website yet/);
});

test("it is a POST, because it spends", () => {
  // A GET that spends is the thing §3.6.5 forbids, and a page load must never
  // be able to trigger a metered model call.
  assert.match(SUGGEST, /export async function POST/);
  assert.doesNotMatch(SUGGEST, /export async function GET/);
});

test("it authorizes first and scopes every read by workspace", () => {
  // Phase 8: `assertWorkspaceAccess` is `requireWorkspace(request)` (S3); the CALL must
  // precede the pipeline read's call (imports no longer decide the order).
  const auth = SUGGEST.indexOf("await requireWorkspace(request)");
  assert.ok(auth > 0);
  assert.ok(auth < SUGGEST.indexOf("await findMetaPipeline("));
  assert.match(SUGGEST, /findMetaPipeline\(id, metaPipelineId\)/);
  assert.match(SUGGEST, /findMetaAdSetPlan\(id, metaPipelineId\)/);
  assert.match(SUGGEST, /loadStoreContext\(id\)/);
  // The metered call is charged to THIS workspace.
  assert.match(SUGGEST, /workspaceId: id/);
});

test("a suggestion for a LAUNCHED ad set is refused rather than paid for", () => {
  assert.match(SUGGEST, /metaBuildLock\(/);
  const gate = SUGGEST.indexOf("metaBuildLock(");
  assert.ok(gate < SUGGEST.indexOf("await callAnthropicJson("));
});

// ── the editor needs two presses ────────────────────────────────────────────

test("THE EDITOR APPLIES A SUGGESTION ONLY ON AN EXPLICIT PRESS, AND STILL DOES NOT SAVE", () => {
  const editor = source("components/campaigns/adset/AdSetWorkspace.tsx");

  // Fetching a suggestion sets suggestion state and NOTHING else — it does not
  // touch the form.
  const suggestFn = editor.slice(editor.indexOf("async function suggest()"));
  const suggestBody = suggestFn.slice(0, suggestFn.indexOf("function applySuggestion"));
  for (const setter of ["setAgeMin(", "setAgeMax(", "setGenders(", "setPlacements("]) {
    assert.doesNotMatch(suggestBody, new RegExp(escapeRegExp(setter)), setter);
  }

  // Apply fills the form and STOPS. Saving is a second, separate press.
  const applyFn = editor.slice(editor.indexOf("function applySuggestion()"));
  const applyBody = applyFn.slice(0, applyFn.indexOf("const manual ="));
  assert.match(applyBody, /setAgeMin\(/);
  assert.match(applyBody, /setPlacements\(/);
  assert.doesNotMatch(applyBody, /save\(\)|fetch\(/);

  // And Save is the ordinary PUT the merchant's own edits go through.
  assert.match(editor, /method: "PUT"/);
});

test("the editor re-derives no verdict of its own", () => {
  const editor = source("components/campaigns/adset/AdSetWorkspace.tsx");
  assert.doesNotMatch(editor, /validateAdSetPlan|isSendableAdSetPlan|validatePlacements/);
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
