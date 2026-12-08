import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD FORMAT — where the rules live and which side enforces them.
//
// Source scans, because what is asserted is structural: that the limits are ONE
// function used on both sides, that a card's link can only ever be read, and
// that generating a description proposes rather than writes.
//
// COMMENTS ARE STRIPPED BEFORE SCANNING, and every scan matches a CODE SHAPE
// rather than a word.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ");
}

const PANEL = source("components/campaigns/ad/AdFormatPanel.tsx");
const WORKSPACE = source("components/campaigns/ad/AdWorkspace.tsx");
const SUBJECT = source("lib/shopify/ad-subject.ts");
const AD_ROUTE = source(
  "app/api/meta-pipelines/[metaPipelineId]/ad/route.ts",
);
const DESCRIBE_ROUTE = source(
  "app/api/meta-pipelines/[metaPipelineId]/ad/card-description/route.ts",
);
const FORMAT = source("lib/meta-ads/ad-format.ts");
const PAGE = source(
  "app/app/meta-pipelines/[metaPipelineId]/ad/page.tsx",
);

// ── the limits are one function, enforced on both sides ────────────────────

test("THE SELECTION IS THE CARDS — choosing a product builds its card", () => {
  // The restructured flow: "what are you advertising" and "the cards" are one
  // list, so the ad can never be about one product and show another.
  assert.match(PANEL, /cardsFromProducts\(next, cards, titles\)/);
  assert.match(PANEL, /What are you advertising\?/);
  // And the format trims the selection rather than letting a save discover it.
  assert.match(PANEL, /const allowed = productLimits\(next\)\.max/);
  assert.match(PANEL, /if \(cards\.length > allowed\)/);
});

test("THE FORMAT IS CHOSEN BEFORE THE PRODUCTS", () => {
  // The count rule has to be settled first, or a merchant picks nine products
  // and is told afterwards that a single-image ad takes one.
  // Phase 8: the format is an s-choice-list labelled "Ad format" (was a <span> heading).
  const format = PANEL.indexOf('label="Ad format"');
  const products = PANEL.indexOf("Products in this ad");
  const cards = PANEL.indexOf("Carousel cards — one per product");
  assert.ok(format > 0 && products > 0 && cards > 0, "the three sections must exist");
  assert.ok(format < products, "the format must come before the product picker");
  assert.ok(products < cards, "the cards come last, from the selection");
});

test("A FRESHLY PICKED PRODUCT RENDERS AT ONCE — title, photo and link", () => {
  // `resolved` is the SERVER's answer and only covers saved cards, so a product
  // picked a moment ago had nothing to render and showed "Not in your
  // catalogue" with an empty thumbnail. The picker's own list is the fallback.
  assert.match(PANEL, /const saved = resolved\.find\(/);
  assert.match(PANEL, /const candidate = candidates\.find\(/);
  assert.match(PANEL, /productTitle: candidate\.title/);
  assert.match(PANEL, /productUrl: candidate\.productUrl/);
  // And the link in that fallback is still one the SERVER read off the row.
  assert.match(PAGE, /productUrl: product\.productUrl \?\? null,/);
});

test("THE PRODUCT COUNT IS THE FORMAT'S RULE, read from one function", () => {
  assert.match(PANEL, /const limits = productLimits\(format\)/);
  assert.match(PANEL, /const atMax = cards\.length >= limits\.max/);
  // The picker refuses past the limit rather than reporting it afterwards.
  assert.match(PANEL, /if \(next\.length > limits\.max\) return;/);
});

test("EACH CARD CHOOSES ITS PICTURE FROM ITS OWN PRODUCT'S PHOTOS", () => {
  assert.match(PANEL, /update\(index, \{ imageUrl: url \}\)/);
  // The list offered is the resolved product's own images, nothing else.
  assert.match(PANEL, /const images = product\?\.images \?\? \[\]/);
  // And the server checks membership before storing it.
  assert.match(FORMAT, /images\.includes\(card\.imageUrl\)/);
});

test("THE AI BUTTON WRITES EITHER FIELD, and asks the server for one product", () => {
  assert.match(PANEL, /generate\(index, "headline"\)/);
  assert.match(PANEL, /generate\(index, "description"\)/);
  assert.match(PANEL, /JSON\.stringify\(\{ shopifyProductRef: card\.shopifyProductRef, field \}\)/);
});

test("THE GENERATED COPY IS PRODUCT-SPECIFIC AND STORE-GROUNDED", () => {
  // Both pools, and both from the merchant's own data: this product's facts and
  // what the crawl established about the shop. A model given only a title
  // writes copy that would fit any shop.
  assert.match(DESCRIBE_ROUTE, /subjectGrounding\(/);
  assert.match(DESCRIBE_ROUTE, /loadStoreContext\(workspace\._id\)/);
  assert.match(DESCRIBE_ROUTE, /storeGroundingFromContext\(storeContext\)/);
  assert.match(DESCRIBE_ROUTE, /storeFacts: store\?\.productFacts \?\? \[\]/);
  assert.match(DESCRIBE_ROUTE, /niche: storeContext\?\.niche \?\? null/);

  // Policies stay empty — the crawl extracts none, so no policy claim can trace
  // to anything (D60) — and the route never names `businessKind`, which §1
  // guards most closely. Both live in the grounding module it calls.
  const GROUNDING = source("lib/creative/store-grounding.ts");
  assert.match(GROUNDING, /policies: \[\]/);
  assert.doesNotMatch(DESCRIBE_ROUTE, /businessKind/);
});

test("THERE IS ONE `What are you advertising?`, NOT TWO", () => {
  // The reported confusion: two panels asked the same question under the same
  // heading and showed DIFFERENT answers — one a chosen product, the other
  // "0 selected". The kind, the products and the cards are one decision now.
  assert.doesNotMatch(WORKSPACE, /<AdSubjectPanel/);
  assert.equal(PANEL.match(/What are you advertising\?/g)?.length, 1);
  // The kinds live with the selection, so choosing "Service" and choosing a
  // product cannot be two separate, disagreeing states.
  assert.match(PANEL, /subjectKind === "shopify_product"/);
  assert.match(PANEL, /onSubjectChange\(\{ kind: option\.kind/);
});

test("A CAROUSEL DOES NOT ASK FOR AN AD-LEVEL HEADLINE AND DESCRIPTION", () => {
  // Each card carries its own and that is what Meta sends, so asking again here
  // would be the same two fields twice with only one of them used.
  assert.match(WORKSPACE, /format === "carousel" \? \(/);
  assert.match(WORKSPACE, /Each carousel card has its own headline and description/);
  // And the validator is told the format, so it stops requiring a pair that
  // nothing would send — otherwise hiding the fields would block the save.
  assert.match(AD_ROUTE, /format: format\.format,/);
  const PLAN = source("lib/meta-ads/ad-plan.ts");
  assert.match(PLAN, /if \(format === "carousel"\) return true;/);
  assert.match(PLAN, /const carousel = input\.format === "carousel"/);
});

test("THE DUPLICATE SUMMARY IS GONE, AND SO IS THE IMAGE SECTION THIS PHASE", () => {
  // "What this ad will send" repeated what the fields above already showed.
  assert.doesNotMatch(WORKSPACE, /What this ad will send/);
  assert.doesNotMatch(WORKSPACE, /SummaryRow/);

  // THE PICKER IS OUT FOR REWORK, so the editor mounts none and takes no
  // `media` prop — a slot with nothing to put in it is a prop every caller has
  // to pass `null` to. The panel FILE and its routes are untouched and come
  // back next phase; this asserts the editor does not render one, not that the
  // feature was deleted.
  assert.doesNotMatch(WORKSPACE, /\{media\}/);
  assert.doesNotMatch(WORKSPACE, /media: React\.ReactNode/);
  assert.doesNotMatch(WORKSPACE, /What the ad shows/);
});

test("THE PER-CARD WORDS ARE A CAROUSEL CONTROL — a single-image ad says them once", () => {
  // Meta takes the headline and description from EACH CARD on a carousel and
  // from the AD on a single-image ad, so a single-image card offering its own
  // pair was the same two fields asked twice with only one of them sent.
  // MATCHED AS A STRUCTURE, NOT AS A NEARBY STRING. The first version of this
  // took the closest preceding `format === "carousel"`, which the per-card
  // limits hint above also has — so replacing the guard with `true` still
  // passed. It asserts the guard that actually WRAPS the two fields.
  const cards = PANEL.slice(PANEL.indexOf("Carousel cards — one per product"));
  assert.match(
    cards,
    /\{format === "carousel" \? \(\s*<>\s*<CardField\s+label="Headline"/,
    "the card headline and description must sit behind a carousel guard",
  );
  assert.match(cards, /<CardField\s+label="Description"[\s\S]{0,900}?<\/>\s*\) : null\}/);

  // The AD-LEVEL pair still renders for a single-image ad, which is the pair
  // the launch actually sends.
  assert.match(WORKSPACE, /format === "carousel" \? \(/);
  assert.match(WORKSPACE, /id=\{FIELD_IDS\.headline\}/);
  assert.match(WORKSPACE, /id=\{FIELD_IDS\.description\}/);
});

test("THE SERVER RUNS THE SAME VALIDATOR THE EDITOR DOES", () => {
  assert.match(PANEL, /validateAdFormat\(\{ format, cards \}\)/);
  assert.match(AD_ROUTE, /validateAdFormat\(plan, known\)/);
  assert.match(AD_ROUTE, /validateAdFormat\(format, catalogue\)/);
  // And the numbers are defined exactly once, in the module both import.
  assert.match(FORMAT, /export const CARD_HEADLINE_MAX = 45;/);
  assert.match(FORMAT, /export const CARD_DESCRIPTION_MAX = 18;/);
  for (const text of [PANEL, AD_ROUTE]) {
    assert.doesNotMatch(text, /\b45\b\s*[,;)]/, "a limit must not be restated");
  }
});

test("A SAVE THAT BREAKS A LIMIT IS REFUSED BY THE SERVER, with the problem named", () => {
  assert.match(AD_ROUTE, /if \(problems\.length > 0\)/);
  assert.match(AD_ROUTE, /status: 400/);
  assert.match(AD_ROUTE, /cardIndex: problems\[0\]\.index/);
});

test("EVERY CARD'S PRODUCT IS RESOLVED BY A WORKSPACE-SCOPED READ", () => {
  // A card names a product by id, and a document id is never an authorization
  // check — so the reference is turned into a row before it is accepted.
  assert.match(AD_ROUTE, /findShopifyProductForWorkspace\(id, ref\)/);
  assert.match(AD_ROUTE, /findShopifyProductForWorkspace\(workspaceId, ref\)/);
  assert.match(AD_ROUTE, /new Set\(/);
});

// ── the link is read, never built ──────────────────────────────────────────

test("NOTHING ANYWHERE BUILDS A PRODUCT URL", () => {
  // The rule that matters most here: a card's link is whatever the synced row
  // holds. No template, no handle concatenation, on either side.
  for (const [name, text] of [
    ["ad-format", FORMAT],
    ["panel", PANEL],
    ["ad route", AD_ROUTE],
  ] as const) {
    assert.doesNotMatch(text, /\/products\//, `${name} must not build a product path`);
    assert.doesNotMatch(text, /myshopify/, `${name} must not name a shop host`);
    assert.doesNotMatch(text, /\bhandle\b/, `${name} must not read a handle`);
  }
  // It is read off the row, and absent when the row has none.
  assert.match(FORMAT, /productUrl: product\?\.productUrl \?\? null/);
});

test("THE EDITOR SENDS ONLY CHOICES, never the product's own data", () => {
  // A card carries a reference, two strings the merchant typed, and WHICH photo
  // they picked. `imageUrl` is a choice among the product's own images and the
  // server checks it against the row — everything else about the product (its
  // title, price and above all its LINK) is read server-side and never travels
  // from the browser, where it would be a claim to trust or re-check.
  const body = WORKSPACE.slice(WORKSPACE.indexOf("cards: cards.map("));
  const sent = body.slice(0, 340);
  assert.match(sent, /shopifyProductRef: card\.shopifyProductRef/);
  assert.match(sent, /headline: card\.headline\.trim\(\)/);
  assert.match(sent, /imageUrl: card\.imageUrl/);
  for (const forbidden of ["productUrl", "productTitle", "price"]) {
    assert.doesNotMatch(sent, new RegExp(forbidden), `must not send ${forbidden}`);
  }
  // And the choice is validated against the catalogue on the server.
  assert.match(FORMAT, /images\.includes\(card\.imageUrl\)/);
});

// ── the format is part of the ad, not a second writer ──────────────────────

test("THE FORMAT SAVES THROUGH THE AD'S OWN PUT — one door, one Save", () => {
  assert.match(WORKSPACE, /format,\s*\n\s*cards: cards\.map\(/);
  // The panel itself never writes: it reports changes upward.
  assert.doesNotMatch(PANEL, /method: "PUT"/);
  assert.doesNotMatch(PANEL, /setMetaAdSettings/);
});

test("THE SUBJECT FOLLOWS THE FIRST SELECTED PRODUCT", () => {
  // The selection IS the ad, so its first product is what the ad advertises —
  // which is what keeps the grounding, the media panel and the policy review
  // working off `shopifyProductRef` without any of them learning about cards,
  // and what stops a carousel being saved with no subject at all.
  // THE RULE MOVED INTO `subjectForSave`, and it moved BEFORE the subject is
  // validated — where it sat after, a fresh save was refused with "choose which
  // product this ad is for" while a product was selected, and nothing persisted.
  // The rule itself is unit-tested in `lib/shopify/ad-subject.test.ts`.
  assert.match(AD_ROUTE, /subjectForSave\(/);
  assert.match(AD_ROUTE, /cardsForSubject = plan\.cards/);
  assert.match(AD_ROUTE, /shopifyProductRef: subject\.shopifyProductRef/);
  // And the first card is what that subject is, in the one function that says so.
  assert.match(SUBJECT, /shopifyProductRef: cards\[0\]\.shopifyProductRef/);
  // And an empty selection stores no cards at all.
  assert.match(AD_ROUTE, /cards: plan\.cards\.length > 0 \? plan\.cards : null/);
});

// ── the per-card description proposes ──────────────────────────────────────

test("GENERATING A DESCRIPTION FILLS THE FIELD; IT DOES NOT SAVE", () => {
  // D59 at card scale. The route returns a string and writes nothing.
  assert.doesNotMatch(DESCRIBE_ROUTE, /setMetaAdSettings|setMetaAdCreative|findOneAndUpdate/);
  assert.match(DESCRIBE_ROUTE, /text: copy\.description/);
  // And the editor puts it in the field the merchant is looking at.
  assert.match(PANEL, /payload\.text/);
});

test("THE REQUEST NAMES A PRODUCT AND NOTHING ELSE", () => {
  const schema = DESCRIBE_ROUTE.slice(
    DESCRIBE_ROUTE.indexOf("const bodySchema"),
    DESCRIBE_ROUTE.indexOf("export async function POST"),
  );
  assert.match(schema, /shopifyProductRef:/);
  // `field` names WHICH of the card's two fields to write — a closed set of
  // two, not free text and not a prompt.
  assert.match(schema, /field: z\.enum\(\["headline", "description"\]\)/);
  for (const forbidden of ["prompt", "facts", "title", "system", "storeFacts", "niche"]) {
    assert.doesNotMatch(schema, new RegExp(`\\b${forbidden}\\b`), `must not accept ${forbidden}`);
  }
  // The facts are built server-side from that one row.
  assert.match(DESCRIBE_ROUTE, /findShopifyProductForWorkspace\(/);
  assert.match(DESCRIBE_ROUTE, /subjectGrounding\(/);
  assert.match(DESCRIBE_ROUTE, /productFacts: grounding\.productFacts/);
});

test("the description route authorizes first, like every other one", () => {
  // Phase 8: session + workspace are one call, `requireWorkspace(request)` (S3), and it runs
  // before the body is read or any row is looked up.
  const access = DESCRIBE_ROUTE.indexOf("requireWorkspace(request)");
  assert.ok(access > 0, "it must know who is asking");
  assert.ok(access < DESCRIBE_ROUTE.indexOf("findMetaPipeline("), "before it reads a row");
  assert.ok(access < DESCRIBE_ROUTE.indexOf("request.json("), "before it reads the body");
});

// ── what is NOT built ──────────────────────────────────────────────────────

test("ONLY TWO FORMATS EXIST, and Dynamic Creative is not one of them", () => {
  const vocabulary = source("lib/domain/vocabulary.ts");
  assert.match(
    vocabulary,
    /export const META_AD_FORMAT_VALUES = \["single_image", "carousel"\] as const;/,
  );
  assert.doesNotMatch(PANEL, /Dynamic Creative/);
});

test("THE FORMAT STEP STILL SENDS NOTHING — the launch is what sends it", () => {
  // This test used to assert the LAUNCH was untouched, because the carousel
  // payload was a separate change and "a launch that silently sent one card
  // would be the worse failure". That change has since been made: the launch
  // reads the stored format and builds `child_attachments` from it, and
  // refuses rather than downgrading. So the property moved rather than went —
  // what must stay true is that this STEP is a store, not a send.
  assert.doesNotMatch(PANEL, /createMetaObject|callMetaGraph|child_attachments/);
  assert.doesNotMatch(AD_ROUTE, /createMetaObject|child_attachments/);

  // And the launch now reads it, which is what makes a carousel a carousel.
  const launch = source("lib/meta-ads/launch.ts");
  assert.match(launch, /adFormatFromRow/);
  assert.match(launch, /ports\.resolveCards\(/);
  assert.match(launch, /if \(!resolution\.ok\)/);
});
