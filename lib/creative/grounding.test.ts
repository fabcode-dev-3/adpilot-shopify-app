import { test } from "node:test";
import assert from "node:assert/strict";

import {
  checkGrounding,
  isGrounded,
  primaryIssueKind,
  EMPTY_FACTS,
  type CreativeFacts,
} from "./grounding";

// ─────────────────────────────────────────────────────────────────────────────
// THE CHECK BETWEEN A LANGUAGE MODEL AND A MERCHANT'S LIVE ADVERTISING.
//
// Three properties, and every test here is one of them:
//
//   1. A PROHIBITED claim is blocked WHATEVER the facts say. No fact sheet
//      makes "the best, guaranteed" sendable.
//   2. A MATERIAL specific must trace to a supplied PRODUCT fact.
//   3. A POLICY claim must trace to a supplied POLICY fact — and **no policy
//      evidence blocks every policy claim.** An absence of evidence is never a
//      free pass; that sentence is the whole reason the two pools are separate.
// ─────────────────────────────────────────────────────────────────────────────

const FACTS: CreativeFacts = {
  product: [
    "Handmade teak dining table, seats six",
    "Finished with natural oil",
    "20% off the launch collection",
    "4.8 stars from 312 reviews",
  ],
  policy: ["Free shipping across India on orders over ₹2,000", "30-day returns"],
};

function check(text: string, facts: CreativeFacts = FACTS) {
  return checkGrounding({ fields: { primaryText: text }, facts });
}

// ── 1. prohibited, whatever the facts say ──────────────────────────────────

test("A SUPERLATIVE IS BLOCKED EVEN WHEN THE FACTS 'SAY' IT", () => {
  // The fact sheet asserting it changes nothing: this is a claim class, not a
  // missing-evidence problem.
  const facts: CreativeFacts = { product: ["We are the best in India"], policy: [] };
  const verdict = check("The best dining tables in India.", facts);
  assert.equal(verdict.grounded, false);
  assert.equal(verdict.issues[0].kind, "prohibited_claim");
});

test("guarantees, invented urgency, health and financial promises are all blocked", () => {
  const cases: [string, string][] = [
    ["Satisfaction guaranteed on every table.", "guarantee"],
    ["Hurry — only today!", "urgency"],
    ["Clinically proven to improve posture.", "health"],
    ["Double your money on every resale.", "financial"],
    ["Are you lonely? Fill your home.", "personal circumstances"],
  ];
  for (const [text, label] of cases) {
    const verdict = check(text);
    assert.equal(verdict.grounded, false, `${label} must be blocked`);
    assert.ok(
      verdict.issues.some((issue) => issue.kind === "prohibited_claim"),
      `${label} must be a prohibited_claim`,
    );
  }
});

test("`100%` is blocked as a guarantee, not treated as an unsupported number", () => {
  const verdict = check("100% natural teak.");
  assert.equal(verdict.issues[0].kind, "prohibited_claim");
});

test("STEMS ARE WORD-ANCHORED — 'best' does not fire inside 'bestseller'", () => {
  // The reference's own discipline: prefix stems compiled to \\b-anchored
  // regexes, never bare substring matching. That is why "rama" cannot fire
  // inside "panorama".
  const verdict = check("A bestseller in our teak range.");
  assert.deepEqual(verdict.issues, []);
});

// ── 2. material specifics need a product fact ──────────────────────────────

test("A PERCENTAGE THE FACTS SUPPORT IS ALLOWED", () => {
  assert.equal(isGrounded({ fields: { primaryText: "20% off the launch collection." }, facts: FACTS }), true);
});

test("a percentage the facts DO NOT support is blocked", () => {
  const verdict = check("40% off this week.");
  assert.equal(verdict.grounded, false);
  assert.equal(verdict.issues[0].kind, "unsupported_specific");
  assert.match(verdict.issues[0].message, /nothing supplied to the generator says it/);
});

test("prices, ratings, customer counts and credentials all need a fact", () => {
  for (const text of [
    "Now ₹18,999.",
    "Rated 4.2 stars by buyers.",
    "Loved by 5,000 customers.",
    "Award-winning craftsmanship.",
    "ISO certified workshop.",
  ]) {
    const verdict = check(text);
    assert.equal(verdict.grounded, false, text);
    assert.equal(verdict.issues[0].kind, "unsupported_specific", text);
  }
});

test("a rating the facts DO support is allowed", () => {
  assert.equal(isGrounded({ fields: { primaryText: "4.8 stars from 312 reviews." }, facts: FACTS }), true);
});

// ── 3. policy claims need a POLICY fact, and the pools never cross ─────────

test("A POLICY CLAIM THE POLICIES SUPPORT IS ALLOWED", () => {
  assert.equal(
    isGrounded({
      fields: { primaryText: "Free shipping across India on orders over ₹2,000." },
      facts: FACTS,
    }),
    true,
  );
});

test("NO POLICY EVIDENCE BLOCKS EVERY POLICY CLAIM", () => {
  // The sentence this module exists for. An empty fact sheet is not a permissive
  // one — it is the most restrictive state there is.
  for (const text of [
    "Free shipping on every order.",
    "Easy returns, always.",
    "Lifetime warranty included.",
    "Cash on delivery available.",
    "Same-day delivery in Mumbai.",
  ]) {
    const verdict = check(text, EMPTY_FACTS);
    assert.equal(verdict.grounded, false, text);
    const policyIssue = verdict.issues.find(
      (issue) => issue.kind === "unsupported_policy_claim",
    );
    assert.ok(policyIssue, text);
    assert.match(policyIssue.message, /no published policy on file/);
  }
});

test("A PRODUCT FACT DOES NOT LICENSE A POLICY CLAIM — the two pools never cross", () => {
  // A description mentioning returns is not a returns policy.
  const facts: CreativeFacts = {
    product: ["Free shipping across India on orders over ₹2,000"],
    policy: [],
  };
  const verdict = check("Free shipping across India on orders over ₹2,000.", facts);
  assert.equal(verdict.grounded, false);
  assert.equal(verdict.issues[0].kind, "unsupported_policy_claim");
});

test("THE TWO POOLS ARE NOT SYMMETRIC, AND THAT IS THE DESIGN", () => {
  // A POLICY claim needs a POLICY fact (asserted above). A bare NUMBER may
  // trace to anything the merchant supplied — the question there is "did a
  // human state this figure", not which box they typed it into. The first
  // version checked numbers against product facts alone and blocked
  // "Free shipping … over ₹2,000", a policy claim the policies DID support.
  const misfiled: CreativeFacts = { product: [], policy: ["20% off the launch collection"] };
  assert.equal(
    isGrounded({ fields: { primaryText: "20% off the launch collection." }, facts: misfiled }),
    true,
    "a figure the merchant stated is evidenced wherever they stated it",
  );

  // …but the reverse does NOT hold: a product fact never licenses a policy
  // claim, however plainly it mentions one.
  const productOnly: CreativeFacts = { product: ["Free shipping on everything"], policy: [] };
  assert.equal(
    isGrounded({ fields: { primaryText: "Free shipping on everything." }, facts: productOnly }),
    false,
    "a policy claim needs a published policy",
  );
});

// ── the shape of the verdict ───────────────────────────────────────────────

test("copy that asserts nothing checkable passes with NO facts at all", () => {
  // The state every Workspace is in until the crawl layer exists: only copy
  // that makes no checkable claim survives, which is the correct outcome.
  assert.equal(
    isGrounded({
      fields: {
        primaryText: "Dining tables, made by hand.",
        headline: "Handmade dining tables",
        description: "See the collection",
      },
      facts: EMPTY_FACTS,
    }),
    true,
  );
});

test("EVERY ISSUE IS REPORTED, ACROSS EVERY FIELD, IN ONE PASS", () => {
  const verdict = checkGrounding({
    fields: {
      primaryText: "The best tables, 40% off.",
      headline: "Free shipping",
      description: "Guaranteed",
    },
    facts: EMPTY_FACTS,
  });
  assert.ok(verdict.issues.length >= 4, `expected several issues, got ${verdict.issues.length}`);
  assert.deepEqual(
    [...new Set(verdict.issues.map((issue) => issue.field))].sort(),
    ["description", "headline", "primaryText"],
  );
});

test("an issue names the PHRASE, never the whole variant", () => {
  const long = `A very long piece of ad copy that goes on for a while. 40% off today.`;
  const verdict = check(long);
  assert.ok(verdict.issues.length > 0);
  for (const issue of verdict.issues) {
    assert.ok(issue.phrase.length < 30, `"${issue.phrase}" looks like the whole variant`);
    assert.ok(long.toLowerCase().includes(issue.phrase.toLowerCase()));
  }
});

test("every issue carries a sentence a merchant can act on", () => {
  const verdict = checkGrounding({
    fields: { primaryText: "The best tables, 40% off, free shipping." },
    facts: EMPTY_FACTS,
  });
  for (const issue of verdict.issues) {
    assert.ok(issue.message.length > 30, issue.kind);
    assert.match(issue.message, /\.$/);
  }
});

test("an empty field is skipped rather than reported as a claim", () => {
  const verdict = checkGrounding({
    fields: { primaryText: "", headline: "   ", description: "Handmade tables" },
    facts: EMPTY_FACTS,
  });
  assert.deepEqual(verdict.issues, []);
});

test("primaryIssueKind is the countable code, and null when nothing is wrong", () => {
  assert.equal(primaryIssueKind(check("40% off.")), "unsupported_specific");
  assert.equal(primaryIssueKind(check("Handmade tables.")), null);
});

test("matching is case-insensitive and survives collapsed whitespace in facts", () => {
  const facts: CreativeFacts = { product: ["  20%   OFF the launch collection  "], policy: [] };
  assert.equal(isGrounded({ fields: { primaryText: "20% off the launch collection" }, facts }), true);
});

test("NOTHING IS REWRITTEN — the verdict carries no corrected text", () => {
  // A repaired variant is copy nobody wrote and nobody approved.
  const verdict = check("The best tables, 40% off.");
  const serialized = JSON.stringify(verdict);
  assert.doesNotMatch(serialized, /suggest|rewrite|corrected|replacement/i);
});
