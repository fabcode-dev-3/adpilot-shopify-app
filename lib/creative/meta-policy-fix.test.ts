import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import {
  reviewMetaCreative,
  type MetaCreativeUnderReview,
  type MetaPolicyFinding,
} from "./meta-policy";
import { mergeReview, parseMetaReviewReply } from "./meta-policy-review";
import { suggestFixes, type FixContext } from "./meta-policy-fix";
import { findingFix, findingLanguage } from "./meta-policy-language";
import { checkAdMedia } from "../meta-ads/ad-media";
import { describeCreativeProblem, validateCreative } from "../meta-ads/ad-creative";
import type { CtaType } from "./concepts";
import { readSourceText } from "../testing/source-scan";

// ─────────────────────────────────────────────────────────────────────────────
// PER-FINDING FIXES.
//
// The property that decides whether this is worth having: a suggested
// replacement, pasted into the ad and re-checked, CLEARS what it was offered for
// and adds nothing — and nothing in a suggestion names an offer, product, price
// or policy the store's own facts do not.
// ─────────────────────────────────────────────────────────────────────────────

const FACTS = {
  product: [
    "Clayfield sells hand-thrown stoneware tableware.",
    "Ridged mug is listed at 1200 in the site's own currency.",
  ],
  policy: [] as string[],
};

function creative(overrides: Partial<MetaCreativeUnderReview> = {}): MetaCreativeUnderReview {
  return {
    primaryText: "Hand-thrown stoneware, fired in Devon.",
    headline: "Stoneware mugs",
    description: "Made to order.",
    callToAction: "SHOP_NOW",
    linkUrl: "https://clayfield.com/mugs",
    ...overrides,
  };
}

function context(ad: MetaCreativeUnderReview, overrides: Partial<FixContext> = {}): FixContext {
  return {
    creative: ad,
    facts: FACTS,
    storeName: "Clayfield",
    mediaWarnings: [],
    suggestedRatio: "1:1",
    ...overrides,
  };
}

/** The route's deterministic half, sendability included. */
function review(ad: MetaCreativeUnderReview): MetaPolicyFinding[] {
  const sendability = validateCreative({
    ...ad,
    callToAction: ad.callToAction as CtaType,
    imageHash: undefined,
  });
  return reviewMetaCreative({
    creative: ad,
    facts: FACTS,
    sendabilityProblems: sendability.problems.map(describeCreativeProblem),
  });
}

function fixed(ad: MetaCreativeUnderReview): MetaPolicyFinding[] {
  return suggestFixes(review(ad), context(ad));
}

function apply(ad: MetaCreativeUnderReview, finding: MetaPolicyFinding): MetaCreativeUnderReview {
  assert.ok(finding.replacement, `${finding.code} on ${finding.field} offered no replacement`);
  return { ...ad, [finding.field]: finding.replacement };
}

function countOf(findings: readonly MetaPolicyFinding[], field: string, code: string): number {
  return findings.filter((f) => f.field === field && f.code === code).length;
}

/** Applying the replacement and re-checking has fewer of it and nothing new. */
function assertClears(ad: MetaCreativeUnderReview, finding: MetaPolicyFinding): void {
  const before = review(ad);
  const after = review(apply(ad, finding));
  assert.ok(
    countOf(after, finding.field, finding.code) < countOf(before, finding.field, finding.code),
    `${finding.code} on ${finding.field} was not cleared by its own replacement`,
  );
  for (const next of after) {
    assert.ok(
      countOf(after, next.field, next.code) <= countOf(before, next.field, next.code),
      `applying the fix for ${finding.code} introduced ${next.code} on ${next.field}`,
    );
  }
}

// ── 1. business / product mismatch ──────────────────────────────────────────

test("a model note about a PRODUCT MISMATCH keeps a replacement built from the facts", () => {
  const ad = creative({ headline: "Running shoes for every runner" });
  const verdict = mergeReview([], {
    summary: "The ad does not describe this business.",
    notes: [
      {
        field: "headline",
        message: "The headline talks about running shoes, but this shop sells stoneware tableware.",
        replacement: "Hand-thrown stoneware mugs",
      },
    ],
  });
  const [finding] = suggestFixes(verdict.findings, context(ad));

  assert.equal(finding.code, "reviewer_note");
  assert.equal(finding.severity, "warn", "a model note never becomes a block");
  assert.equal(finding.replacement, "Hand-thrown stoneware mugs");
  assert.match(finding.suggestion ?? "", /adds nothing your site does not state/);
  // And the replacement really is clean under the deterministic review.
  assert.deepEqual(
    review({ ...ad, headline: finding.replacement as string }).filter((f) => f.field === "headline"),
    [],
  );
});

test("a replacement that INVENTS a product is dropped for a grounded instruction", () => {
  const ad = creative({ headline: "Running shoes for every runner" });
  const verdict = mergeReview([], {
    summary: "Mismatch.",
    notes: [
      {
        field: "headline",
        message: "The headline describes a product this shop does not sell.",
        // "candles" is nowhere in the ad, the facts or the store name.
        replacement: "Scented soy candles",
      },
    ],
  });
  const [finding] = suggestFixes(verdict.findings, context(ad));

  assert.equal(finding.replacement, null, "an invented product must never be offered as copy");
  const suggestion = finding.suggestion ?? "";
  // The instruction names the business and QUOTES what the site says…
  assert.match(suggestion, /Clayfield/);
  assert.match(suggestion, /"Clayfield sells hand-thrown stoneware tableware"/);
  assert.match(suggestion, /clayfield\.com/);
  // …and repeats neither the invented product nor any new claim.
  assert.doesNotMatch(suggestion, /candle/i);
});

test("a replacement with an UNSUPPORTED figure or promise is dropped", () => {
  const ad = creative({ headline: "Running shoes for every runner" });
  for (const bad of ["Stoneware mugs 50% off", "Stoneware mugs with free shipping"]) {
    const verdict = mergeReview([], {
      summary: "Mismatch.",
      notes: [{ field: "headline", message: "Not this business.", replacement: bad }],
    });
    const [finding] = suggestFixes(verdict.findings, context(ad));
    assert.equal(finding.replacement, null, `"${bad}" must not survive verification`);
    assert.ok((finding.suggestion ?? "").length > 0);
  }
});

test("with NO store facts, the instruction says so rather than writing copy", () => {
  const ad = creative({ headline: "Running shoes for every runner" });
  const verdict = mergeReview([], {
    summary: "Mismatch.",
    notes: [{ field: "headline", message: "Not this business.", replacement: null }],
  });
  const [finding] = suggestFixes(
    verdict.findings,
    context(ad, { facts: { product: [], policy: [] }, storeName: null }),
  );
  assert.equal(finding.replacement, null);
  assert.match(finding.suggestion ?? "", /no product details from your site/);
  assert.match(finding.suggestion ?? "", /clayfield\.com/);
});

// ── 2. destination mismatch ─────────────────────────────────────────────────

test("a DESTINATION MISMATCH is fixed by naming where the button actually goes", () => {
  const ad = creative({ primaryText: "Hand-thrown stoneware. Visit othershop.com today." });
  const finding = fixed(ad).find((f) => f.code === "destination_mismatch");
  assert.ok(finding, "the destination check must fire on this fixture");
  assert.equal(finding.replacement, "Hand-thrown stoneware. Visit clayfield.com today.");
  assert.match(finding.suggestion ?? "", /clayfield\.com, which is where the button actually goes/);
  assertClears(ad, finding);
});

// ── 3. an actionable fix is always rendered ─────────────────────────────────

const MESSY = creative({
  primaryText: "The best, guaranteed. Visit othershop.com!!!",
  headline: "BUY THESE MUGS RIGHT NOW",
  description: "Before and after, 40% more durable.",
  callToAction: "BOOK_NOW",
});

test("EVERY finding gets a non-empty suggestion — the empty state is never reached", () => {
  const findings = fixed(MESSY);
  assert.ok(findings.length >= 6, "the fixture must exercise most codes");
  for (const finding of findings) {
    assert.ok((finding.suggestion ?? "").trim().length > 0, `${finding.code} got no suggestion`);
    const fix = findingFix(finding);
    assert.ok(fix, `${finding.code} on ${finding.field} would render the empty placeholder`);
    // THE FINDING'S OWN fix is what is shown — never the generic per-code rule.
    assert.equal(fix.text, finding.suggestion, `${finding.code} rendered a generic fix`);
  }
});

test("a media finding gets an ACTIONABLE image instruction, never copy", () => {
  const warnings = checkAdMedia(
    {
      status: "attached",
      aspectRatio: "1:1",
      width: 1080,
      height: 1080,
      contentType: "image/jpeg",
      byteSize: 200_000,
      metaImageHash: "abc",
    },
    { mode: "manual", publisherPlatforms: ["instagram"], instagramPositions: ["story"] } as never,
  ).warnings;
  const findings = reviewMetaCreative({
    creative: creative(),
    facts: FACTS,
    mediaWarnings: warnings.map((w) => w.message),
  });
  const media = suggestFixes(findings, context(creative(), { mediaWarnings: warnings, suggestedRatio: "9:16" }))
    .filter((f) => f.field === "media");

  assert.ok(media.length > 0, "the square-in-Stories fixture must produce a media finding");
  for (const finding of media) {
    assert.equal(finding.code, "media_check", "media is no longer stored as the reviewer's note");
    assert.equal(finding.severity, "warn", "a media finding never blocks (D61)");
    assert.equal(finding.replacement, null, "an image is not fixed with copy");
    assert.match(finding.suggestion ?? "", /Ad images/);
    assert.match(finding.suggestion ?? "", /9:16/);
  }
});

test("an OLD row with no suggestion still renders its per-code rule", () => {
  // Written before per-finding fixes existed: no suggestion, no replacement.
  for (const code of ["unsupported_specific", "cta_mismatch", "reviewer_note", "media_check"]) {
    const fix = findingFix({ code, field: "headline" });
    assert.ok(fix && fix.text.length > 0, code);
    assert.equal(fix.replacement, null);
  }
  // A legacy image warning (stored as reviewer_note on media) reads as an image check.
  assert.equal(findingLanguage("reviewer_note", "media").title, findingLanguage("media_check").title);
  // And the one code with no rule really does fall through to the placeholder.
  assert.equal(findingFix({ code: "not_sendable", field: "headline" }), null);
});

test("the button's replacement is shown as the LABEL a merchant picks", () => {
  const fix = findingFix({
    code: "cta_mismatch",
    field: "callToAction",
    suggestion: "Change the button.",
    replacement: "BOOK_NOW",
  });
  assert.equal(fix?.replacement, "Book Now");
});

// ── 4. applying the fix and re-checking clears it ───────────────────────────

const CLEARABLE: { name: string; ad: MetaCreativeUnderReview; code: string }[] = [
  { name: "shouting", ad: creative({ headline: "BUY THESE MUGS RIGHT NOW" }), code: "excessive_caps" },
  { name: "punctuation", ad: creative({ primaryText: "Hand-thrown stoneware!!! Fired in Devon!!" }), code: "excessive_punctuation" },
  { name: "destination", ad: creative({ description: "See othershop.com." }), code: "destination_mismatch" },
  { name: "unsupported figure", ad: creative({ primaryText: "Hand-thrown stoneware, 40% more durable." }), code: "unsupported_specific" },
  { name: "prohibited claim", ad: creative({ primaryText: "Hand-thrown stoneware, guaranteed." }), code: "prohibited_claim" },
  { name: "affiliation", ad: creative({ primaryText: "Hand-thrown stoneware. Official Amazon partner." }), code: "claimed_affiliation" },
  { name: "button mismatch", ad: creative({ primaryText: "Book a consultation for your kitchen.", headline: "Stoneware", description: "Fired in Devon.", callToAction: "SHOP_NOW" }), code: "cta_mismatch" },
  { name: "blank headline", ad: creative({ headline: "" }), code: "not_sendable" },
];

for (const { name, ad, code } of CLEARABLE) {
  test(`APPLY + RE-CHECK CLEARS IT — ${name}`, () => {
    const finding = fixed(ad).find((f) => f.code === code);
    assert.ok(finding, `${code} must fire on the ${name} fixture`);
    assertClears(ad, finding);
  });
}

test("the CTA fix names a button that ASKS for what the copy asks, not Learn More", () => {
  const ad = creative({
    primaryText: "Book a consultation for your kitchen.",
    headline: "Stoneware",
    // Not "Made to order" — "order" is buying language, and the check then
    // (correctly) sees the copy asking for both.
    description: "Fired in Devon.",
    callToAction: "SHOP_NOW",
  });
  const finding = fixed(ad).find((f) => f.code === "cta_mismatch");
  assert.ok(finding?.replacement);
  assert.notEqual(finding.replacement, "LEARN_MORE");
  assert.match(finding.suggestion ?? "", /Change the button to "/);
});

// ── what must not change ────────────────────────────────────────────────────

test("suggestFixes changes NO severity, count, field, code, phrase or message", () => {
  const before = review(MESSY);
  const after = suggestFixes(before, context(MESSY));
  assert.equal(after.length, before.length);
  after.forEach((finding, i) => {
    const { suggestion: _s, replacement: _r, ...rest } = finding;
    void _s;
    void _r;
    assert.deepEqual(rest, before[i]);
  });
});

test("NO INTERNAL REVIEWER WORDING in anything a merchant reads", () => {
  const codes = [
    "prohibited_claim", "unsupported_specific", "unsupported_policy_claim", "before_after",
    "claimed_affiliation", "excessive_caps", "excessive_punctuation", "cta_mismatch",
    "destination_mismatch", "not_sendable", "reviewer_note", "media_check",
  ];
  for (const code of codes) {
    const language = findingLanguage(code);
    for (const text of [language.title, language.why, language.fix ?? ""]) {
      assert.doesNotMatch(text, /reviewer|written review/i, code);
    }
  }
  for (const finding of fixed(MESSY)) {
    assert.doesNotMatch(finding.suggestion ?? "", /reviewer|written review/i, finding.code);
  }
});

test("the model's replacement is parsed, carried as UNTRUSTED, and optional", () => {
  const reply = parseMetaReviewReply({
    summary: "One note.",
    notes: [
      { field: "headline", message: "Mismatch.", replacement: "  Stoneware mugs  " },
      { field: "description", message: "Vague." },
      { field: "primaryText", message: "Vague.", replacement: 42 },
    ],
  });
  assert.equal(reply.notes[0].replacement, "Stoneware mugs");
  assert.equal(reply.notes[1].replacement, null);
  assert.equal(reply.notes[2].replacement, null, "a non-string replacement is simply absent");
  const merged = mergeReview([], reply);
  assert.equal(merged.findings[0].replacement, "Stoneware mugs");
  assert.equal(merged.blockingCount, 0, "a replacement changes nothing about severity");
});

// ── the module boundary ─────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function source(rel: string): string {
  return readSourceText(join(REPO_ROOT, rel))
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

test("THE FIX MODULE IS PURE and writes nothing", () => {
  const text = source("lib/creative/meta-policy-fix.ts");
  for (const forbidden of [/\bfetch\(/, /process\.env/, /new Date\(/, /console\./, /from ["'][^"']*db\//]) {
    assert.doesNotMatch(text, forbidden, String(forbidden));
  }
  assert.doesNotMatch(text, /setMetaCreative|setMetaAdCreative|saveMetaAdPolicy/);
});

test("the route attaches fixes AFTER the status is derived, from the same facts", () => {
  const route = source(
    "app/api/meta-pipelines/[metaPipelineId]/ad/policy-review/route.ts",
  );
  const status = route.indexOf("deriveStatus(verdict");
  const fixes = route.indexOf("suggestFixes(verdict.findings");
  const save = route.indexOf("await saveMetaAdPolicy(");
  assert.ok(status > 0 && fixes > status && save > fixes);
  assert.match(route, /findings,\n\s*\/\/ THE FINGERPRINT|findings,\s*\n/);
  assert.match(route, /facts,\n\s*storeName:/);
});

test("a removal does not leave a stranded word behind (\"The best,\" → not \"The,\")", () => {
  const ad = creative({ primaryText: "The best, hand-thrown in Devon." });
  const finding = fixed(ad).find((f) => f.code === "prohibited_claim");
  assert.ok(finding?.replacement);
  assert.doesNotMatch(finding.replacement, /^The[,.]/);
  assert.equal(finding.replacement, "Hand-thrown in Devon.");
  assertClears(ad, finding);
});
