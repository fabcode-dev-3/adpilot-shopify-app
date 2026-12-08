import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  CAPS_MAX_WORD_LENGTH,
  MAX_EXCLAMATIONS,
  META_POLICY_FIELDS,
  reviewMetaCreative,
  summariseFindings,
  type MetaCreativeUnderReview,
} from "./meta-policy";
import {
  buildMetaReviewPrompt,
  deriveStatus,
  describeVerdict,
  mergeReview,
  parseMetaReviewReply,
  MetaReviewParseError,
} from "./meta-policy-review";
import { metaCreativeFingerprint } from "../copy/copy-fingerprint";

// ─────────────────────────────────────────────────────────────────────────────
// THE META CREATIVE REVIEW.
//
// Three properties decide whether this is worth having:
//
//   · IT REUSES THE GROUNDING CHECKER rather than restating its word list. Two
//     lists is two lists, one of which is wrong.
//   · THE MODEL CANNOT CLEAR A BLOCK, and cannot raise one. Deterministic code
//     decides what is true; the model decides what things mean (§3.6.3).
//   · A FINDING NAMES THE FIELD. "This ad has a problem" is not actionable.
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

// ── clean copy produces nothing ─────────────────────────────────────────────

test("copy that asserts only what the facts support produces NO findings", () => {
  const findings = reviewMetaCreative({ creative: creative(), facts: FACTS });
  assert.deepEqual(findings, []);
  assert.equal(summariseFindings(findings).pass, true);
});

// ── the grounding layer is REUSED, not restated ─────────────────────────────

test("THE GROUNDING CHECKER IS REUSED — its list is not copied into this module", () => {
  // The superlative, guarantee, urgency, health, financial and
  // personal-attribute patterns all live in `grounding.ts`. A second copy here
  // would be two lists that drift.
  // COMMENTS STRIPPED FIRST. The module's own header NAMES what it reuses —
  // "refuses superlatives, guarantees, invented urgency" — and a scan over the
  // raw file matches that sentence rather than any code. Sixth time this
  // project has recorded a scanner firing on an explanation.
  const text = source("lib/creative/meta-policy.ts");
  assert.match(text, /checkGrounding\(/);
  for (const stem of ["superlative|", "cure|cures", "guaranteed returns", "are you (fat"]) {
    assert.equal(text.includes(stem), false, `"${stem}" is restated here`);
  }
});

test("a fabricated claim, a guarantee and invented urgency all BLOCK", () => {
  for (const [field, text] of [
    ["primaryText", "The best mugs in the world, guaranteed."],
    ["headline", "50% off today only"],
    ["description", "Hurry, only a few left"],
  ] as const) {
    const findings = reviewMetaCreative({
      creative: creative({ [field]: text }),
      facts: FACTS,
    });
    assert.ok(findings.length > 0, text);
    assert.ok(
      findings.every((finding) => finding.severity === "block" || finding.severity === "warn"),
    );
    assert.ok(
      findings.some((finding) => finding.severity === "block" && finding.field === field),
      `${text} produced no blocking finding on ${field}`,
    );
  }
});

test("a health claim and a financial promise both BLOCK", () => {
  const health = reviewMetaCreative({
    creative: creative({ primaryText: "Clinically proven to cure back pain." }),
    facts: FACTS,
  });
  assert.ok(health.some((finding) => finding.code === "prohibited_claim"));

  const money = reviewMetaCreative({
    creative: creative({ primaryText: "Guaranteed returns, double your money." }),
    facts: FACTS,
  });
  assert.ok(money.some((finding) => finding.code === "prohibited_claim"));
});

test("A POLICY CLAIM WITH NO PUBLISHED POLICY IS BLOCKED, not flagged (D60)", () => {
  // "An absence of evidence is not a free pass." The crawl extracts no
  // policies, so this is the ordinary case rather than an edge one.
  const findings = reviewMetaCreative({
    creative: creative({ description: "Free shipping on every order." }),
    facts: FACTS,
  });
  const policy = findings.find((finding) => finding.code === "unsupported_policy_claim");
  assert.ok(policy);
  assert.equal(policy?.severity, "block");
  assert.equal(policy?.field, "description");
});

test("EVERY GROUNDING ISSUE BLOCKS — downgrading one would quietly undo D60", () => {
  const findings = reviewMetaCreative({
    creative: creative({ headline: "The best, cheapest mugs" }),
    facts: FACTS,
  });
  const grounded = findings.filter((finding) =>
    ["prohibited_claim", "unsupported_specific", "unsupported_policy_claim"].includes(
      finding.code,
    ),
  );
  assert.ok(grounded.length > 0);
  assert.ok(grounded.every((finding) => finding.severity === "block"));
});

// ── the five checks this module adds ────────────────────────────────────────

test("BEFORE / AFTER FRAMING BLOCKS, whatever evidence is behind it", () => {
  // Meta restricts it in its own right, which is why it cannot live in the
  // grounding layer — better facts would not license it.
  for (const text of [
    "See the before and after",
    "Before & after in 30 days",
    "12 kg lighter",
    "Her transformation photo says it all",
  ]) {
    const findings = reviewMetaCreative({
      creative: creative({ primaryText: text }),
      facts: FACTS,
    });
    assert.ok(
      findings.some((finding) => finding.code === "before_after" && finding.severity === "block"),
      text,
    );
  }

  // Describing a result without staging the comparison is fine.
  const ok = reviewMetaCreative({
    creative: creative({ primaryText: "Fired at 1280C for a harder surface." }),
    facts: FACTS,
  });
  assert.equal(ok.some((finding) => finding.code === "before_after"), false);
});

test("A CLAIMED AFFILIATION BLOCKS — and no trademark database is shipped", () => {
  // Checking a brand list would mean keeping one current and refusing a
  // merchant's own brand the day it collided with somebody else's. What is
  // checkable is a claimed RELATIONSHIP.
  for (const text of [
    "Official Meta partner",
    "Certified by Google",
    "Shopify approved store",
    "We are an authorised Amazon seller",
  ]) {
    const findings = reviewMetaCreative({
      creative: creative({ primaryText: text }),
      facts: FACTS,
    });
    assert.ok(
      findings.some(
        (finding) => finding.code === "claimed_affiliation" && finding.severity === "block",
      ),
      text,
    );
  }

  // Merely naming a platform is NOT a claimed relationship.
  const mention = reviewMetaCreative({
    creative: creative({ primaryText: "Find us on Instagram." }),
    facts: FACTS,
  });
  assert.equal(mention.some((finding) => finding.code === "claimed_affiliation"), false);
});

test("SHOUTING WARNS AND NEVER BLOCKS — an acronym is not a raised voice", () => {
  const shouting = reviewMetaCreative({
    creative: creative({ headline: "BUY THESE MUGS RIGHT NOW" }),
    facts: FACTS,
  });
  const caps = shouting.find((finding) => finding.code === "excessive_caps");
  assert.ok(caps);
  assert.equal(caps?.severity, "warn");

  // Short all-caps tokens must not fire: they are how normal copy writes a
  // brand, a country or a size.
  for (const text of ["New UK made mugs", "Now in XL", "Made in the USA"]) {
    const findings = reviewMetaCreative({
      creative: creative({ headline: text }),
      facts: FACTS,
    });
    assert.equal(
      findings.some((finding) => finding.code === "excessive_caps"),
      false,
      text,
    );
  }
  assert.equal(CAPS_MAX_WORD_LENGTH, 4);
});

test("repeated punctuation warns and never blocks", () => {
  const findings = reviewMetaCreative({
    creative: creative({ headline: "Mugs!!!" }),
    facts: FACTS,
  });
  const punctuation = findings.find((finding) => finding.code === "excessive_punctuation");
  assert.ok(punctuation);
  assert.equal(punctuation?.severity, "warn");

  // One exclamation mark is emphasis, not spam.
  const fine = reviewMetaCreative({
    creative: creative({ headline: "New mugs!" }),
    facts: FACTS,
  });
  assert.equal(fine.some((finding) => finding.code === "excessive_punctuation"), false);
  assert.equal(MAX_EXCLAMATIONS, 2);
});

test("THE BUTTON DISAGREEING WITH THE WORDS IS FLAGGED, in both directions", () => {
  const shopOnBooking = reviewMetaCreative({
    creative: creative({
      primaryText: "Book a free consultation with our designers.",
      headline: "Talk to us",
      description: "Pick a time that suits.",
      callToAction: "SHOP_NOW",
    }),
    facts: FACTS,
  });
  const mismatch = shopOnBooking.find((finding) => finding.code === "cta_mismatch");
  assert.ok(mismatch);
  assert.equal(mismatch?.field, "callToAction");
  assert.equal(mismatch?.severity, "warn");

  const bookOnShop = reviewMetaCreative({
    creative: creative({
      primaryText: "Shop the new range.",
      headline: "In stock now",
      description: "Add to cart.",
      callToAction: "BOOK_NOW",
    }),
    facts: FACTS,
  });
  assert.ok(bookOnShop.some((finding) => finding.code === "cta_mismatch"));

  // Copy that says BOTH is a judgement call, not a deterministic mismatch.
  const both = reviewMetaCreative({
    creative: creative({
      primaryText: "Shop the range or book a consultation.",
      callToAction: "SHOP_NOW",
    }),
    facts: FACTS,
  });
  assert.equal(both.some((finding) => finding.code === "cta_mismatch"), false);
});

test("A DIFFERENT DOMAIN IN THE COPY THAN THE BUTTON GOES TO IS FLAGGED", () => {
  const findings = reviewMetaCreative({
    creative: creative({ primaryText: "Visit othershop.com for more." }),
    facts: FACTS,
  });
  const mismatch = findings.find((finding) => finding.code === "destination_mismatch");
  assert.ok(mismatch);
  assert.equal(mismatch?.field, "primaryText");
  assert.match(mismatch!.message, /clayfield\.com/);

  // The SAME site, including a subdomain either way, is not a mismatch —
  // warning about it would train merchants to ignore the check.
  for (const text of ["Visit clayfield.com", "Visit shop.clayfield.com"]) {
    const same = reviewMetaCreative({
      creative: creative({ primaryText: text }),
      facts: FACTS,
    });
    assert.equal(
      same.some((finding) => finding.code === "destination_mismatch"),
      false,
      text,
    );
  }
});

test("the domain check scans EVERY field, not just the first", () => {
  // A `/g` regex carries `lastIndex` between calls, so a single shared pattern
  // silently skips matches in the second and third field. The classic version
  // of this bug, and the reason a fresh regex is built per field.
  const findings = reviewMetaCreative({
    creative: creative({
      primaryText: "Visit othershop.com",
      headline: "Also at thirdshop.com",
      description: "And fourthshop.com",
    }),
    facts: FACTS,
  });
  const fields = findings
    .filter((finding) => finding.code === "destination_mismatch")
    .map((finding) => finding.field);
  assert.deepEqual(new Set(fields), new Set(["primaryText", "headline", "description"]));
});

// ── the whole ad in one list ────────────────────────────────────────────────

test("sendability problems and media warnings join the SAME list", () => {
  // A merchant reads one list rather than assembling two screens' worth.
  const findings = reviewMetaCreative({
    creative: creative(),
    facts: FACTS,
    sendabilityProblems: ["Headline is empty."],
    mediaWarnings: ["This image has not been uploaded to your Meta ad account yet."],
  });
  const sendability = findings.find((finding) => finding.code === "not_sendable");
  assert.equal(sendability?.field, "headline", "the problem was attached to the wrong field");
  assert.equal(sendability?.severity, "block");

  const media = findings.find((finding) => finding.field === "media");
  assert.ok(media);
  assert.equal(media?.severity, "warn", "a media finding must never block (D61)");
});

test("EVERY FINDING NAMES A FIELD THIS APP MODELS", () => {
  const findings = reviewMetaCreative({
    creative: creative({
      primaryText: "The best, guaranteed. Visit othershop.com!!!",
      headline: "BUY THESE MUGS RIGHT NOW",
      description: "Free shipping, before and after.",
      callToAction: "BOOK_NOW",
    }),
    facts: FACTS,
    sendabilityProblems: ["Description is empty."],
    mediaWarnings: ["No image."],
  });
  assert.ok(findings.length > 5);
  for (const finding of findings) {
    assert.ok(
      (META_POLICY_FIELDS as readonly string[]).includes(finding.field),
      finding.field,
    );
    assert.ok(finding.message.length > 0);
  }
});

test("the verdict groups by field and counts the two severities apart", () => {
  const findings = reviewMetaCreative({
    creative: creative({ headline: "Guaranteed best mugs!!!" }),
    facts: FACTS,
  });
  const verdict = summariseFindings(findings);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.blockingCount > 0);
  assert.ok(verdict.warningCount > 0);
  assert.equal(
    verdict.blockingCount + verdict.warningCount,
    verdict.findings.length,
  );
  assert.ok(verdict.byField.headline.length > 0);
  assert.deepEqual(verdict.byField.media, []);
});

// ── the model's half ────────────────────────────────────────────────────────

test("THE MODEL CAN ONLY EVER ADD A WARNING — it cannot raise a block", () => {
  const deterministic = reviewMetaCreative({ creative: creative(), facts: FACTS });
  assert.deepEqual(deterministic, []);

  const merged = mergeReview(deterministic, {
    summary: "Looks misleading.",
    notes: [{ field: "headline", message: "This promises more than the page delivers." }],
  });
  assert.equal(merged.blockingCount, 0, "a model note must never block");
  assert.equal(merged.warningCount, 1);
  assert.equal(merged.findings[0].severity, "warn");
  assert.equal(merged.findings[0].code, "reviewer_note");
});

test("AND IT CANNOT CLEAR ONE EITHER", () => {
  // A reviewer that could clear a deterministic block would make every
  // deterministic refusal advisory.
  const deterministic = reviewMetaCreative({
    creative: creative({ headline: "Guaranteed best mugs" }),
    facts: FACTS,
  });
  const merged = mergeReview(deterministic, { summary: "All fine.", notes: [] });
  assert.ok(merged.blockingCount > 0);
  assert.equal(merged.pass, false);
  assert.equal(deriveStatus(merged, true), "needs_revision");
});

test("a note against a field this app does not model is DROPPED, not fatal", () => {
  // The reply is advisory, so one unusable note must not discard a review the
  // merchant has already paid for.
  const reply = parseMetaReviewReply({
    summary: "Two things to look at.",
    notes: [
      { field: "headline", message: "Vague." },
      { field: "hashtags", message: "Too many." },
      { field: "description", message: "" },
      "not an object",
    ],
  });
  assert.equal(reply.notes.length, 1);
  assert.equal(reply.notes[0].field, "headline");
});

test("a malformed reply as a WHOLE is refused", () => {
  for (const broken of [null, "text", {}, { notes: [] }, { summary: "   " }]) {
    assert.throws(() => parseMetaReviewReply(broken), MetaReviewParseError);
  }
});

test("THE PROMPT ASKS FOR GROUNDED REPLACEMENTS ONLY, and for what a word list cannot judge", () => {
  const prompt = buildMetaReviewPrompt({
    creative: creative(),
    businessSummary: "Clayfield: hand-thrown stoneware tableware",
    productFacts: FACTS.product,
    policyFacts: [],
    objective: "website_traffic",
  });
  // A replacement per note, built ONLY from the listed facts and the ad's own
  // words, and null when those do not support one. `meta-policy-fix.ts`
  // re-verifies whatever comes back; the prompt is the first line, not the gate.
  assert.match(prompt, /"replacement"/);
  assert.match(prompt, /ONLY from the facts listed above/);
  assert.match(prompt, /Never add an offer, product, price, figure/);
  assert.match(prompt, /Use null when the facts do not support/);
  assert.match(prompt, /do not rewrite a field\s+that has no problem/i);
  // The model speaks to the owner and never names itself.
  assert.match(prompt, /Never refer to yourself or to "the reviewer"/);
  assert.match(prompt, /DESTINATION MATCH/);
  assert.match(prompt, /empty notes array/);
  assert.match(prompt, /never cite a statistic/i);
  // It sees the same evidence the deterministic gate did.
  assert.match(prompt, /Ridged mug is listed at 1200/);
  assert.match(prompt, /no published policy/);
});

// ── the status, and what "passed" is allowed to mean ────────────────────────

test("A CLEAN AD WITH NO WRITTEN REVIEW IS `manual_review`, NEVER `passed`", () => {
  // "Nothing blocking was found" and "nothing blocking was found AND a reviewer
  // read it" are different claims. Collapsing them is how an unreviewed ad
  // comes to read as an approved one.
  const clean = summariseFindings([]);
  assert.equal(deriveStatus(clean, false), "manual_review");
  assert.equal(deriveStatus(clean, true), "passed");
});

test("a blocking finding is `needs_revision` whatever the model did", () => {
  const blocked = summariseFindings(
    reviewMetaCreative({ creative: creative({ headline: "Guaranteed" }), facts: FACTS }),
  );
  assert.equal(deriveStatus(blocked, true), "needs_revision");
  assert.equal(deriveStatus(blocked, false), "needs_revision");
});

test("the summary says what must be fixed, and admits when only half ran", () => {
  const blocked = summariseFindings(
    reviewMetaCreative({ creative: creative({ headline: "Guaranteed" }), facts: FACTS }),
  );
  assert.match(describeVerdict(blocked, null), /must be fixed/);

  const clean = summariseFindings([]);
  assert.match(describeVerdict(clean, null), /could not be completed/);
  assert.equal(describeVerdict(clean, { summary: "Reads well.", notes: [] }), "Reads well.");
});

// ── editing makes the review stale ──────────────────────────────────────────

test("EDITING ANY REVIEWED FIELD CHANGES THE FINGERPRINT", () => {
  const base = {
    primaryText: "Hand-thrown stoneware.",
    headline: "Stoneware mugs",
    description: "Made to order.",
    callToAction: "SHOP_NOW",
  };
  const original = metaCreativeFingerprint(base);

  for (const field of ["primaryText", "headline", "description", "callToAction"] as const) {
    const edited = metaCreativeFingerprint({ ...base, [field]: `${base[field]} x` });
    assert.notEqual(edited, original, `editing ${field} left the fingerprint unchanged`);
  }
});

test("THE BUTTON IS PART OF WHAT WAS REVIEWED", () => {
  // The reviewer checks the CTA against the copy, so switching "Shop now" to
  // "Book now" changes what the ad asks a reader to do. Leaving it out of the
  // fingerprint would let that edit keep a verdict that never saw it.
  const base = {
    primaryText: "Hand-thrown stoneware.",
    headline: "Stoneware mugs",
    description: "Made to order.",
    callToAction: "SHOP_NOW",
  };
  assert.notEqual(
    metaCreativeFingerprint({ ...base, callToAction: "BOOK_NOW" }),
    metaCreativeFingerprint(base),
  );
});

test("case and surrounding whitespace are noise, not an edit", () => {
  const base = {
    primaryText: "Hand-thrown stoneware.",
    headline: "Stoneware mugs",
    description: "Made to order.",
    callToAction: "SHOP_NOW",
  };
  assert.equal(
    metaCreativeFingerprint({ ...base, headline: "  stoneware   MUGS " }),
    metaCreativeFingerprint(base),
  );
});

test("the fingerprint cannot be forged by moving text between fields", () => {
  // Length-prefixed, so two fields `["a", "b"]` and one containing the joiner
  // cannot produce the same digest — an edit between those shapes would
  // otherwise read as "no change" and a stale review would show as current.
  assert.notEqual(
    metaCreativeFingerprint({
      primaryText: "ab",
      headline: "",
      description: "",
      callToAction: "SHOP_NOW",
    }),
    metaCreativeFingerprint({
      primaryText: "a",
      headline: "b",
      description: "",
      callToAction: "SHOP_NOW",
    }),
  );
});

// ── the module boundaries ───────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

test("THE POLICY MODULES ARE PURE — no fetch, no clock, no database", () => {
  for (const rel of ["lib/creative/meta-policy.ts", "lib/creative/meta-policy-review.ts"]) {
    const text = source(rel);
    assert.doesNotMatch(text, /\bfetch\(/, rel);
    assert.doesNotMatch(text, /console\./, rel);
    assert.doesNotMatch(text, /process\.env/, rel);
    assert.doesNotMatch(text, /new Date\(/, rel);
    assert.doesNotMatch(text, /from ["']\.\.\/db\//, rel);
  }
});

test("NOTHING IN THE REVIEW LAYER REWRITES A MERCHANT'S COPY", () => {
  // No auto-fix, anywhere in the flow. Repaired copy is copy nobody wrote, and
  // on an ad it is copy a merchant would be launching under their own name.
  for (const rel of [
    "lib/creative/meta-policy.ts",
    "lib/creative/meta-policy-review.ts",
    "app/api/meta-pipelines/[metaPipelineId]/ad/policy-review/route.ts",
  ]) {
    // MATCHED ON THE WRITERS, not on `.replace(`. The first version forbade any
    // regex replace and fired on `capsFinding`'s `text.replace(/[^\p{L}]/gu, "")`
    // — which normalises a string to COUNT its capitals and stores nothing.
    // What must not appear is a path that writes a merchant's copy back.
    assert.doesNotMatch(source(rel), /setMetaCreative|setMetaAdCreative|upsertMetaAdSet/, rel);
  }
});

const ROUTE = source(
  "app/api/meta-pipelines/[metaPipelineId]/ad/policy-review/route.ts",
);

test("THE REVIEW IS A POST, AND NOTHING RUNS IT ON A PAGE LOAD", () => {
  assert.match(ROUTE, /export async function POST/);
  assert.doesNotMatch(ROUTE, /export async function GET/);

  // The ad's own GET reads the stored verdict and never produces one.
  const adRoute = source(
    "app/api/meta-pipelines/[metaPipelineId]/ad/route.ts",
  );
  assert.doesNotMatch(adRoute, /callAnthropicJson|saveMetaAdPolicy|reviewMetaCreative/);
  assert.match(adRoute, /adReviewFromRow\(row\)/);

  // And the page reads it too.
  const page = source(
    "app/app/meta-pipelines/[metaPipelineId]/ad/page.tsx",
  );
  assert.doesNotMatch(page, /callAnthropicJson|saveMetaAdPolicy/);
  assert.match(page, /adReviewFromRow\(adRow\)/);
});

test("GENERATION AND SAVING WRITE NO VERDICT", () => {
  // A check at the tail of a generation would judge text the merchant had not
  // chosen; one on save would make every save produce an approved ad.
  for (const rel of [
    "app/api/meta-pipelines/[metaPipelineId]/creative/generate/route.ts",
    "app/api/meta-pipelines/[metaPipelineId]/creative/variants/route.ts",
    "app/api/meta-pipelines/[metaPipelineId]/creative/route.ts",
    "app/api/meta-pipelines/[metaPipelineId]/ad/route.ts",
  ]) {
    assert.doesNotMatch(source(rel), /saveMetaAdPolicy|policyStatus:/, rel);
  }
});

test("ONLY THE REVIEW ROUTE WRITES A VERDICT, across the whole tree", () => {
  const callers: string[] = [];
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(join(REPO_ROOT, dir))) {
      const rel = `${dir}/${entry}`;
      if (statSync(join(REPO_ROOT, rel)).isDirectory()) out.push(...walk(rel));
      else if (/\.tsx?$/.test(entry) && !/\.test\.ts$/.test(entry)) out.push(rel);
    }
    return out;
  };
  for (const rel of [...walk("lib"), ...walk("app"), ...walk("components")]) {
    if (/saveMetaAdPolicy\(/.test(source(rel))) callers.push(rel);
  }
  assert.deepEqual(callers.sort(), [
    "app/api/meta-pipelines/[metaPipelineId]/ad/policy-review/route.ts",
    "lib/db/repo/meta-ad-plans.ts",
  ]);
});

test("the review refuses BEFORE it spends when there is nothing to review", () => {
  // THE CALL, NOT THE IMPORT. `callAnthropicJson` appears on line 11 as an
  // import, so comparing against its first occurrence puts every gate "after"
  // it and the assertion means nothing. The call site is the awaited one.
  const noCreative = ROUTE.indexOf("no_creative");
  const notSaved = ROUTE.indexOf("not_saved");
  const call = ROUTE.indexOf("await callAnthropicJson(");
  assert.ok(call > 0, "the metered call was not found");
  assert.ok(noCreative > 0 && noCreative < call, "an empty ad must refuse before the call");
  assert.ok(notSaved > 0 && notSaved < call, "an unsaved ad must refuse before the call");
});

test("a launched ad is refused, and the route authorizes before it reads", () => {
  // `metaBuildLock` — a PARTIAL launch (campaign only) stays editable, so the
  // ad can be fixed and the launch resumed; "locked" is anything further.
  assert.match(ROUTE, /metaBuildLock\(/);
  assert.ok(ROUTE.indexOf("metaBuildLock(") < ROUTE.indexOf("await callAnthropicJson("));
  // Phase 8: authorization is `requireWorkspace(request)` (S3); it must exist and come first.
  assert.ok(ROUTE.indexOf("requireWorkspace(request)") > 0);
  assert.ok(ROUTE.indexOf("requireWorkspace(request)") < ROUTE.indexOf("findMetaPipeline("));
  assert.match(ROUTE, /findMetaAdPlan\(id, metaPipelineId\)/);
  assert.match(ROUTE, /workspaceId: id/);
});

test("A FAILED MODEL CALL DEGRADES THE REVIEW RATHER THAN VOIDING IT", () => {
  // The deterministic half gates and is complete on its own, so a provider
  // outage must not throw away a review the merchant asked for.
  assert.match(ROUTE, /reviewerError = result\.message/);
  assert.match(ROUTE, /reply \? mergeReview\(deterministic, reply\) : summariseFindings\(deterministic\)/);
  assert.match(ROUTE, /deriveStatus\(verdict, reply !== null\)/);
});

test("the stored fingerprint is of what the REVIEWER saw", () => {
  // Not of whatever is in the database by the time the write lands — that would
  // mark a review current over an edit made while it was running.
  assert.match(ROUTE, /reviewFingerprint: metaCreativeFingerprint\(plan\)/);
});

test("the panel runs nothing on mount and re-derives no verdict", () => {
  const panel = source("components/campaigns/ad/AdPolicyPanel.tsx");
  assert.doesNotMatch(panel, /useEffect/);
  assert.doesNotMatch(panel, /reviewMetaCreative|deriveStatus|checkGrounding|summariseFindings/);
  // The re-check is a button, and it is the only thing that calls the route.
  assert.match(panel, /method: "POST"/);
  assert.match(panel, /Re-check/);
});
