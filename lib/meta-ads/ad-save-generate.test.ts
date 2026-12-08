import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dirname, "..", "..");

/** Source with comments stripped — a scanner must never match an explanation. */
function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const AD_ROUTE = source(
  "app/api/meta-pipelines/[metaPipelineId]/ad/route.ts",
);
const GENERATE_ROUTE = source(
  "app/api/meta-pipelines/[metaPipelineId]/creative/generate/route.ts",
);
const CARD_ROUTE = source(
  "app/api/meta-pipelines/[metaPipelineId]/ad/card-description/route.ts",
);
const EDITOR = source("components/campaigns/ad/AdWorkspace.tsx");

// ─────────────────────────────────────────────────────────────────────────────
// TWO BUGS, AND THE WIRING THAT FIXED THEM.
//
// 1. A SAVE REFUSED ITSELF. The product picker writes CARDS and never touches
//    the subject, so the editor sent `shopify_product` with a null product
//    reference the moment anything was selected. The subject was validated
//    BEFORE the block that derives it from the cards, so the save 400'd and the
//    selection never persisted — which is what a merchant saw as "it does not
//    save". The rules themselves are unit-tested in `ad-subject.test.ts`; what
//    is asserted here is the ORDER, which is the half that was wrong.
//
// 2. A CAROUSEL WAS GROUNDED IN ONE PRODUCT. The shared primary text runs above
//    every card, and only the subject's product reached the brief.
// ─────────────────────────────────────────────────────────────────────────────

// ── 1. the save persists the selection ───────────────────────────────────────

test("THE CARDS ARE RESOLVED BEFORE THE SUBJECT IS VALIDATED", () => {
  // The bug was purely ordering: both blocks existed and the wrong one ran
  // first. A `validateSubject` above the card resolution is the regression.
  const cardsResolved = AD_ROUTE.indexOf("validateAdFormat(plan, known)");
  const subjectValidated = AD_ROUTE.indexOf("validateSubject(subject)");
  assert.ok(cardsResolved > 0 && subjectValidated > 0, "both checks must exist");
  assert.ok(
    cardsResolved < subjectValidated,
    "the cards must be resolved before the subject they derive",
  );
});

test("THE SUBJECT IS DERIVED FROM THE SAVED CARDS, through the one shared rule", () => {
  assert.match(AD_ROUTE, /subjectForSave\(/);
  assert.match(AD_ROUTE, /cardsForSubject = plan\.cards/);
  // And the route does not re-implement the rule beside the function that owns
  // it — one implementation, so the save and its tests cannot disagree.
  assert.doesNotMatch(AD_ROUTE, /cards\[0\]\.shopifyProductRef/);
});

test("A PRODUCT REFERENCE IS STILL TURNED INTO A ROW BEFORE IT IS STORED", () => {
  // Deriving the subject from a card must not skip the workspace-scoped read: a
  // document id is never an authorization check (invariant 3).
  assert.match(AD_ROUTE, /findShopifyProductForWorkspace\(id, subject\.shopifyProductRef\)/);
  assert.match(AD_ROUTE, /findShopifyProductForWorkspace\(id, ref\)/);
});

test("A COPY-ONLY SAVE STILL LEAVES THE STORED SELECTION ALONE", () => {
  // `cardsForSubject` is only set inside the format block, so a client that
  // sends no format and no cards cannot have its subject rewritten.
  const block = AD_ROUTE.slice(
    AD_ROUTE.indexOf("let cardsForSubject"),
    AD_ROUTE.indexOf("validateSubject(subject)"),
  );
  assert.match(block, /if \(input\.format !== undefined \|\| input\.cards !== undefined\)/);
  assert.match(block, /cardsForSubject = plan\.cards/);
  assert.equal(
    block.split("cardsForSubject = ").length - 1,
    1,
    "the cards are established in exactly one place",
  );
});

test("THE CARD SCHEMA ACCEPTS THE CHOSEN PHOTO — zod strips what it does not declare", () => {
  // The editor has always sent `imageUrl`; the schema did not declare it, so
  // every save silently reset each card to the product's first image.
  const schema = AD_ROUTE.slice(AD_ROUTE.indexOf("cards: z"), AD_ROUTE.indexOf("async function"));
  assert.match(schema, /imageUrl: z\.string\(\)/);
  assert.match(EDITOR, /imageUrl: card\.imageUrl/);
});

test("THERE IS STILL ONE WRITER, and the editor holds no second persistence path", () => {
  // One PUT carries the copy, the subject, the format and the cards; the
  // selection has no Save of its own and no route of its own.
  assert.equal(EDITOR.split('method: "PUT"').length - 1, 1);
  assert.match(EDITOR, /\$\{base\}\/ad`/);
  assert.match(AD_ROUTE, /await setMetaAdSettings\(id, metaPipelineId, \{/);
  assert.equal(AD_ROUTE.split("await setMetaAdSettings(").length - 1, 1);
});

test("THE SERVER'S ANSWER IS WHAT THE EDITOR HYDRATES FROM", () => {
  // The PUT returns the same `present()` view the page renders, and the editor
  // adopts it — so nothing on screen is client state the server did not confirm.
  assert.match(AD_ROUTE, /const view = await present\(id, authorized\.pipeline/);
  assert.match(AD_ROUTE, /return NextResponse\.json\(view\)/);
  assert.match(EDITOR, /if \(payload\) setView\(payload\)/);
  assert.match(EDITOR, /router\.refresh\(\)/);
});

// ── 2. generation is grounded in every selected product ──────────────────────

test("A CAROUSEL'S BRIEF IS BUILT FROM EVERY SELECTED PRODUCT", () => {
  assert.match(GENERATE_ROUTE, /carouselGrounding\(cardProducts\)/);
  assert.match(GENERATE_ROUTE, /adFormat\.cards\.map\(/);
  // Every one of them is read with the workspace-scoped lookup, not trusted
  // from the stored row.
  assert.match(
    GENERATE_ROUTE,
    /findShopifyProductForWorkspace\(workspace\._id, card\.shopifyProductRef\)/,
  );
});

test("ANY UNRESOLVED SELECTED PRODUCT IS A STATED REFUSAL, never a fall back to the shop's niche", () => {
  // The fallbacks below it would have carried on with the store grounding, and
  // the merchant would have got copy about "homeware" above products the app
  // could not read — or a carousel missing a card's worth of evidence entirely.
  // Nothing is spent: the refusal precedes the enqueue. Stricter than "none of
  // them resolved": ONE missing product is enough to refuse, because a partial
  // read still leaves a card with nothing to write from.
  assert.match(GENERATE_ROUTE, /const unresolvedCount = cardProducts\.filter\(\(product\) => product === null\)\.length;/);
  assert.match(GENERATE_ROUTE, /adFormat\.cards\.length > 0 && unresolvedCount > 0/);
  assert.match(GENERATE_ROUTE, /status: 409/);
  const refusal = GENERATE_ROUTE.indexOf("unresolvedCount > 0");
  assert.ok(refusal > 0 && refusal < GENERATE_ROUTE.indexOf("enqueueWorkspaceJob("));
});

test("THE STORE'S OWN GROUNDING IS ADDED, never replaced by the products — single subject", () => {
  // Both pools are the merchant's own material, so a claim may trace to either
  // and the checker gets MORE real evidence rather than a narrower pool. This
  // is the single-product path only; a carousel's shared pool is the store's
  // alone, because each product's own facts travel separately as `brief.cards`
  // (checked below) rather than being duplicated into this flat one.
  assert.match(
    GENERATE_ROUTE,
    /: \[\.\.\.\(chosen\?\.productFacts \?\? \[\]\), \.\.\.\(grounding\?\.productFacts \?\? \[\]\)\]/,
  );
  assert.match(GENERATE_ROUTE, /buildStoreGrounding\(/);
});

test("A CAROUSEL'S SHARED FACTS ARE THE STORE'S ALONE — each card's own facts travel separately", () => {
  // Duplicating every card's facts into the flat pool AND into `brief.cards`
  // would grow the job payload with the same sentences twice, for a run whose
  // card count can reach ten. `generateMetaCopy` unions `brief.cards` back in
  // when it checks the shared primary text (`copy-generation.test.ts`).
  assert.match(
    GENERATE_ROUTE,
    /adFormat\.cards\.length > 0\s*\n\s*\? \(grounding\?\.productFacts \?\? \[\]\)/,
  );
});

test("EACH CAROUSEL CARD CARRIES ITS OWN PRODUCT'S FACTS, addressed by its exact reference", () => {
  assert.match(GENERATE_ROUTE, /const cardBriefs =/);
  assert.match(GENERATE_ROUTE, /shopifyProductRef: card\.shopifyProductRef,/);
  assert.match(GENERATE_ROUTE, /title: product\.title,/);
  assert.match(GENERATE_ROUTE, /facts: g\?\.productFacts \?\? \[\],/);
  // Sent to the queue only when there is at least one — a single-image
  // request's payload carries no `cards` key at all.
  assert.match(GENERATE_ROUTE, /\.\.\.\(brief\.cards && brief\.cards\.length > 0 \? \{ cards: brief\.cards \} : \{\}\)/);
});

test("EACH CARD'S OWN COPY IS WRITTEN FROM THAT CARD'S OWN PRODUCT", () => {
  // The per-card generator grounds on the product it was asked about plus what
  // the crawl established about the shop, and refuses when there is nothing
  // recorded to write from rather than writing something that fits any shop.
  assert.match(CARD_ROUTE, /subjectGrounding\(/);
  assert.match(CARD_ROUTE, /productFacts: grounding\.productFacts/);
  assert.match(CARD_ROUTE, /storeFacts: store\?\.productFacts \?\? \[\]/);
  assert.match(CARD_ROUTE, /niche: storeContext\?\.niche \?\? null/);
  assert.match(CARD_ROUTE, /if \(!grounding\)/);
  assert.match(CARD_ROUTE, /status: 409/);
});

test("A CARD REPLY OVER META'S LIMIT IS REFUSED, never clipped", () => {
  // 45 and 18 are enforced on the reply itself — `parseCardCopy` returns
  // `too_long` — so a card never silently ships copy nobody wrote.
  const parse = source("lib/creative/card-description.ts");
  assert.match(parse, /charLength\(description\) > LIMITS\[field\]/);
  assert.match(parse, /code: "too_long"/);
  assert.doesNotMatch(parse, /\.slice\(0, LIMITS/);
  assert.match(CARD_ROUTE, /if \(!copy\.ok\)/);
});

test("GENERATION STAYS A PROPOSAL — nothing here writes the ad", () => {
  // D59, unchanged by either fix: the generator enqueues and returns a batch;
  // applying one goes through the ad's own save.
  assert.doesNotMatch(GENERATE_ROUTE, /setMetaAdCreative|setMetaCreative|setMetaAdSettings/);
  assert.match(GENERATE_ROUTE, /enqueueWorkspaceJob\(/);
});
