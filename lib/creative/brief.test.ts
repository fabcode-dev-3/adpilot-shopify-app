import { test } from "node:test";
import assert from "node:assert/strict";

import {
  briefProblems,
  isSendableBrief,
  buildCopyPrompt,
  buildImagePrompt,
  briefFingerprint,
  MIN_VARIANTS,
  MAX_VARIANTS,
  DEFAULT_VARIANTS,
  type CreativeBriefInput,
} from "./brief";
import {
  CONCEPT_DIRECTIVES,
  COPY_DIRECTIVES,
  CREATIVE_STYLES,
} from "./concepts";
import {
  RECOMMENDED_PRIMARY_TEXT_CHARS,
  RECOMMENDED_HEADLINE_CHARS,
} from "../meta-ads/ad-creative";
import { CARD_HEADLINE_MAX, CARD_DESCRIPTION_MAX } from "../meta-ads/ad-format";

// ─────────────────────────────────────────────────────────────────────────────
// THE BRIEF. Pure — no I/O, no clock, no provider.
//
// Two properties matter most:
//
//   1. IT REFUSES RATHER THAN INVENTING A SUBJECT. There is no crawl layer in
//      this project yet, so the caller supplies the facts — and a brief with
//      nothing to write about is a refusal, not a prompt that lets the model
//      decide what the business sells.
//   2. THE VOCABULARY IS IMPORTED, NEVER RESTATED (D10). The prompts must
//      contain the shared directives themselves, so there is no second copy to
//      drift.
// ─────────────────────────────────────────────────────────────────────────────

const WORKSPACE = "11111111-2222-4333-8444-555555555555";

function brief(overrides: Partial<CreativeBriefInput> = {}): CreativeBriefInput {
  return {
    workspaceId: WORKSPACE,
    businessName: "Pixelfex",
    landingPageUrl: "https://example.com/wall-art",
    facts: { product: ["Handmade framed wall art"], policy: ["30-day returns"] },
    subject: "Framed wall art",
    concept: "gift",
    style: "premium",
    callToAction: "SHOP_NOW",
    placement: "feed_square",
    variantCount: DEFAULT_VARIANTS,
    ...overrides,
  };
}

// ── the refusals ───────────────────────────────────────────────────────────

test("a complete brief is sendable", () => {
  assert.deepEqual(briefProblems(brief()), []);
  assert.equal(isSendableBrief(brief()), true);
});

test("NO SUBJECT AND NO FACTS IS A REFUSAL — the model is not asked to invent one", () => {
  const problems = briefProblems(
    brief({ subject: null, facts: { product: [], policy: ["30-day returns"] } }),
  );
  assert.deepEqual(
    problems.map((p) => p.kind),
    ["no_subject"],
  );
  assert.match(problems[0].message, /will not invent a business for you/);
});

test("EITHER a subject OR a product fact is enough — one source is required, not both", () => {
  assert.equal(
    isSendableBrief(brief({ subject: "Framed wall art", facts: { product: [], policy: [] } })),
    true,
  );
  assert.equal(
    isSendableBrief(brief({ subject: null, facts: { product: ["Framed wall art"], policy: [] } })),
    true,
  );
});

test("a blank subject and blank facts do not count as a subject", () => {
  assert.equal(
    isSendableBrief(brief({ subject: "   ", facts: { product: ["  ", ""], policy: [] } })),
    false,
  );
});

test("an unknown placement, style, concept or CTA is refused rather than defaulted", () => {
  assert.deepEqual(
    briefProblems(brief({ placement: "carousel" })).map((p) => p.kind),
    ["unknown_placement"],
  );
  assert.deepEqual(
    briefProblems(brief({ style: "sarcastic" as never })).map((p) => p.kind),
    ["unknown_style"],
  );
  assert.deepEqual(
    briefProblems(brief({ concept: "sunset_vibes" as never })).map((p) => p.kind),
    ["unknown_concept"],
  );
  assert.deepEqual(
    briefProblems(brief({ callToAction: "MESSAGE_PAGE" as never })).map((p) => p.kind),
    ["unknown_cta"],
  );
});

test("a null concept and a null style are legitimate — neither is required", () => {
  assert.deepEqual(briefProblems(brief({ concept: null, style: null })), []);
});

test("the variant count is bounded at both ends", () => {
  for (const variantCount of [0, -1, MAX_VARIANTS + 1, 2.5]) {
    assert.deepEqual(
      briefProblems(brief({ variantCount })).map((p) => p.kind),
      ["bad_variant_count"],
      `count=${variantCount}`,
    );
  }
  assert.deepEqual(briefProblems(brief({ variantCount: MIN_VARIANTS })), []);
  assert.deepEqual(briefProblems(brief({ variantCount: MAX_VARIANTS })), []);
});

test("EVERY PROBLEM IS REPORTED AT ONCE", () => {
  const problems = briefProblems(
    brief({
      subject: null,
      facts: { product: [], policy: [] },
      placement: "nope",
      variantCount: 99,
    }),
  );
  assert.deepEqual(
    problems.map((p) => p.kind).sort(),
    ["bad_variant_count", "no_subject", "unknown_placement"],
  );
});

// ── the copy prompt ────────────────────────────────────────────────────────

test("THE COPY PROMPT CARRIES THE SHARED DIRECTIVES THEMSELVES (D10)", () => {
  // Not a paraphrase: the actual strings from `concepts.ts`, so there is no
  // second copy of the vocabulary to drift from this one.
  const prompt = buildCopyPrompt(brief());
  assert.ok(prompt.includes(COPY_DIRECTIVES), "COPY_DIRECTIVES must be interpolated verbatim");
  assert.ok(prompt.includes(CONCEPT_DIRECTIVES.gift), "the concept directive must be verbatim");
  const premium = CREATIVE_STYLES.find((s) => s.value === "premium");
  assert.ok(premium && prompt.includes(premium.label));
});

test("the prompt states the facts as the ONLY facts, and lists them", () => {
  const prompt = buildCopyPrompt(brief());
  assert.match(prompt, /these are the only facts you have/i);
  assert.match(prompt, /- Handmade framed wall art/);
  assert.match(prompt, /PUBLISHED POLICIES YOU MAY REFERENCE:/);
  assert.match(prompt, /- 30-day returns/);
});

test("THE PROMPT FORBIDS EXACTLY WHAT `grounding.ts` BLOCKS", () => {
  // The instruction and the mechanism must agree, or the model is being set up
  // to produce copy the app then throws away.
  const prompt = buildCopyPrompt(brief());
  for (const pattern of [
    /No prices, percentages, discounts, ratings, customer counts/,
    /No shipping, delivery, returns, warranty or refund claims/,
    /No superlatives/,
    /no guarantees/,
    /no invented urgency/,
    /health or financial promises/,
    /never\s+address the reader's personal circumstances/,
  ]) {
    assert.match(prompt, pattern);
  }
});

test("the prompt states the lengths the app itself checks against", () => {
  const prompt = buildCopyPrompt(brief());
  assert.ok(prompt.includes(String(RECOMMENDED_PRIMARY_TEXT_CHARS)));
  assert.ok(prompt.includes(String(RECOMMENDED_HEADLINE_CHARS)));
});

test("the prompt asks for JSON, names the exact count, and FIXES the CTA", () => {
  const prompt = buildCopyPrompt(brief({ variantCount: 2 }));
  assert.match(prompt, /Return ONLY minified JSON/);
  assert.match(prompt, /Return exactly 2 variant\(s\)/);
  // The CTA is chosen by the caller, so a hallucinated one cannot reach Meta.
  assert.match(prompt, /already chosen \(SHOP_NOW\) — do not name it/);
});

test("an absent landing page or subject simply omits its line", () => {
  const prompt = buildCopyPrompt(brief({ landingPageUrl: null, subject: null }));
  assert.doesNotMatch(prompt, /LANDING PAGE:/);
  assert.doesNotMatch(prompt, /WHAT THIS AD IS ABOUT:/);
  assert.doesNotMatch(prompt, /undefined|null/);
});

test("a brief with no policies renders no policy block at all", () => {
  const prompt = buildCopyPrompt(brief({ facts: { product: ["Wall art"], policy: [] } }));
  assert.doesNotMatch(prompt, /PUBLISHED POLICIES/);
});

// ── the image prompt ───────────────────────────────────────────────────────

test("THE IMAGE PROMPT FORBIDS TEXT IN THE PIXELS", () => {
  // Nothing in this project renders copy into an image: a claim inside a JPEG
  // is a claim no validator can read, and the reference's own text-baked path
  // is where a "Shop Now" button got sliced in half by a crop.
  const prompt = buildImagePrompt(brief());
  assert.match(prompt, /NO text, words, letters, numbers, logos, watermarks/);
  assert.match(prompt, /The ad's own text fields carry the copy/);
});

test("the image prompt shares the brief's concept — the two halves must agree", () => {
  // The reference's incoherence bug: copy written as `brand_story` with an
  // image generated with no idea that was the angle.
  const prompt = buildImagePrompt(brief({ concept: "brand_story" }));
  assert.ok(prompt.includes(CONCEPT_DIRECTIVES.brand_story));
});

test("the image prompt names the placement it is composed for", () => {
  const prompt = buildImagePrompt(brief({ placement: "story" }));
  assert.match(prompt, /Story \/ Reel/);
  assert.match(prompt, /Stories and Reels/);
});

test("the image prompt refuses to depict an unsupported credential", () => {
  const prompt = buildImagePrompt(brief());
  assert.match(prompt, /Do not depict a feature, certification or award/);
});

test("an unknown placement falls back to the DEFAULT rather than breaking the prompt", () => {
  // The brief gate refuses an unknown placement before anything is sent, so
  // this path is only ever reached by a caller ignoring `problems` — and a
  // broken prompt would be a worse failure than a square frame.
  const prompt = buildImagePrompt(brief({ placement: "nonsense" }));
  assert.match(prompt, /FRAMING: composed for Feed \(square\)/);
});

// ── the fingerprint ────────────────────────────────────────────────────────

test("THE FINGERPRINT IS WORKSPACE-BOUND — identical facts, different digests", () => {
  // §3.6.3: "two Workspaces with coincidentally identical facts must not share
  // a cached answer." The id is hashed IN, not prefixed, so the digest alone is
  // already tenant-scoped.
  const a = briefFingerprint(brief(), "copy");
  const b = briefFingerprint(
    brief({ workspaceId: "99999999-8888-4777-8666-555555555555" }),
    "copy",
  );
  assert.notEqual(a, b);
  assert.doesNotMatch(a, /1111/, "the workspace id must not be readable in the digest");
});

test("the fingerprint is stable for the same brief and target", () => {
  assert.equal(briefFingerprint(brief(), "copy"), briefFingerprint(brief(), "copy"));
});

test("copy and image fingerprints differ for the same brief", () => {
  assert.notEqual(briefFingerprint(brief(), "copy"), briefFingerprint(brief(), "image"));
});

test("EVERY BRIEF INPUT CHANGES THE FINGERPRINT", () => {
  // Otherwise a cache keyed on it would serve one brief's answer for another.
  const base = briefFingerprint(brief(), "copy");
  const variations: Partial<CreativeBriefInput>[] = [
    { businessName: "Other" },
    { landingPageUrl: "https://example.com/other" },
    { subject: "Something else" },
    { concept: "comparison" },
    { style: "playful" },
    { callToAction: "LEARN_MORE" },
    { placement: "story" },
    { variantCount: 4 },
    { facts: { product: ["Different"], policy: ["30-day returns"] } },
    { facts: { product: ["Handmade framed wall art"], policy: ["Different policy"] } },
  ];
  for (const override of variations) {
    assert.notEqual(
      briefFingerprint(brief(override), "copy"),
      base,
      `${Object.keys(override)[0]} must change the fingerprint`,
    );
  }
});

test("moving a fact between the two pools changes the fingerprint", () => {
  // The pools are separated by a marker, so ["a"],[] and [],["a"] differ.
  const asProduct = briefFingerprint(brief({ facts: { product: ["x"], policy: [] } }), "copy");
  const asPolicy = briefFingerprint(brief({ facts: { product: [], policy: ["x"] } }), "copy");
  assert.notEqual(asProduct, asPolicy);
});

// ─────────────────────────────────────────────────────────────────────────────
// THE CAROUSEL BRIEF: META'S CARD LIMITS, GROUNDING, AND CREATIVE DIRECTION.
//
// The run that produced these: every carousel generation for a workspace came
// back with a card description over 18 characters, every reply was refused as
// unreadable, and the batch retried until the hourly AI budget was gone. The
// limits had been stated once, as a number, in a trailing LENGTHS section.
// Nothing downstream may truncate (D49), so the ONLY place the limit can be met
// is in the prompt — which is what these pin.
// ─────────────────────────────────────────────────────────────────────────────

const CARD_A_REF = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CARD_B_REF = "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function carouselBrief(overrides: Partial<CreativeBriefInput> = {}): CreativeBriefInput {
  return brief({
    concept: null,
    style: null,
    cards: [
      {
        shopifyProductRef: CARD_A_REF,
        title: "Oak Chair",
        facts: ["Oak Chair is a product this shop sells.", "Oak Chair is listed at USD 120."],
      },
      {
        shopifyProductRef: CARD_B_REF,
        title: "Oak Table",
        facts: ["Oak Table is a product this shop sells."],
      },
    ],
    ...overrides,
  });
}

// ── 1. Meta's card limits, stated so they can be met ───────────────────────

test("THE CARD LIMITS ARE STATED AS A MAXIMUM, IN CHARACTERS AND IN WORDS", () => {
  const prompt = buildCopyPrompt(carouselBrief());

  assert.match(prompt, new RegExp(`headline: ${CARD_HEADLINE_MAX} characters MAXIMUM`));
  assert.match(prompt, new RegExp(`description: ${CARD_DESCRIPTION_MAX} characters MAXIMUM`));
  // 18 is trivia; "two or three short words" is a writing instruction.
  assert.match(prompt, /two or three short words/);
  assert.match(prompt, /about six short words/);
  // And worked examples, so the target shape is concrete rather than numeric.
  assert.match(prompt, /Examples that fit:/);
});

test("AN EMPTY DESCRIPTION IS NAMED AS THE CORRECT ANSWER when nothing fits", () => {
  // The highest-leverage line in the block: it gives the model a compliant move
  // that is neither an overshoot nor an invented shorter claim. `validateAdFormat`
  // already treats "" as a real answer, so the prompt and the validator agree.
  const prompt = buildCopyPrompt(carouselBrief());
  assert.match(prompt, /THE DESCRIPTION IS OPTIONAL/);
  assert.match(prompt, /return "" for it/);
  assert.match(prompt, /An empty description is correct and\s+normal/);
});

test("THE MODEL IS TOLD NOTHING WILL SHORTEN ITS TEXT — write inside, do not overshoot", () => {
  const prompt = buildCopyPrompt(carouselBrief());
  assert.match(prompt, /META REFUSES ANYTHING LONGER/);
  assert.match(prompt, /do not write\s+long copy and hope/);
  assert.match(prompt, /Nothing shortens your text for you/);
});

test("THE CARD LIMITS ARE STATED ONCE — no second, weaker copy of the same rule", () => {
  const prompt = buildCopyPrompt(carouselBrief());
  // They used to appear again under "LENGTHS (Meta truncates…)", which is the
  // wrong frame for a refusal and the wrong number to drift from.
  // The LENGTHS list itself — up to the JSON contract line, which legitimately
  // names `cards` as an output field.
  const start = prompt.indexOf("LENGTHS (Meta truncates");
  const lengths = prompt.slice(start, prompt.indexOf("Return ONLY minified JSON", start));
  assert.doesNotMatch(lengths, /card/i, "the trailing LENGTHS section must not restate card limits");
  assert.equal(
    (prompt.match(new RegExp(`${CARD_DESCRIPTION_MAX} characters MAXIMUM`, "g")) ?? []).length,
    1,
  );
});

// ── 2. grounding: the product, its own facts, and no filler ────────────────

test("EVERY SELECTED PRODUCT IS NAMED BY TITLE AND EXACT REF, with its own facts", () => {
  const prompt = buildCopyPrompt(carouselBrief());

  for (const card of carouselBrief().cards ?? []) {
    assert.match(prompt, new RegExp(card.shopifyProductRef), "the exact ref must be in the prompt");
    assert.match(prompt, new RegExp(card.title), "the product's own title must be in the prompt");
    for (const fact of card.facts) {
      assert.ok(prompt.includes(fact), `missing fact for ${card.title}: ${fact}`);
    }
  }
  // A card may use ITS OWN facts and nothing else about that product.
  assert.match(prompt, /Facts you may use for THIS card \(and nothing else about this product\)/);
});

test("THE STORE'S OWN GROUNDING IS STILL THE SHARED POOL for the primary text", () => {
  // The shared pool is the store/niche facts; the primary text runs above every
  // card, so it draws on the set rather than one product.
  const prompt = buildCopyPrompt(carouselBrief());
  assert.ok(prompt.includes("Handmade framed wall art"), "the store's facts must be present");
  assert.match(prompt, /FACTS YOU MAY USE \(these are the only facts you have\)/);
});

test("GENERIC FILLER IS FORBIDDEN BY NAME, with the exact lines that keep appearing", () => {
  const prompt = buildCopyPrompt(carouselBrief());
  assert.match(prompt, /NO GENERIC FILLER/);
  assert.match(prompt, /For living\s+spaces/);
  assert.match(prompt, /Great choice/);
  assert.match(prompt, /Premium quality/);
  assert.match(prompt, /unless a fact for that product says exactly that/);
});

test("NOTHING MAY BE INVENTED — the hard rules still govern the carousel", () => {
  const prompt = buildCopyPrompt(carouselBrief());
  assert.match(prompt, /Use ONLY the facts listed above/);
  assert.match(prompt, /No prices, percentages, discounts, ratings/);
  assert.match(prompt, /No superlatives/);
  // And the per-card isolation rule, so one card cannot borrow another's fact.
  assert.match(prompt, /true of, and only of, its OWN\s+product/);
});

// ── 3. creative direction: chosen, or a stated default ─────────────────────

test("A CHOSEN CONCEPT IS THE DIRECTION, and the default is not added", () => {
  const prompt = buildCopyPrompt(carouselBrief({ concept: "gift", style: null }));
  assert.ok(prompt.includes(CONCEPT_DIRECTIVES.gift), "the concept's own directive must be used");
  assert.doesNotMatch(prompt, /CREATIVE DIRECTION: none was chosen/);
});

test("A CHOSEN COPY ANGLE IS THE DIRECTION, and the default is not added", () => {
  const premium = CREATIVE_STYLES.find((s) => s.value === "premium");
  const prompt = buildCopyPrompt(carouselBrief({ concept: null, style: "premium" }));
  assert.match(prompt, new RegExp(`TONE: ${premium?.label}`));
  assert.doesNotMatch(prompt, /CREATIVE DIRECTION: none was chosen/);
});

test("WITH NEITHER, THE DEFAULT IS PRODUCT-LED AND STORE-NICHE — never nothing", () => {
  const prompt = buildCopyPrompt(carouselBrief({ concept: null, style: null }));
  assert.match(prompt, /CREATIVE DIRECTION: none was chosen/);
  assert.match(prompt, /lead with the PRODUCT/);
  assert.match(prompt, /what its own product IS/);
  assert.match(prompt, /describes what this shop sells/);
});

// ── 4. the single-image prompt is untouched ────────────────────────────────

test("THE SINGLE-IMAGE PROMPT IS UNCHANGED — no card block, no default direction", () => {
  const prompt = buildCopyPrompt(brief({ concept: null, style: null }));
  assert.doesNotMatch(prompt, /CARD LENGTHS/);
  assert.doesNotMatch(prompt, /CAROUSEL/);
  assert.doesNotMatch(prompt, /NO GENERIC FILLER/);
  assert.doesNotMatch(prompt, /CREATIVE DIRECTION: none was chosen/);
  // …and it still carries its own recommended lengths, which are guidance.
  assert.match(prompt, new RegExp(`headline: up to ~${RECOMMENDED_HEADLINE_CHARS} characters`));
  assert.match(prompt, new RegExp(`primaryText: up to ~${RECOMMENDED_PRIMARY_TEXT_CHARS} characters`));
});
