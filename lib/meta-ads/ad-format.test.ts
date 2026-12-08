import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CARD_DESCRIPTION_MAX,
  CARD_HEADLINE_MAX,
  CAROUSEL_MAX_CARDS,
  CAROUSEL_MIN_CARDS,
  SINGLE_IMAGE_MAX_CARDS,
  adFormatFromRow,
  cardsFromProducts,
  productLimits,
  isMetaAdFormat,
  moveCard,
  resolveCards,
  validateAdFormat,
  type AdCard,
} from "./ad-format";
import {
  buildCardCopyPrompt,
  buildCardDescriptionPrompt,
  limitFor,
  parseCardCopy,
  parseCardDescription,
} from "../creative/card-description";

// ─────────────────────────────────────────────────────────────────────────────
// SINGLE IMAGE OR CAROUSEL — the format, its cards, and their limits.
//
// The two properties this file exists for, because getting either wrong is
// silent:
//
//  · AN EXISTING AD IS UNTOUCHED. Every ad written before this feature has no
//    format field and must read back as the single-image ad it is.
//  · A CARD'S LINK IS NEVER FABRICATED. It is read from the product row or it
//    is absent — there is no template here, and a card whose product is gone
//    says so rather than pointing somewhere a click would 404.
// ─────────────────────────────────────────────────────────────────────────────

function card(over: Partial<AdCard> = {}): AdCard {
  return {
    shopifyProductRef: "prod-1",
    headline: "A lamp that lasts",
    description: "",
    imageUrl: null,
    ...over,
  };
}

function cards(count: number): AdCard[] {
  return Array.from({ length: count }, (_, i) =>
    card({ shopifyProductRef: `prod-${i}`, headline: `Headline ${i}` }),
  );
}

// ── backward compatibility, which is the half that must not regress ────────

test("AN AD WRITTEN BEFORE THIS FEATURE IS A SINGLE-IMAGE AD", () => {
  // No format field at all — every existing row. It must read back as what it
  // is, with no cards, by construction rather than by a migration.
  assert.deepEqual(adFormatFromRow(null), { format: "single_image", cards: [] });
  assert.deepEqual(adFormatFromRow(undefined), { format: "single_image", cards: [] });
  assert.deepEqual(adFormatFromRow({}), { format: "single_image", cards: [] });
  assert.deepEqual(adFormatFromRow({ format: null, cards: null }), {
    format: "single_image",
    cards: [],
  });

  // And a single-image ad is never validated against carousel rules.
  assert.deepEqual(validateAdFormat({ format: "single_image", cards: [] }), []);
});

test("a format this app does not model degrades to single image, never throws", () => {
  assert.equal(adFormatFromRow({ format: "dynamic_creative" }).format, "single_image");
  assert.equal(adFormatFromRow({ format: "" }).format, "single_image");
  assert.equal(isMetaAdFormat("dynamic_creative"), false);
  assert.equal(isMetaAdFormat("carousel"), true);
  assert.equal(isMetaAdFormat(null), false);
});

test("A SINGLE-IMAGE AD KEEPS AT MOST ONE CARD, whatever is stored", () => {
  // Its one card IS the product it advertises. Cards left behind by a merchant
  // who built a carousel and switched back are dropped rather than carried,
  // because a later reader would have to decide which one counted.
  const row = {
    format: "single_image",
    cards: [
      { shopifyProductRef: "p1", headline: "One" },
      { shopifyProductRef: "p2", headline: "Two" },
      { shopifyProductRef: "p3", headline: "Three" },
    ],
  };
  const plan = adFormatFromRow(row);
  assert.equal(plan.format, "single_image");
  assert.deepEqual(
    plan.cards.map((entry) => entry.shopifyProductRef),
    ["p1"],
  );
});

test("a stored card with no product is not a card", () => {
  const plan = adFormatFromRow({
    format: "carousel",
    cards: [
      { shopifyProductRef: "p1", headline: "One" },
      { shopifyProductRef: "  ", headline: "Two" },
      { shopifyProductRef: null, headline: "Three" },
    ],
  });
  assert.equal(plan.cards.length, 1);
  assert.equal(plan.cards[0].shopifyProductRef, "p1");
  // An absent description reads as empty, not as undefined.
  assert.equal(plan.cards[0].description, "");
});

// ── the limits ─────────────────────────────────────────────────────────────

test("A CAROUSEL IS 2–10 CARDS", () => {
  const tooFew = validateAdFormat({ format: "carousel", cards: cards(1) });
  assert.ok(tooFew.some((problem) => problem.field === "cards"));
  assert.match(tooFew[0].message, new RegExp(String(CAROUSEL_MIN_CARDS)));

  assert.deepEqual(validateAdFormat({ format: "carousel", cards: cards(2) }), []);
  assert.deepEqual(validateAdFormat({ format: "carousel", cards: cards(CAROUSEL_MAX_CARDS) }), []);

  const tooMany = validateAdFormat({ format: "carousel", cards: cards(CAROUSEL_MAX_CARDS + 1) });
  assert.ok(tooMany.some((problem) => problem.field === "cards"));
});

test("EVERY CARD NEEDS A HEADLINE, and it is capped at Meta's limit", () => {
  const missing = validateAdFormat({
    format: "carousel",
    cards: [card({ headline: "" }), card({ shopifyProductRef: "prod-2", headline: "   " })],
  });
  assert.equal(missing.filter((problem) => problem.field === "headline").length, 2);

  const long = "x".repeat(CARD_HEADLINE_MAX + 1);
  const over = validateAdFormat({
    format: "carousel",
    cards: [card({ headline: long }), card({ shopifyProductRef: "prod-2" })],
  });
  const problem = over.find((entry) => entry.field === "headline");
  assert.ok(problem);
  assert.equal(problem.index, 0);
  assert.match(problem.message, new RegExp(String(CARD_HEADLINE_MAX)));

  // Exactly at the limit is fine.
  assert.deepEqual(
    validateAdFormat({
      format: "carousel",
      cards: [
        card({ headline: "y".repeat(CARD_HEADLINE_MAX) }),
        card({ shopifyProductRef: "prod-2" }),
      ],
    }),
    [],
  );
});

test("THE DESCRIPTION IS GENUINELY OPTIONAL, and capped when it is there", () => {
  assert.deepEqual(
    validateAdFormat({
      format: "carousel",
      cards: [card({ description: "" }), card({ shopifyProductRef: "prod-2", description: "  " })],
    }),
    [],
  );

  const over = validateAdFormat({
    format: "carousel",
    cards: [
      card({ description: "z".repeat(CARD_DESCRIPTION_MAX + 1) }),
      card({ shopifyProductRef: "prod-2" }),
    ],
  });
  assert.ok(over.some((problem) => problem.field === "description" && problem.index === 0));
});

test("LENGTHS ARE COUNTED IN CODE POINTS, not UTF-16 units", () => {
  // D38's rule. An emoji is two UTF-16 units and one character to Meta, and
  // Devanagari is mis-measured the same way — a merchant advertising in Hindi
  // is exactly the business this product is for.
  const emoji = "🎉".repeat(CARD_DESCRIPTION_MAX);
  assert.equal(emoji.length, CARD_DESCRIPTION_MAX * 2, "the fixture must be a UTF-16 trap");
  assert.deepEqual(
    validateAdFormat({
      format: "carousel",
      cards: [card({ description: emoji }), card({ shopifyProductRef: "prod-2" })],
    }),
    [],
    "counting UTF-16 units would refuse this",
  );
});

test("THE SAME PRODUCT TWICE IS A PROBLEM — two cards, one budget, one thing", () => {
  const problems = validateAdFormat({
    format: "carousel",
    cards: [card({ shopifyProductRef: "same" }), card({ shopifyProductRef: "same" })],
  });
  const duplicate = problems.find((problem) => problem.field === "product");
  assert.ok(duplicate);
  assert.equal(duplicate.index, 1, "the SECOND one is the duplicate");
});

test("A CARD WHOSE PRODUCT HAS LEFT THE CATALOGUE IS A STATED PROBLEM", () => {
  const known = new Map([["prod-0", []]]);
  const problems = validateAdFormat({ format: "carousel", cards: cards(2) }, known);
  const missing = problems.find((problem) => problem.field === "product");
  assert.ok(missing);
  assert.equal(missing.index, 1);
  assert.match(missing.message, /sync/i);

  // With no catalogue passed, the check is skipped — that is the client's
  // as-you-type mode, and it must not invent a problem it cannot know about.
  assert.deepEqual(validateAdFormat({ format: "carousel", cards: cards(2) }), []);
});

// ── the link, which is the one that must never be invented ─────────────────

test("A CARD'S LINK AND IMAGE COME FROM THE PRODUCT ROW, or are absent", () => {
  const resolved = resolveCards(
    [card({ shopifyProductRef: "p1" }), card({ shopifyProductRef: "gone" })],
    [
      {
        _id: "p1",
        title: "Peacock print",
        productUrl: "https://shop.example.com/products/peacock",
        images: [{ url: "https://cdn.example.com/peacock.jpg" }],
      },
    ],
  );

  assert.equal(resolved[0].productTitle, "Peacock print");
  assert.equal(resolved[0].productUrl, "https://shop.example.com/products/peacock");
  assert.equal(resolved[0].imageUrl, "https://cdn.example.com/peacock.jpg");
  assert.equal(resolved[0].resolved, true);

  // THE ONE THAT MATTERS: a product that is gone yields NULLS. Nothing is
  // built from the handle, the title or the id.
  assert.equal(resolved[1].productTitle, null);
  assert.equal(resolved[1].productUrl, null);
  assert.equal(resolved[1].imageUrl, null);
  assert.equal(resolved[1].resolved, false);
});

test("a product with no public URL yields no link rather than a guessed one", () => {
  const resolved = resolveCards(
    [card({ shopifyProductRef: "p1" })],
    [{ _id: "p1", title: "Unpublished", productUrl: null, images: [] }],
  );
  assert.equal(resolved[0].productUrl, null);
  assert.equal(resolved[0].imageUrl, null);
  assert.equal(resolved[0].resolved, true, "the product exists; its link does not");
});

// ── order ──────────────────────────────────────────────────────────────────

test("REORDERING IS MOVING AN ELEMENT — the array IS the running order", () => {
  const list = cards(4);
  const moved = moveCard(list, 0, 2);
  assert.deepEqual(
    moved.map((entry) => entry.shopifyProductRef),
    ["prod-1", "prod-2", "prod-0", "prod-3"],
  );

  // The original is untouched — a reorder returns a new array.
  assert.equal(list[0].shopifyProductRef, "prod-0");

  // Backwards too.
  assert.deepEqual(
    moveCard(list, 3, 0).map((entry) => entry.shopifyProductRef),
    ["prod-3", "prod-0", "prod-1", "prod-2"],
  );
});

test("an out-of-range move is a no-op, not a crash or a dropped card", () => {
  const list = cards(3);
  for (const [from, to] of [
    [0, 0],
    [-1, 1],
    [5, 1],
    [1, -1],
    [1, 9],
  ]) {
    const moved = moveCard(list, from, to);
    assert.equal(moved.length, 3, `${from}→${to} must not lose a card`);
  }
});

// ── the per-card description ───────────────────────────────────────────────

test("THE CARD PROMPT CARRIES ONE PRODUCT'S FACTS AND NO OTHER'S", () => {
  const prompt = buildCardDescriptionPrompt({
    productTitle: "Peacock print",
    productFacts: ["Peacock print is a product this shop sells.", "It is priced at 1,900."],
  });
  assert.match(prompt, /Peacock print/);
  assert.match(prompt, /priced at 1,900/);
  assert.match(prompt, new RegExp(`${CARD_DESCRIPTION_MAX} characters`));
  // The rules that keep it grounded and sendable.
  assert.match(prompt, /THIS product only/);
  assert.match(prompt, /No price, no discount/);
  assert.match(prompt, /you may use nothing else/i);
});

test("A REPLY OVER THE LIMIT IS REFUSED, NEVER TRUNCATED", () => {
  const long = JSON.stringify({ description: "Handwoven in Bihar by artisans" });
  const result = parseCardDescription(long);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "too_long");
  assert.match(result.message, /Nothing was changed/);
  // The over-long text must not come back in any form.
  assert.doesNotMatch(result.message, /Handwoven in Bih/);
});

test("a usable reply is taken, fenced or not", () => {
  for (const reply of [
    '{"description":"Quiet strength"}',
    '```json\n{"description":"Quiet strength"}\n```',
    '  {"description":"  Quiet strength  "}  ',
  ]) {
    const result = parseCardDescription(reply);
    assert.equal(result.ok, true, reply);
    if (!result.ok) return;
    assert.equal(result.description, "Quiet strength");
  }
});

test("an unreadable or empty reply changes nothing and says so", () => {
  for (const [reply, code] of [
    ["not json at all", "unreadable"],
    ["{}", "empty"],
    ['{"description":""}', "empty"],
    ['{"description":"   "}', "empty"],
    ['{"description":42}', "empty"],
  ] as const) {
    const result = parseCardDescription(reply);
    assert.equal(result.ok, false, reply);
    if (result.ok) return;
    assert.equal(result.code, code, reply);
    assert.match(result.message, /nothing was changed/i);
  }
});

// ── the format is the product-count rule (the restructured flow) ───────────

test("THE FORMAT DECIDES HOW MANY PRODUCTS MAY BE SELECTED", () => {
  assert.deepEqual(productLimits("single_image"), { min: 0, max: SINGLE_IMAGE_MAX_CARDS });
  assert.deepEqual(productLimits("carousel"), {
    min: CAROUSEL_MIN_CARDS,
    max: CAROUSEL_MAX_CARDS,
  });
});

test("A SINGLE-IMAGE AD WITH TWO PRODUCTS IS REFUSED, and says how to fix it", () => {
  const problems = validateAdFormat({ format: "single_image", cards: cards(2) });
  const problem = problems.find((entry) => entry.field === "cards");
  assert.ok(problem);
  assert.match(problem.message, /one product/i);
  assert.match(problem.message, /Carousel/, "it must name the way out");
});

test("A SINGLE-IMAGE CARD IS NOT HELD TO THE CAROUSEL'S OWN HEADLINE RULES", () => {
  assert.deepEqual(validateAdFormat({ format: "single_image", cards: cards(1) }), []);

  // THESE TWO RULES WERE APPLIED TO EVERY FORMAT, and their own messages say
  // why that was wrong: they name a CAROUSEL card. A single-image ad sends the
  // AD-LEVEL headline and description — `buildObjectStorySpec` reads
  // `creative.headline` — and never a card's, so refusing on a card's pair
  // refused a field nothing would send. With the per-card editor now a carousel
  // control, it would also have been unfixable: `cardsFromProducts` seeds an
  // EMPTY headline from a product title over the limit, which is exactly the
  // shape that would have made such an ad permanently unsavable.
  const over = validateAdFormat({
    format: "single_image",
    cards: [card({ headline: "x".repeat(CARD_HEADLINE_MAX + 1) })],
  });
  assert.deepEqual(over, []);

  assert.deepEqual(
    validateAdFormat({ format: "single_image", cards: [card({ headline: "" })] }),
    [],
  );

  assert.deepEqual(
    validateAdFormat({
      format: "single_image",
      cards: [card({ description: "z".repeat(CARD_DESCRIPTION_MAX + 1) })],
    }),
    [],
  );
});

test("THE RELAXATION IS SINGLE-IMAGE ONLY — a carousel card is refused exactly as before", () => {
  // The direction matters: this only ever relaxes, so no plan that was valid
  // became invalid. A carousel keeps both rules, which is where they are real.
  const missing = validateAdFormat({
    format: "carousel",
    cards: [card({ headline: "" }), card({ shopifyProductRef: "prod-2" })],
  });
  assert.ok(missing.some((problem) => problem.field === "headline" && problem.index === 0));

  // And the count rules still apply to a single-image ad — this changed the
  // card's WORDS, not how many products a format allows.
  assert.ok(
    validateAdFormat({ format: "single_image", cards: cards(2) }).some(
      (problem) => problem.field === "cards",
    ),
  );
});

test("AN EXISTING SINGLE-IMAGE AD WITH NO CARDS IS STILL VALID", () => {
  // Every ad written before this screen carries its product on the SUBJECT, not
  // as a card. Requiring one would refuse ads that are already running.
  assert.deepEqual(validateAdFormat({ format: "single_image", cards: [] }), []);
});

// ── cards are created from the selection ──────────────────────────────────

test("SELECTING PRODUCTS CREATES THEIR CARDS, in the order they were selected", () => {
  const built = cardsFromProducts(["a", "b", "c"], []);
  assert.deepEqual(
    built.map((entry) => entry.shopifyProductRef),
    ["a", "b", "c"],
  );
  // A new card is blank and shows the product's first photo until one is chosen.
  assert.deepEqual(built[0], {
    shopifyProductRef: "a",
    headline: "",
    description: "",
    imageUrl: null,
  });
});

test("A CARD THAT SURVIVES A SELECTION CHANGE KEEPS WHAT WAS WRITTEN ON IT", () => {
  const existing = [
    card({ shopifyProductRef: "a", headline: "Kept", description: "Mine", imageUrl: "https://x/1.jpg" }),
    card({ shopifyProductRef: "b", headline: "Also kept" }),
  ];

  const next = cardsFromProducts(["a", "b", "c"], existing);
  assert.equal(next.length, 3);
  assert.equal(next[0].headline, "Kept");
  assert.equal(next[0].description, "Mine");
  assert.equal(next[0].imageUrl, "https://x/1.jpg");
  assert.equal(next[1].headline, "Also kept");
  // The newly selected one is appended blank rather than rearranging the rest.
  assert.equal(next[2].shopifyProductRef, "c");
  assert.equal(next[2].headline, "");
});

test("DESELECTING A PRODUCT DROPS ITS CARD, and does not disturb the order", () => {
  const existing = [
    card({ shopifyProductRef: "a", headline: "A" }),
    card({ shopifyProductRef: "b", headline: "B" }),
    card({ shopifyProductRef: "c", headline: "C" }),
  ];
  const next = cardsFromProducts(["a", "c"], existing);
  assert.deepEqual(
    next.map((entry) => entry.shopifyProductRef),
    ["a", "c"],
  );
  assert.equal(next[1].headline, "C");
});

test("a merchant's own ordering survives selecting another product", () => {
  // They dragged C to the front; adding D must not put it back.
  const arranged = [
    card({ shopifyProductRef: "c", headline: "C" }),
    card({ shopifyProductRef: "a", headline: "A" }),
  ];
  const next = cardsFromProducts(["a", "c", "d"], arranged);
  assert.deepEqual(
    next.map((entry) => entry.shopifyProductRef),
    ["c", "a", "d"],
  );
});

// ── the per-card picture ──────────────────────────────────────────────────

test("A CARD MAY ONLY SHOW ONE OF ITS OWN PRODUCT'S PHOTOS", () => {
  const catalogue = new Map([["prod-1", ["https://cdn/a.jpg", "https://cdn/b.jpg"]]]);

  // One of its own: fine.
  assert.deepEqual(
    validateAdFormat(
      { format: "single_image", cards: [card({ imageUrl: "https://cdn/b.jpg" })] },
      catalogue,
    ),
    [],
  );

  // Somewhere else — another product's, or not the store at all.
  const problems = validateAdFormat(
    { format: "single_image", cards: [card({ imageUrl: "https://evil.example.com/x.jpg" })] },
    catalogue,
  );
  const problem = problems.find((entry) => entry.field === "image");
  assert.ok(problem);
  assert.equal(problem.index, 0);
});

test("no chosen picture is valid — the card shows the product's first photo", () => {
  const catalogue = new Map([["prod-1", ["https://cdn/a.jpg"]]]);
  assert.deepEqual(
    validateAdFormat({ format: "single_image", cards: [card({ imageUrl: null })] }, catalogue),
    [],
  );

  const resolved = resolveCards(
    [card({ imageUrl: null })],
    [
      {
        _id: "prod-1",
        title: "Lamp",
        productUrl: "https://shop/p",
        images: [{ url: "https://cdn/a.jpg" }, { url: "https://cdn/b.jpg" }],
      },
    ],
  );
  assert.equal(resolved[0].imageUrl, "https://cdn/a.jpg");
  assert.deepEqual(resolved[0].images, ["https://cdn/a.jpg", "https://cdn/b.jpg"]);
});

test("A CHOSEN PICTURE THAT NO LONGER EXISTS FALLS BACK, never renders a dead URL", () => {
  const resolved = resolveCards(
    [card({ imageUrl: "https://cdn/gone.jpg" })],
    [{ _id: "prod-1", title: "Lamp", productUrl: null, images: [{ url: "https://cdn/a.jpg" }] }],
  );
  assert.equal(resolved[0].imageUrl, "https://cdn/a.jpg");
});

// ── the copy is product-specific AND store-grounded ───────────────────────

test("THE CARD PROMPT CARRIES THE SHOP'S NICHE, which is what stops it being generic", () => {
  const prompt = buildCardCopyPrompt({
    field: "headline",
    productTitle: "Madhubani Sacred Elephant",
    productFacts: ["Madhubani Sacred Elephant is a product this shop sells."],
    storeFacts: ["This shop sells handmade Madhubani folk art."],
    niche: "handmade Madhubani folk art",
  });

  assert.match(prompt, /Madhubani Sacred Elephant/);
  assert.match(prompt, /The shop sells: handmade Madhubani folk art/);
  assert.match(prompt, /handmade Madhubani folk art/);
  // It is told to write about THIS product and not the others in the ad.
  assert.match(prompt, /Describe THIS product only/);
  assert.match(prompt, /would fit any product in any shop is a failure/);
});

test("each field is asked for at ITS OWN limit", () => {
  assert.match(
    buildCardCopyPrompt({
      field: "headline",
      productTitle: "X",
      productFacts: [],
      storeFacts: [],
      niche: null,
    }),
    new RegExp(`At most ${CARD_HEADLINE_MAX} characters`),
  );
  assert.match(
    buildCardCopyPrompt({
      field: "description",
      productTitle: "X",
      productFacts: [],
      storeFacts: [],
      niche: null,
    }),
    new RegExp(`At most ${CARD_DESCRIPTION_MAX} characters`),
  );
  assert.equal(limitFor("headline"), CARD_HEADLINE_MAX);
  assert.equal(limitFor("description"), CARD_DESCRIPTION_MAX);
});

test("A SHOP WITH NO CRAWL CONTRIBUTES NOTHING — it does not invent a niche", () => {
  const prompt = buildCardCopyPrompt({
    field: "description",
    productTitle: "Lamp",
    productFacts: ["Lamp is a product this shop sells."],
    storeFacts: [],
    niche: null,
  });
  assert.doesNotMatch(prompt, /The shop sells:/);
  assert.match(prompt, /nothing recorded about the shop/);
});

test("A HEADLINE REPLY IS HELD TO THE HEADLINE LIMIT, not the description's", () => {
  const fits = "A tree that holds all life";
  assert.ok(fits.length > CARD_DESCRIPTION_MAX && fits.length <= CARD_HEADLINE_MAX);

  const asHeadline = parseCardCopy(JSON.stringify({ headline: fits }), "headline");
  assert.equal(asHeadline.ok, true);
  if (asHeadline.ok) assert.equal(asHeadline.description, fits);

  // The same text is too long for a description.
  const asDescription = parseCardCopy(JSON.stringify({ description: fits }), "description");
  assert.equal(asDescription.ok, false);
  if (!asDescription.ok) assert.equal(asDescription.code, "too_long");
});

// ── a new card opens with its product's name ──────────────────────────────

test("A NEW CARD'S HEADLINE STARTS AS THE PRODUCT'S NAME", () => {
  const titles = new Map([
    ["p1", "Divine Peacock Madhubani Print"],
    ["p2", "Tree of Life — Madhubani Art"],
  ]);
  const built = cardsFromProducts(["p1", "p2"], [], titles);
  assert.equal(built[0].headline, "Divine Peacock Madhubani Print");
  assert.equal(built[1].headline, "Tree of Life — Madhubani Art");
  // It is a starting point, not a decision: the field is ordinary text.
  assert.deepEqual(validateAdFormat({ format: "carousel", cards: built }), []);
});

test("A TITLE THAT DOES NOT FIT IS NOT USED — no clipped headline", () => {
  // Truncating would put words in the merchant's mouth that their shop never
  // wrote. An empty field asks to be filled in instead.
  const long = "x".repeat(CARD_HEADLINE_MAX + 1);
  const built = cardsFromProducts(["p1"], [], new Map([["p1", long]]));
  assert.equal(built[0].headline, "");

  // Exactly at the limit still fits.
  const exact = "y".repeat(CARD_HEADLINE_MAX);
  assert.equal(cardsFromProducts(["p2"], [], new Map([["p2", exact]]))[0].headline, exact);
});

test("a prefilled headline is never overwritten by a later selection change", () => {
  const first = cardsFromProducts(["p1"], [], new Map([["p1", "Peacock Print"]]));
  const edited = [{ ...first[0], headline: "My own words" }];
  const next = cardsFromProducts(["p1", "p2"], edited, new Map([["p1", "Peacock Print"]]));
  assert.equal(next[0].headline, "My own words");
});

test("no titles supplied is still a valid blank card", () => {
  assert.equal(cardsFromProducts(["p1"], [])[0].headline, "");
  assert.equal(cardsFromProducts(["p1"], [], new Map())[0].headline, "");
});
