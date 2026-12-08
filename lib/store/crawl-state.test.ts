import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ACTIVATION_REQUIREMENTS,
  ADVISORY_REQUIREMENTS,
  activationReadiness,
  canActivate,
  checkDocBudget,
  cleanOptional,
  defaultSelectedSeeds,
  effectiveMinSelected,
  estimateDocBytes,
  isCompleteActiveCrawl,
  isMutable,
  isStoreCrawlStatus,
  normalizeBrandTone,
  resolveSeedSelection,
  resumeStepFor,
  statusAfterWrite,
  storeExtractIsMissing,
  STORE_CRAWL_DOC_SOFT_LIMIT_BYTES,
  STORE_CRAWL_STEPS,
  SEED_MAX_SELECTED,
  SEED_MIN_SELECTED,
  type ActivationCandidate,
} from "./crawl-state";

// ─────────────────────────────────────────────────────────────────────────────
// THE ONE SAFETY PROPERTY OF THE WHOLE STORE-KNOWLEDGE ARCHITECTURE:
//
//   A HALF-BUILT CRAWL CAN NEVER REPLACE WORKING STORE KNOWLEDGE.
//
// Everything below is that property from a different angle. It is tested here,
// against literals, rather than by running a real crawl — which is the entire
// reason this module is pure and the activation decision does not live in a
// route handler.
// ─────────────────────────────────────────────────────────────────────────────

/** A crawl that holds everything an activation needs. */
function complete(overrides: Partial<ActivationCandidate> = {}): ActivationCandidate {
  return {
    status: "seeded",
    snapshot: { sourceUrl: "https://example.com", pages: [] },
    extracted: { storeName: "Example", logoUrl: null },
    niche: "handmade ceramics",
    nicheSource: "user_confirmed",
    seeds: ["ceramic dinnerware", "handmade mugs"],
    seedContext: { hasContext: true, promptBlock: "Business: example.com" },
    ...overrides,
  };
}

// ── activation readiness ─────────────────────────────────────────────────────

test("a complete seeded crawl is activatable", () => {
  assert.equal(activationReadiness(complete()).ready, true);
  assert.equal(canActivate(complete()), true);
});

test("EVERY requirement is individually load-bearing", () => {
  // Not a formality: the point of the table is that removing any one entry
  // silently widens what may go live. Driven off the table itself, so a
  // requirement added without a test is still covered.
  const removals: Record<string, Partial<ActivationCandidate>> = {
    snapshot: { snapshot: undefined },
    niche: { niche: null },
    seeds: { seeds: [] },
    seedContext: { seedContext: null },
  };

  for (const { key } of ACTIVATION_REQUIREMENTS) {
    const candidate = complete(removals[key]);
    const readiness = activationReadiness(candidate);
    assert.equal(readiness.ready, false, `${key} must be required`);
    assert.ok(readiness.missing.includes(key), `${key} must be reported missing`);
    assert.equal(canActivate(candidate), false, `${key} missing must refuse activation`);
  }
});

test("a niche with no SOURCE does not count as resolved", () => {
  // The failure this prevents: a derived value rendered as merchant-stated. A
  // niche without a recorded source is exactly the state that allows it.
  const readiness = activationReadiness(complete({ nicheSource: null }));
  assert.equal(readiness.ready, false);
  assert.ok(readiness.missing.includes("niche"));
});

test("`hasContext: false` is a REFUSAL, not a value", () => {
  // The context builder returns it when a business has neither a category nor a
  // single item. Activating on it would move that refusal from setup, where it
  // can be acted on, to every future campaign.
  const candidate = complete({
    seedContext: { hasContext: false, promptBlock: "Business: example.com" },
  });
  assert.equal(activationReadiness(candidate).ready, false);
});

test("an empty prompt block is not a seed context", () => {
  const candidate = complete({ seedContext: { hasContext: true, promptBlock: "   " } });
  assert.equal(activationReadiness(candidate).ready, false);
});

test("readiness reports the RESUME STEP, in requirement order", () => {
  // The array IS the resume order, so a crawl missing several things points at
  // the earliest one rather than the last one checked.
  const bare: ActivationCandidate = { status: "failed" };
  const readiness = activationReadiness(bare);
  assert.equal(readiness.resumeStep, "crawl");
  assert.deepEqual(readiness.missing, ["snapshot", "niche", "seeds", "seedContext"]);

  const crawled = complete({ niche: null, seeds: [], seedContext: null });
  assert.equal(activationReadiness(crawled).resumeStep, "niche");

  const niched = complete({ seeds: [], seedContext: null });
  assert.equal(activationReadiness(niched).resumeStep, "seeds");
});

test("every requirement's step is one of the declared steps", () => {
  for (const { step } of [...ACTIVATION_REQUIREMENTS, ...ADVISORY_REQUIREMENTS]) {
    assert.ok(
      (STORE_CRAWL_STEPS as readonly string[]).includes(step),
      `"${step}" must be a declared step, or nothing can resume at it`,
    );
  }
});

// ── the status gate on top of the data ───────────────────────────────────────

test("COMPLETE DATA IS NOT ENOUGH — the status must say the run finished", () => {
  // The two checks are not redundant: the data says the row holds everything,
  // and the status says the run that produced it reached its end rather than
  // being abandoned mid-write.
  for (const status of ["crawling", "crawled", "failed"] as const) {
    const candidate = complete({ status });
    assert.equal(activationReadiness(candidate).ready, true, "the data is complete");
    assert.equal(canActivate(candidate), false, `status "${status}" must not activate`);
  }
});

test("an ALREADY-ACTIVE row is not activatable again", () => {
  // Activating twice is a no-op a caller should not silently perform.
  assert.equal(canActivate(complete({ status: "active" })), false);
});

// ── the frozen-history rule ──────────────────────────────────────────────────

test("MUTABLE UNTIL active, FROZEN AFTER — including a superseded row", () => {
  assert.equal(isMutable("crawling"), true);
  assert.equal(isMutable("crawled"), true);
  assert.equal(isMutable("seeded"), true);
  assert.equal(isMutable("failed"), true);
  // A SUPERSEDED row also carries "active" — it is frozen, and the status
  // records that its own attempt succeeded. This is what keeps every previous
  // successful crawl out of reach of a write.
  assert.equal(isMutable("active"), false);
});

test("resumeStepFor: an active row has nothing to resume", () => {
  assert.equal(resumeStepFor(complete({ status: "active" })), null);
});

test("resumeStepFor: `crawling` restarts at the beginning whatever is present", () => {
  // A crawl interrupted mid-flight has no resumable position inside the
  // provider's job, so the honest answer is to run it again.
  assert.equal(resumeStepFor(complete({ status: "crawling" })), "crawl");
});

// ── the pointer's own predicate ──────────────────────────────────────────────

test("isCompleteActiveCrawl: a stale or unfinished pointer is NOT knowledge", () => {
  assert.equal(isCompleteActiveCrawl(null), false, "an unresolved pointer");
  assert.equal(isCompleteActiveCrawl(undefined), false);
  assert.equal(
    isCompleteActiveCrawl(complete({ status: "active", seeds: [] })),
    false,
    "active but incomplete must not read as working knowledge",
  );
  assert.equal(isCompleteActiveCrawl(complete({ status: "active" })), true);
  assert.equal(
    isCompleteActiveCrawl(complete({ status: "seeded" })),
    false,
    "seeded is not yet live",
  );
});

// ── the derived status ───────────────────────────────────────────────────────

test("statusAfterWrite is derived from what the row HOLDS, never passed in", () => {
  // A caller that could set the status could mark an incomplete row "seeded" and
  // make it activatable.
  assert.equal(statusAfterWrite("crawling", complete({ status: "crawling" })), "seeded");

  const noSnapshot = complete({ snapshot: undefined });
  assert.equal(statusAfterWrite("crawling", noSnapshot), "crawling");

  const crawledOnly = complete({ niche: null, seeds: [], seedContext: null });
  assert.equal(statusAfterWrite("crawling", crawledOnly), "crawled");
  assert.equal(statusAfterWrite("failed", crawledOnly), "crawled");
});

// ── branding is advisory ─────────────────────────────────────────────────────

test("BRANDING IS ADVISORY — missing brand identity is reported, never blocking", () => {
  // The measured dead end this avoids: with branding required, a site Firecrawl
  // omits the format for can never be activated, and the resume step has no
  // control a person could press. A permanent loop with nothing to click.
  const noBranding = complete({ extracted: null });
  assert.equal(canActivate(noBranding), true, "it must still activate");
  assert.equal(storeExtractIsMissing(noBranding), true, "and it must still be reported");
  assert.equal(storeExtractIsMissing(complete()), false);
  assert.equal(
    ACTIVATION_REQUIREMENTS.some((r) => (r.key as string) === "extracted"),
    false,
    "extracted must not be a hard requirement",
  );
});

// ── seed selection ───────────────────────────────────────────────────────────

const CANDIDATES = [
  "ceramic dinnerware",
  "handmade mugs",
  "stoneware bowls",
  "serving platters",
  "ceramic vases",
  "dinner plates",
];

test("a selection is ordered by the CANDIDATE list, not by what the client sent", () => {
  const result = resolveSeedSelection(
    ["ceramic vases", "handmade mugs", "dinner plates", "ceramic dinnerware", "stoneware bowls"],
    CANDIDATES,
  );
  assert.ok(result.ok);
  assert.deepEqual(result.seeds, [
    "ceramic dinnerware",
    "handmade mugs",
    "stoneware bowls",
    "ceramic vases",
    "dinner plates",
  ]);
});

test("a term not among the candidates is REFUSED, not accepted", () => {
  // The alternative is accepting arbitrary strings from the client, which is how
  // an unresearchably narrow term reaches a Workspace's permanent knowledge
  // without passing the seed prompt's own rules.
  const result = resolveSeedSelection([...CANDIDATES.slice(0, 5), "cheap pots"], CANDIDATES);
  assert.equal(result.ok, false);
  assert.ok(!result.ok && result.reason.includes("cheap pots"));
});

test("duplicates are DEDUPED, not refused", () => {
  // Two ticks of the same value is not a mistake worth an error message.
  const result = resolveSeedSelection(
    ["handmade mugs", "HANDMADE MUGS", "  handmade   mugs  ", ...CANDIDATES.slice(0, 5)],
    CANDIDATES,
  );
  assert.ok(result.ok);
  assert.equal(new Set(result.seeds).size, result.seeds.length);
  assert.equal(result.seeds.length, 5, "three spellings of one term count once");
});

test("an empty selection is refused — it would un-do a ready crawl", () => {
  const result = resolveSeedSelection([], CANDIDATES);
  assert.equal(result.ok, false);
});

test("the minimum SOFTENS to the number of candidates", () => {
  // A business with three service lines must not be blocked by a floor written
  // for one with ten.
  assert.equal(effectiveMinSelected(10), SEED_MIN_SELECTED);
  assert.equal(effectiveMinSelected(3), 3);
  assert.equal(effectiveMinSelected(1), 1);
  assert.equal(effectiveMinSelected(0), 1);

  const three = CANDIDATES.slice(0, 3);
  const result = resolveSeedSelection(three, three);
  assert.ok(result.ok, "three of three must be accepted");
});

test("more than the cap is refused, and the message names the cap", () => {
  const many = Array.from({ length: SEED_MAX_SELECTED + 4 }, (_, i) => `line ${i}`);
  const result = resolveSeedSelection(many, many);
  assert.equal(result.ok, false);
  assert.ok(!result.ok && result.reason.includes(String(SEED_MAX_SELECTED)));
});

test("the default selection preserves MODEL ORDER and is not re-ranked", () => {
  // The seed prompt asks for the widest spread of lines "starting with the
  // largest", so model order IS a priority order over the business's own themes.
  // Re-ranking by anything computable locally would replace a reading of the
  // catalogue with a property of the string.
  assert.deepEqual(defaultSelectedSeeds(CANDIDATES, 3), CANDIDATES.slice(0, 3));
  assert.deepEqual(defaultSelectedSeeds(CANDIDATES, 99), CANDIDATES);
  assert.deepEqual(defaultSelectedSeeds(CANDIDATES, 0), []);
  assert.deepEqual(defaultSelectedSeeds(CANDIDATES, -1), []);
});

// ── normalisation ────────────────────────────────────────────────────────────

test("cleanOptional: empty and whitespace-only are NOT SOURCED", () => {
  assert.equal(cleanOptional("  value  "), "value");
  assert.equal(cleanOptional(""), null);
  assert.equal(cleanOptional("   "), null);
  assert.equal(cleanOptional(null), null);
  assert.equal(cleanOptional(undefined), null);
  assert.equal(cleanOptional(42), null);
});

test("an unrecognised brand tone becomes NULL rather than being stored raw", () => {
  // The value is rendered to a user, and an unrecognised string there is worse
  // than an absent one. Normalising on the WRITER'S side is also what makes the
  // Mongoose enum safe — it can then only fire on a writer bug.
  assert.equal(normalizeBrandTone("Professional"), "professional");
  assert.equal(normalizeBrandTone("  MODERN "), "modern");
  assert.equal(normalizeBrandTone("quirky"), null);
  assert.equal(normalizeBrandTone(""), null);
  assert.equal(normalizeBrandTone(null), null);
  assert.equal(normalizeBrandTone({ tone: "bold" }), null);
});

test("isStoreCrawlStatus narrows only the five known states", () => {
  assert.equal(isStoreCrawlStatus("active"), true);
  assert.equal(isStoreCrawlStatus("superseded"), false);
  assert.equal(isStoreCrawlStatus(null), false);
});

// ── the document budget ──────────────────────────────────────────────────────

test("the document budget passes a real snapshot and refuses raw provider output", () => {
  const realistic = {
    snapshot: {
      pages: Array.from({ length: 20 }, (_, i) => ({
        url: `https://example.com/page-${i}`,
        title: `Page ${i}`,
        description: "A description of a page.",
        ...(i < 6 ? { markdown: "x".repeat(12_000) } : {}),
      })),
      extractedProducts: Array.from({ length: 50 }, (_, i) => ({
        name: `Product ${i}`,
        url: `https://example.com/products/${i}`,
        price: 100,
        description: "A short description.",
        imageUrl: null,
      })),
    },
  };
  const verdict = checkDocBudget(realistic);
  assert.equal(verdict.ok, true, "a full 20-page crawl must fit comfortably");
  assert.ok(verdict.bytes < STORE_CRAWL_DOC_SOFT_LIMIT_BYTES / 4);

  // The regression the budget exists to catch: someone storing raw provider
  // items on this row. Measured by the reference at 19.4 MB, which exceeds
  // MongoDB's own 16 MB ceiling — such a row could not be inserted at all.
  const raw = { seedPool: Array.from({ length: 60_000 }, (_, i) => ({ kw: `k${i}`.repeat(20) })) };
  const refused = checkDocBudget(raw);
  assert.equal(refused.ok, false);
  assert.ok(refused.reason?.includes("never raw provider output"));
});

test("estimateDocBytes counts BYTES, not characters", () => {
  // A UTF-16 length would understate a Devanagari or emoji-carrying document,
  // which is exactly the shape of business this product is being built for.
  assert.ok(estimateDocBytes({ niche: "हस्तनिर्मित मिट्टी के बर्तन" }) > 30);
  assert.equal(estimateDocBytes(null), 4); // "null"
});
