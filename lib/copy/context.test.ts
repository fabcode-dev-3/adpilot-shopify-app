import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildCopyContext,
  renderDrafterPrompt,
  headlineBatchAngles,
  splitAngles,
  MAX_PROMPT_KEYWORDS,
  hasThinEvidence,
} from "./context";
import type { CopyContext, CopyContextInput } from "./context";
import { RSA_TARGET_DESCRIPTIONS } from "./draft";

/** The headline batch as the drafter renders it — batch 1 of 3, ten lines. */
function headlinePrompt(context: CopyContext, feedback = ""): string {
  const [angles] = headlineBatchAngles(context, 3);
  return renderDrafterPrompt(
    context,
    { kind: "headlines", count: 10, angles, batch: 1, batches: 3 },
    feedback,
  );
}

function descriptionPrompt(context: CopyContext, feedback = ""): string {
  return renderDrafterPrompt(context, { kind: "descriptions", count: 8 }, feedback);
}

function input(partial: Partial<CopyContextInput> = {}): CopyContextInput {
  return {
    businessKind: "ecommerce",
    campaignType: "rsa",
    objective: "sales",
    storeLabel: "example.com",
    ...partial,
  };
}

test("keywords are deduplicated across match-type rows and capped for the prompt", () => {
  const keywords = [
    { text: "canvas art" },
    { text: "Canvas Art" },
    ...Array.from({ length: 40 }, (_, i) => ({ text: `keyword ${i}` })),
  ];
  const context = buildCopyContext(input({ keywords }));
  assert.equal(context.keywordCount, 41);
  const shown = (context.blocks.keywords.match(/\n {2}\S/g) ?? []).length;
  assert.ok(shown <= MAX_PROMPT_KEYWORDS + 8);
  assert.ok(context.blocks.keywords.includes("canvas art"));
});

test("every enabled keyword reaches the verbatim guard, not just the shown ones", () => {
  const keywords = Array.from({ length: 40 }, (_, i) => ({ text: `keyword ${i}` }));
  assert.equal(buildCopyContext(input({ keywords })).keywordPhrases.length, 40);
});

test("the funnel breakdown groups keywords by stage", () => {
  const context = buildCopyContext(
    input({
      keywords: [
        { text: "buy canvas art online", funnelStage: "BOFU" },
        { text: "canvas vs poster", funnelStage: "MOFU" },
        { text: "wall decor ideas", funnelStage: "TOFU" },
      ],
    }),
  );
  assert.ok(context.blocks.keywords.includes("BOFU (buy intent): buy canvas art online"));
  assert.ok(context.blocks.keywords.includes("TOFU (awareness): wall decor ideas"));
});

test("a long keyword is not offered as embeddable in a 30-character headline", () => {
  const context = buildCopyContext(
    input({ keywords: [{ text: "affordable handmade madhubani canvas wall art india" }] }),
  );
  assert.ok(!context.blocks.keywords.includes("Keywords short enough"));
});

// ── the business-kind vocabulary rule ───────────────────────────────────────

test("a services campaign is named as lead-generation and forbidden prices", () => {
  const context = buildCopyContext(input({ businessKind: "services", objective: "leads" }));
  assert.ok(/SERVICES \/ LEAD-GENERATION campaign/.test(context.blocks.business));
  assert.ok(/no basket and no checkout/.test(context.blocks.business));
  assert.equal(context.facts.pricingAllowed, false);
  assert.ok(/Do NOT state a price/.test(context.blocks.facts));
});

test("an e-commerce campaign is named as one and may quote a catalogue price", () => {
  const context = buildCopyContext(
    input({
      products: [{ name: "Canvas Print", price: 1879 }],
      currencyCode: "INR",
    }),
  );
  assert.ok(/E-COMMERCE campaign/.test(context.blocks.business));
  assert.equal(context.facts.pricingAllowed, true);
  assert.ok(context.facts.product.some((f) => f.includes("INR 1879")));
});

/** Enough evidence that the writer is NOT in thin-evidence mode (three or more fact lines). */
const SOME_FACTS = [
  { name: "Canvas Print A", description: "A printed canvas wall hanging." },
  { name: "Canvas Print B", description: "A printed canvas in a wooden frame." },
];

test("the headline angles differ for a lead campaign and a sales campaign", () => {
  const leads = headlineBatchAngles(
    buildCopyContext(input({ businessKind: "services", objective: "leads", products: SOME_FACTS })),
    1,
  )[0].join(" ");
  const sales = headlineBatchAngles(
    buildCopyContext(input({ objective: "sales", products: SOME_FACTS })),
    1,
  )[0].join(" ");
  assert.ok(/enquiry call to action/.test(leads));
  assert.ok(/small, clear step rather than a purchase/.test(leads));
  assert.ok(/buying call to action/.test(sales));
  assert.ok(/decision to buy/.test(sales));
});

// ── the landing page ────────────────────────────────────────────────────────

test("a landing page becomes the subject of the campaign, with the client-results rule", () => {
  const context = buildCopyContext(
    input({
      landingPage: {
        url: "https://shopifyexpert.example.com/",
        title: "Shopify Plus Developers, 250+ Builds",
        text: "We have completed 250+ builds. Amandean saw +58% returning customers.",
      },
    }),
  );
  assert.ok(/THE PAGE ABOVE IS WHAT THIS CAMPAIGN SELLS/.test(context.blocks.landingPage));
  // The page's own text is evidence, so a figure it publishes is supportable.
  assert.ok(context.facts.product.some((f) => f.includes("250+ builds")));
});

test("the client-results rule applies WITH OR WITHOUT a landing page", () => {
  // It used to live inside the landing-page block, so a campaign whose landing
  // page was not in the crawl got no rule at all — while the evidence still
  // carried client case studies from other pages. That is how one client's
  // measured result reached a headline as a general capability.
  for (const context of [
    buildCopyContext(input()),
    buildCopyContext(
      input({ landingPage: { url: "https://x", title: null, text: "A client saw +58%." } }),
    ),
  ]) {
    const prompt = headlinePrompt(context);
    assert.ok(/A CLIENT'S RESULT IS NOT YOUR RESULT/.test(prompt));
    assert.ok(/GUARANTEE IS STILL A GUARANTEE WHEN PHRASED AS AN ABSENCE/.test(prompt));
    assert.ok(/HOW THE CUSTOMER IS SERVED IS A CLAIM/.test(prompt));
  }
});

test("no landing page leaves the block empty and changes nothing else", () => {
  const context = buildCopyContext(input());
  assert.equal(context.blocks.landingPage, "");
  assert.equal(context.landingPage, null);
});

// ── negatives ───────────────────────────────────────────────────────────────

test("only negatives foreign to the business are forbidden in the prompt", () => {
  const context = buildCopyContext(
    input({
      products: [{ name: "Free-standing canvas print", description: "Canvas art." }],
      negatives: ["free canvas template", "wholesale dropshipping"],
    }),
  );
  assert.deepEqual(context.excludedTerms, ["wholesale dropshipping"]);
  assert.ok(context.blocks.excludedTerms.includes("wholesale dropshipping"));
  assert.ok(!context.blocks.excludedTerms.includes("free canvas template"));
});

test("no negatives leaves the block empty", () => {
  assert.equal(buildCopyContext(input()).blocks.excludedTerms, "");
});

// ── ad groups ───────────────────────────────────────────────────────────────

test("ad group names are campaign themes and join the snippet vocabulary", () => {
  const context = buildCopyContext(
    input({ adGroups: [{ name: "Shopify Development" }, { name: "SEO Services" }] }),
  );
  assert.deepEqual(context.adGroupNames, ["Shopify Development", "SEO Services"]);
  assert.ok(context.blocks.business.includes("Themes in this campaign: Shopify Development, SEO Services"));
  assert.ok(context.vocabulary.labels.includes("SEO Services"));
});

// ── the prompt itself ───────────────────────────────────────────────────────

test("a headline batch asks for its own count only, never the whole set", () => {
  const prompt = headlinePrompt(buildCopyContext(input()));
  assert.ok(prompt.includes("Write 10 unique headlines"));
  assert.ok(prompt.includes('"headlines"'));
  // The batch must NOT ask for descriptions — that is the other call, and asking
  // for both in one reply is what overran the output ceiling.
  assert.ok(!prompt.includes('"descriptions"'));
});

test("a description batch asks only for descriptions and states the kept count", () => {
  const prompt = descriptionPrompt(buildCopyContext(input()));
  assert.ok(prompt.includes("Write 8 unique descriptions"));
  assert.ok(prompt.includes(`Only the best ${RSA_TARGET_DESCRIPTIONS} are kept`));
  assert.ok(!prompt.includes('"headlines"'));
});

test("a headline batch is told which batch it is, so its angles are its own", () => {
  const prompt = headlinePrompt(buildCopyContext(input()));
  assert.ok(prompt.includes("THIS IS BATCH 1 OF 3"));
  assert.ok(/YOUR ANGLES FOR THIS BATCH/.test(prompt));
});

test("the angle slices are disjoint and deterministic", () => {
  const context = buildCopyContext(input());
  const first = headlineBatchAngles(context, 3);
  const second = headlineBatchAngles(context, 3);
  assert.deepEqual(first, second);

  const flat = first.flat();
  assert.equal(new Set(flat).size, flat.length, "no angle may be handed to two batches");
  assert.ok(first.every((slice) => slice.length > 0), "every batch gets work");
});

test("splitting rounds robin, so no batch owns all the calls to action", () => {
  assert.deepEqual(splitAngles(["a", "b", "c", "d", "e"], 2), [
    ["a", "c", "e"],
    ["b", "d"],
  ]);
});

test("every batch carries the symbols rule that killed a live launch", () => {
  assert.ok(/SYMBOLS policy/.test(headlinePrompt(buildCopyContext(input()))));
  assert.ok(/SYMBOLS policy/.test(descriptionPrompt(buildCopyContext(input()))));
});

test("every batch carries the same evidence, so one cannot be judged by rules it never saw", () => {
  const context = buildCopyContext(input({ products: [{ name: "Canvas Print" }] }));
  for (const prompt of [headlinePrompt(context), descriptionPrompt(context)]) {
    assert.ok(prompt.includes(context.blocks.facts));
    assert.ok(prompt.includes(context.blocks.business));
  }
});

test("retry feedback is appended to every batch where the writer will act on it", () => {
  const context = buildCopyContext(input());
  for (const prompt of [
    headlinePrompt(context, "\n\nFIX THIS: headline 3 was too long."),
    descriptionPrompt(context, "\n\nFIX THIS: headline 3 was too long."),
  ]) {
    assert.ok(prompt.includes("FIX THIS: headline 3 was too long."));
    assert.ok(prompt.indexOf("FIX THIS") < prompt.indexOf("Return ONLY valid JSON"));
  }
});

test("with no evidence at all the prompt says so rather than inviting invention", () => {
  const prompt = headlinePrompt(buildCopyContext(input()));
  assert.ok(/nothing has been read from this site yet/.test(prompt));
  assert.ok(/Make NO factual claim/.test(prompt));
});

// ── thin evidence: the writer is only asked for what it can truthfully write ─────────

test("THIN EVIDENCE: no facts means enquiry-only angles and rules, with no range or benefit angle", () => {
  const context = buildCopyContext(input({ niche: "unknown products" }));
  assert.equal(hasThinEvidence(context), true);

  const angles = headlineBatchAngles(context, 1)[0].join(" ");
  // The angles that asked the writer to invent material are gone...
  assert.ok(!/range, choice or availability/.test(angles));
  assert.ok(!/concrete benefit or outcome/.test(angles));
  assert.ok(!/differentiate: what this business does/.test(angles));
  // ...and what is left can be written without a single fact.
  assert.ok(/invite a question/.test(angles));

  const headlines = headlinePrompt(context);
  const descriptions = descriptionPrompt(context);
  for (const prompt of [headlines, descriptions]) {
    assert.ok(/THIN EVIDENCE/.test(prompt));
    assert.ok(/NEVER imply a range or choice/.test(prompt));
  }
  assert.ok(!/comparison, capability or a verified trust signal/.test(descriptions));
  assert.ok(!/the problem this solves/.test(descriptions));
});

test("ENOUGH EVIDENCE: the normal angles and description roles are unchanged", () => {
  const context = buildCopyContext(input({ products: SOME_FACTS }));
  assert.equal(hasThinEvidence(context), false);
  assert.ok(!/THIN EVIDENCE/.test(headlinePrompt(context)));
  assert.ok(/comparison, capability or a verified trust signal/.test(descriptionPrompt(context)));
});

test("a trust signal or a landing page is evidence, so the writer is not in thin mode", () => {
  const withPage = buildCopyContext(
    input({ landingPage: { url: "https://example.com/", title: "T", text: "We print canvases." } }),
  );
  assert.equal(hasThinEvidence(withPage), false);
});
