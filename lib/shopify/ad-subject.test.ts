import { test } from "node:test";
import assert from "node:assert/strict";

import {
  AD_SUBJECT_KIND_VALUES,
  EMPTY_SUBJECT,
  isAdSubjectKind,
  subjectFromRow,
  subjectGrounding,
  subjectForSave,
  carouselGrounding,
  validateSubject,
  type SubjectProductRow,
} from "./ad-subject";
import { describeStored, describeSyncStatus, SYNC_UNCLAIMED_GRACE_MS } from "./sync-status";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT AN AD IS ADVERTISING, AND WHAT A SYNC IS DOING.
//
// Both pure, both the judgement the UI renders rather than makes. The property
// this file exists for above every other: **a subject that was never chosen
// must leave the existing behaviour byte-identical** — every ad written before
// this phase has none.
// ─────────────────────────────────────────────────────────────────────────────

const PRODUCT: SubjectProductRow = {
  _id: "row-1",
  title: "Stoneware mug",
  description: "Hand-thrown in Stoke.",
  priceMinMicros: 24_000_000,
  priceMaxMicros: 24_000_000,
  currencyCode: "GBP",
  productUrl: "https://shop.example.com/products/mug",
};

// ── the default is the old behaviour ─────────────────────────────────────────

test("A ROW WITH NO SUBJECT IS `unspecified`, and adds nothing to the brief", () => {
  // The whole compatibility guarantee in one test: every ad written before this
  // phase reads this way, and `subjectGrounding` returning null is what leaves
  // the generated brief exactly as it was.
  assert.deepEqual(subjectFromRow(null), EMPTY_SUBJECT);
  assert.deepEqual(subjectFromRow({}), EMPTY_SUBJECT);
  assert.deepEqual(subjectFromRow({ subjectKind: null }), EMPTY_SUBJECT);
  assert.equal(subjectGrounding(EMPTY_SUBJECT, null), null);
  assert.equal(subjectGrounding(EMPTY_SUBJECT, PRODUCT), null);
});

test("an unrecognised stored kind degrades to `unspecified` rather than throwing", () => {
  // A row written by a later build must not crash an older one.
  assert.equal(subjectFromRow({ subjectKind: "something_new" }).kind, "unspecified");
  assert.equal(isAdSubjectKind("shopify_product"), true);
  assert.equal(isAdSubjectKind("nonsense"), false);
  assert.equal(isAdSubjectKind(null), false);
});

test("the kind vocabulary is the four this phase defines", () => {
  assert.deepEqual([...AD_SUBJECT_KIND_VALUES], [
    "unspecified",
    "shopify_product",
    "custom_product",
    "service",
  ]);
});

// ── the reference is only read for the kind that owns it ─────────────────────

test("ONLY A SHOPIFY SUBJECT CARRIES A PRODUCT REFERENCE", () => {
  // A row that changed kind without clearing it would keep pointing at
  // something the merchant is no longer advertising.
  const row = { subjectKind: "service", shopifyProductRef: "row-1", subjectLabel: "Fitting" };
  const subject = subjectFromRow(row);
  assert.equal(subject.kind, "service");
  assert.equal(subject.shopifyProductRef, null);
  assert.equal(subject.label, "Fitting");
});

test("only a labelled kind carries a label", () => {
  const subject = subjectFromRow({
    subjectKind: "shopify_product",
    shopifyProductRef: "row-1",
    subjectLabel: "left over",
  });
  assert.equal(subject.shopifyProductRef, "row-1");
  assert.equal(subject.label, null);
});

test("a blank reference or label reads as absent, never as an empty string", () => {
  assert.equal(
    subjectFromRow({ subjectKind: "shopify_product", shopifyProductRef: "   " }).shopifyProductRef,
    null,
  );
  assert.equal(subjectFromRow({ subjectKind: "service", subjectLabel: "  " }).label, null);
});

// ── validation refuses a half-made decision ──────────────────────────────────

test("A SHOPIFY SUBJECT WITH NO PRODUCT IS REFUSED, not silently ignored", () => {
  // Storing it would leave the generator reading a kind it cannot act on: it
  // would fall back to the derived subject and the merchant would never learn
  // their choice had not taken.
  const problems = validateSubject({
    kind: "shopify_product",
    shopifyProductRef: null,
    label: null,
  });
  assert.equal(problems.length, 1);
  assert.equal(problems[0].field, "shopifyProductRef");
});

test("a blank label is NOT a problem — it is a real state", () => {
  // "Custom product" with no name still tells the generator this is a product
  // rather than a service, which is more than `unspecified` says.
  for (const kind of ["custom_product", "service"] as const) {
    assert.deepEqual(validateSubject({ kind, shopifyProductRef: null, label: null }), []);
  }
  assert.deepEqual(validateSubject(EMPTY_SUBJECT), []);
});

// ── grounding from a chosen product ──────────────────────────────────────────

test("A CHOSEN PRODUCT BECOMES THE SUBJECT AND CONTRIBUTES ITS OWN FACTS", () => {
  const grounding = subjectGrounding(
    { kind: "shopify_product", shopifyProductRef: "row-1", label: null },
    PRODUCT,
  );
  assert.ok(grounding);
  assert.equal(grounding.subject, "Stoneware mug");
  // Every fact restates a field Shopify returned. Nothing is invented.
  assert.ok(grounding.productFacts.some((fact) => fact.includes("Stoneware mug")));
  assert.ok(grounding.productFacts.some((fact) => fact.includes("Hand-thrown in Stoke")));
  assert.ok(grounding.productFacts.some((fact) => fact.includes("GBP 24")));
});

test("A REFERENCE WITH NO ROW ADDS NOTHING", () => {
  // A product deleted from the store between the selection and the generation
  // must not become a subject built from an id — that would be a claim about an
  // item nobody can read.
  assert.equal(
    subjectGrounding({ kind: "shopify_product", shopifyProductRef: "gone", label: null }, null),
    null,
  );
});

test("NO CURRENCY SYMBOL IS INVENTED, and an unpriced product states no price", () => {
  const noCurrency = subjectGrounding(
    { kind: "shopify_product", shopifyProductRef: "row-1", label: null },
    { ...PRODUCT, currencyCode: null },
  );
  assert.ok(noCurrency?.productFacts.some((fact) => /listed at 24\b/.test(fact)));
  for (const fact of noCurrency?.productFacts ?? []) {
    assert.doesNotMatch(fact, /[£$€₹]/, "a symbol was invented");
  }

  const unpriced = subjectGrounding(
    { kind: "shopify_product", shopifyProductRef: "row-1", label: null },
    { ...PRODUCT, priceMinMicros: null, priceMaxMicros: null },
  );
  assert.ok(unpriced);
  assert.equal(
    unpriced.productFacts.some((fact) => /listed/.test(fact)),
    false,
    "an unpriced product must state no price",
  );
});

test("a price RANGE is stated as a range", () => {
  const grounding = subjectGrounding(
    { kind: "shopify_product", shopifyProductRef: "row-1", label: null },
    { ...PRODUCT, priceMinMicros: 24_000_000, priceMaxMicros: 36_500_000 },
  );
  assert.ok(grounding?.productFacts.some((fact) => fact.includes("from GBP 24 to GBP 36.50")));
});

test("A LABEL IS A SUBJECT, NEVER A FACT", () => {
  // Treating it as evidence would let a merchant's own headline license itself
  // past the grounding checker.
  for (const kind of ["custom_product", "service"] as const) {
    const grounding = subjectGrounding(
      { kind, shopifyProductRef: null, label: "Kitchen fitting" },
      null,
    );
    assert.equal(grounding?.subject, "Kitchen fitting");
    assert.deepEqual(grounding?.productFacts, []);
  }
});

test("a labelled kind with no label adds nothing, so the old derivation stands", () => {
  for (const kind of ["custom_product", "service"] as const) {
    assert.equal(subjectGrounding({ kind, shopifyProductRef: null, label: null }, null), null);
  }
});

// ── sync status ──────────────────────────────────────────────────────────────

const STORED_IDLE = {
  status: "idle",
  lastSyncedAt: null,
  errorCode: null,
  errorMessage: null,
  productCount: null,
};

const NOW = new Date("2026-09-22T10:00:00Z");

test("A JOB NOTHING CLAIMS IS NAMED, not waited on forever", () => {
  // The hole this closes: a queued job and an idle deployment look identical
  // from outside, because `JobRun` is written by the worker's CLAIM.
  const queued = describeSyncStatus({
    run: null,
    stored: STORED_IDLE,
    enqueuedAt: new Date(NOW.getTime() - 5_000),
    now: NOW,
  });
  assert.equal(queued.state, "queued");
  assert.equal(queued.polling, true);
  assert.equal(queued.busy, true);

  const stalled = describeSyncStatus({
    run: null,
    stored: STORED_IDLE,
    enqueuedAt: new Date(NOW.getTime() - SYNC_UNCLAIMED_GRACE_MS - 1),
    now: NOW,
  });
  assert.equal(stalled.state, "not_started");
  assert.equal(stalled.polling, false, "it must stop asking");
  assert.equal(stalled.busy, false, "and the button must become pressable again");
  assert.match(stalled.detail, /worker is not running/i);
  // AND IT SAYS NOTHING WAS LOST.
  assert.match(stalled.detail, /still here/i);
});

test("a claimed run is RUNNING and keeps polling", () => {
  const status = describeSyncStatus({
    run: { status: "claimed" },
    stored: STORED_IDLE,
    enqueuedAt: new Date(NOW.getTime() - 5_000),
    now: NOW,
  });
  assert.equal(status.state, "running");
  assert.equal(status.polling, true);
  assert.equal(status.busy, true);
});

test("a finished run reports the STORED OUTCOME, not the claim row", () => {
  // The claim says the job ended; it does not say what it concluded.
  const status = describeSyncStatus({
    run: { status: "succeeded" },
    stored: { ...STORED_IDLE, status: "success", productCount: 12 },
    enqueuedAt: new Date(NOW.getTime() - 60_000),
    now: NOW,
  });
  assert.equal(status.state, "success");
  assert.equal(status.polling, false);
  assert.match(status.detail, /12 products available/);
});

test("PARTIAL IS NOT REPORTED AS SUCCESS", () => {
  const status = describeStored({ ...STORED_IDLE, status: "partial", productCount: 40 });
  assert.equal(status.state, "partial");
  assert.notEqual(status.label, "Products synced");
  assert.match(status.detail, /did not reach the end/i);
  assert.match(status.detail, /may be missing/i);
});

test("a failure shows OUR sentence and says the last good data stands", () => {
  const status = describeStored({
    status: "failed",
    lastSyncedAt: "2026-09-21T10:00:00Z",
    errorCode: "network",
    errorMessage: "Shopify could not be reached just now.",
    productCount: 5,
  });
  assert.equal(status.state, "failed");
  assert.match(status.detail, /could not be reached/);
  assert.match(status.detail, /last successful sync are still here/i);
  assert.equal(status.polling, false);
});

test("a failure with NO previous sync says so rather than implying one", () => {
  const status = describeStored({
    status: "failed",
    lastSyncedAt: null,
    errorCode: "invalid_grant",
    errorMessage: "Reconnect the store.",
    productCount: null,
  });
  assert.match(status.detail, /No products have been read/i);
});

test("never synced is its own state, and zero products is a real answer", () => {
  assert.equal(describeStored(STORED_IDLE).state, "never_synced");
  // ABSENCE IS ABSENCE: a count nobody recorded is not zero products.
  assert.match(describeStored({ ...STORED_IDLE, status: "success" }).detail, /not recorded/i);
  assert.match(
    describeStored({ ...STORED_IDLE, status: "success", productCount: 0 }).detail,
    /No products came back/i,
  );
  assert.match(
    describeStored({ ...STORED_IDLE, status: "success", productCount: 1 }).detail,
    /1 product available/,
  );
});

test("NO SYNC SENTENCE LEAKS A TOKEN, A URL OR A SHOP SECRET", () => {
  const views = [
    describeStored(STORED_IDLE),
    describeStored({ ...STORED_IDLE, status: "success", productCount: 3 }),
    describeStored({ ...STORED_IDLE, status: "partial", productCount: 3 }),
    describeStored({
      status: "failed",
      lastSyncedAt: null,
      errorCode: "invalid_grant",
      errorMessage: "Reconnect the store.",
      productCount: null,
    }),
    describeSyncStatus({
      run: null,
      stored: STORED_IDLE,
      enqueuedAt: new Date(NOW.getTime() - 60_000),
      now: NOW,
    }),
  ];
  for (const view of views) {
    const prose = `${view.label} ${view.detail}`;
    assert.doesNotMatch(prose, /shpat_|X-Shopify|apiSecret|access.?token/i);
    assert.doesNotMatch(prose, /https?:\/\//);
  }
});

test("only an in-flight run is BUSY — the button is pressable otherwise", () => {
  for (const stored of ["idle", "success", "partial", "failed"]) {
    assert.equal(describeStored({ ...STORED_IDLE, status: stored }).busy, false, stored);
  }
});

// ── the selection IS the subject ─────────────────────────────────────────────

const OTHER: SubjectProductRow = {
  _id: "row-2",
  title: "Linen apron",
  description: "Stonewashed, made in Leeds.",
  priceMinMicros: 38_000_000,
  priceMaxMicros: 52_000_000,
  currencyCode: "GBP",
  productUrl: "https://shop.example.com/products/apron",
};

test("A SAVE THAT CARRIES CARDS TAKES ITS SUBJECT FROM THE FIRST ONE", () => {
  // THE REPORTED BUG. The picker writes cards and never touches the subject, so
  // the editor sent `shopify_product` with a NULL reference the moment anything
  // was selected — and the save was refused with "choose which product this ad
  // is for" while a product was plainly selected on screen. Nothing persisted.
  const input = { subjectKind: "shopify_product", shopifyProductRef: null, subjectLabel: null };

  const single = subjectForSave(input, [{ shopifyProductRef: "row-1" }]);
  assert.equal(single.kind, "shopify_product");
  assert.equal(single.shopifyProductRef, "row-1");
  assert.deepEqual(validateSubject(single), [], "the save must no longer be refused");

  // A carousel's subject is the card Meta shows FIRST, in the merchant's order.
  const carousel = subjectForSave(input, [
    { shopifyProductRef: "row-2" },
    { shopifyProductRef: "row-1" },
  ]);
  assert.equal(carousel.shopifyProductRef, "row-2");
  assert.deepEqual(validateSubject(carousel), []);
});

test("the cards WIN over a stale reference the editor was still holding", () => {
  // The editor sends the subject it loaded with. After a re-pick that is last
  // save's product, and trusting it would advertise the wrong thing.
  const subject = subjectForSave(
    { subjectKind: "shopify_product", shopifyProductRef: "row-OLD", subjectLabel: null },
    [{ shopifyProductRef: "row-NEW" }],
  );
  assert.equal(subject.shopifyProductRef, "row-NEW");
});

test("WITH NO CARDS THE BODY'S OWN SUBJECT STANDS — the service path is untouched", () => {
  const service = subjectForSave(
    { subjectKind: "service", shopifyProductRef: null, subjectLabel: "Kitchen fitting" },
    [],
  );
  assert.equal(service.kind, "service");
  assert.equal(service.label, "Kitchen fitting");
  assert.equal(service.shopifyProductRef, null);

  // And a Shopify subject with neither a product nor a card is STILL refused:
  // this derives a subject from a selection, it does not invent one.
  const empty = subjectForSave(
    { subjectKind: "shopify_product", shopifyProductRef: null, subjectLabel: null },
    [],
  );
  assert.equal(validateSubject(empty).length, 1);
});

test("a card-derived subject carries no label — a Shopify ad reads its name from the row", () => {
  const subject = subjectForSave(
    { subjectKind: "custom_product", shopifyProductRef: null, subjectLabel: "My own words" },
    [{ shopifyProductRef: "row-1" }],
  );
  assert.equal(subject.kind, "shopify_product");
  assert.equal(subject.label, null);
});

// ── a carousel is grounded in EVERY selected product ─────────────────────────

test("A CAROUSEL'S BRIEF CARRIES EVERY SELECTED PRODUCT, not just the first", () => {
  const grounding = carouselGrounding([PRODUCT, OTHER]);
  assert.ok(grounding);

  // Both products are named in the subject, so the shared primary text is
  // written about the set rather than about whichever card came first.
  assert.match(grounding.subject ?? "", /Stoneware mug/);
  assert.match(grounding.subject ?? "", /Linen apron/);
  assert.match(grounding.subject ?? "", /carousel of 2 products/);

  // And BOTH contribute facts the grounding checker can trace a claim to.
  const all = grounding.productFacts.join("\n");
  assert.match(all, /Stoneware mug/);
  assert.match(all, /Linen apron/);
});

test("NOTHING IS INVENTED — every fact restates a field the store returned", () => {
  const grounding = carouselGrounding([PRODUCT, OTHER]);
  assert.ok(grounding);
  const all = grounding.productFacts.join("\n");

  // The merchant's own description and the price AS THE STORE STATES IT.
  assert.match(all, /Hand-thrown in Stoke\./);
  assert.match(all, /GBP 24/);
  // No currency symbol is invented, and no URL is put in the pool at all — an
  // ad must not learn a link from a fact it could then repeat.
  assert.doesNotMatch(all, /[£$€]/);
  assert.doesNotMatch(all, /https?:\/\//);

  // Every fact this returns is `subjectGrounding`'s own output, so there is one
  // implementation of what a product contributes.
  const one = subjectGrounding(
    { kind: "shopify_product", shopifyProductRef: PRODUCT._id, label: null },
    PRODUCT,
  );
  for (const fact of grounding.productFacts.filter((f) => f.includes("Stoneware mug"))) {
    assert.ok(one?.productFacts.includes(fact), fact);
  }
});

test("A PRODUCT THAT HAS LEFT THE CATALOGUE IS SKIPPED, and the others still ground the copy", () => {
  const grounding = carouselGrounding([PRODUCT, null, OTHER]);
  assert.ok(grounding);
  assert.match(grounding.subject ?? "", /carousel of 2 products/);
  assert.doesNotMatch(grounding.productFacts.join("\n"), /undefined|null/);
});

test("NOT ONE PRODUCT RESOLVES → NULL, so the caller refuses rather than guessing", () => {
  // The fallback would be the SHOP's niche, which is exactly the generic copy
  // this exists to prevent — an ad about "homeware" above three products the
  // app could not read.
  assert.equal(carouselGrounding([null, null]), null);
  assert.equal(carouselGrounding([]), null);
});

test("ONE SELECTED PRODUCT READS AS THAT PRODUCT, not as a carousel of one", () => {
  const grounding = carouselGrounding([PRODUCT]);
  assert.equal(grounding?.subject, "Stoneware mug");
});

test("EVERY CARD'S FACTS SURVIVE — a ten-card carousel grounds all ten", () => {
  const many = Array.from({ length: 10 }, (_, i) => ({
    ...PRODUCT,
    _id: `row-${i}`,
    title: `Product ${i}`,
  }));
  const grounding = carouselGrounding(many);
  assert.ok(grounding);
  // NOTHING IS SAMPLED. A first version kept two facts per card and dropped the
  // price — the fact copy is most likely to state — so a true price sentence
  // would have been blocked for having no fact behind it.
  for (let i = 0; i < 10; i += 1) {
    const forCard: string[] = grounding.productFacts.filter(
      (f: string) => f.startsWith(`Product ${i} `) || f.startsWith(`Product ${i}:`),
    );
    assert.equal(forCard.length, 3, `Product ${i} keeps what it is, its description and its price`);
  }
  // The total is bounded by the format itself: at most ten cards, three short
  // facts each, so no cap of its own is needed here.
  assert.equal(grounding.productFacts.length, 30);
});
