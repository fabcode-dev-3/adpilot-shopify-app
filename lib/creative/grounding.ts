// PURE MODULE — no imports, no I/O, no clock. Deliberately: this is the check
// that stands between a language model and a merchant's live advertising, and
// it has to be readable, deterministic and testable in isolation.
//
// ─────────────────────────────────────────────────────────────────────────────
// GROUNDING GENERATED AD COPY. **DETERMINISTIC CODE DECIDES WHAT IS TRUE.**
//
// §3.6.3's structural rule for the whole AI layer is that deterministic code
// computes every figure before the model is called and validates what comes
// back — the model decides what things MEAN, never what is the case. This is
// that rule for ad text, and it is the reason 6d can exist at all before the
// crawl / trust-signal layer does.
//
// ── THE TWO SCOPES, WHICH NEVER CROSS ──
//
// Ported discipline from `google-adsPilot/lib/copy/groundedness.ts`:
//
//   · A MATERIAL claim — a specific, checkable figure (a price, a percentage,
//     a rating, a count, a credential) — must trace to a fact the caller
//     SUPPLIED, in either pool. Not to something the model asserted, and not
//     to the workspace's name. Either pool, because the question is "did a
//     human state this figure", not which box they typed it into.
//   · A POLICY claim — free shipping, returns, warranty, refunds, COD — must
//     trace to a POLICY fact SPECIFICALLY. **No policy evidence means every
//     policy claim is blocked.** An absence of evidence is never a free pass,
//     which is the one sentence that entry is worth.
//
// The asymmetry is deliberate and asserted by test: a product description
// mentioning free shipping is not a shipping policy, but a price the merchant
// typed is evidence of that price wherever they typed it.
//
// ── AND A THIRD CATEGORY THAT NEEDS NO EVIDENCE AT ALL ──
//
// A PROHIBITED claim is blocked whatever the facts say: unqualified
// superlatives, guarantees, fabricated scarcity, health and financial promises,
// and copy that calls out the reader's own attributes or circumstances. Those
// are Meta's advertising policies plus this project's own "never fabricate
// urgency" rule, and no fact sheet makes "the best in India, guaranteed" a
// sendable line. `COPY_DIRECTIVES` in `concepts.ts` already TELLS the model
// this; a directive is an instruction and this is a mechanism, and the whole
// lesson of both reference projects is that the instructed version is not
// enough on its own.
//
// ── WHAT IT DOES NOT DO ──
//
// It does not rewrite, soften or truncate anything. A blocked variant is
// BLOCKED, with the phrase and the reason recorded, and the merchant sees the
// variants that survived. Silently editing a model's output would produce copy
// nobody wrote and nobody approved.
//
// It also makes no judgement about TONE, brand fit or quality — those are the
// merchant's, and a machine verdict on them would be noise with authority.
// ─────────────────────────────────────────────────────────────────────────────

export type GroundingIssueKind =
  | "prohibited_claim"
  | "unsupported_specific"
  | "unsupported_policy_claim";

export interface GroundingIssue {
  kind: GroundingIssueKind;
  /** The phrase that triggered it, as it appeared. Never the whole variant. */
  phrase: string;
  /** Which field it was found in. */
  field: string;
  /** OUR sentence, for a merchant. */
  message: string;
}

export interface GroundingVerdict {
  grounded: boolean;
  issues: GroundingIssue[];
}

/**
 * Facts the caller has, in the caller's own words.
 *
 * `product` and `policy` are SEPARATE because the two scopes above never cross:
 * a product description mentioning "returns" does not license a returns policy
 * claim, and a shipping policy does not license "handmade".
 *
 * BOTH MAY BE EMPTY, and that is the interesting case rather than an error: an
 * empty fact sheet means every material and policy claim is blocked, so the
 * only copy that survives is copy that asserts nothing checkable. That is the
 * correct behaviour for a Workspace with no crawl data — which, until Step 5's
 * crawl layer exists, is every Workspace.
 */
export interface CreativeFacts {
  product: readonly string[];
  policy: readonly string[];
}

export const EMPTY_FACTS: CreativeFacts = { product: [], policy: [] };

// ── the prohibited list ─────────────────────────────────────────────────────
//
// Stems are `\b`-anchored and case-insensitive, never bare substring matches —
// the discipline `restricted-subject.ts` records: that choice is why "rama"
// cannot fire inside "panorama". Each entry carries the sentence a merchant
// sees, because "policy violation" is not something anyone can act on.

interface ProhibitedRule {
  pattern: RegExp;
  message: string;
}

const PROHIBITED: readonly ProhibitedRule[] = [
  {
    pattern: /\b(best|#\s?1|number one|no\.?\s?1|top[- ]rated|world[- ]class|unbeatable|cheapest|finest)\b/i,
    message:
      "An unqualified superlative like this needs proof, and this app has none to attach. " +
      "Say what is specifically true instead.",
  },
  {
    // `100%` IS MATCHED WITHOUT A TRAILING `\b`, and that is a fix rather than
    // an inconsistency: `%` is a non-word character, so `100%\b` requires a
    // WORD character after the percent sign and therefore never matched
    // "100% natural" at all. Its own test caught it. The same trap the
    // reference recorded for a digit-containing brand filter, which its
    // normalizer had made unmatchable.
    pattern: /\b(guarantee|guaranteed|risk[- ]free|assured|promise)\b|\b100\s?%/i,
    message:
      "A guarantee is a commitment this app cannot verify you have made. Remove it or " +
      "state the actual terms.",
  },
  {
    pattern: /\b(hurry|last chance|only today|ends tonight|limited time|few left|selling fast|act now|don'?t miss out)\b/i,
    message:
      "This invents urgency. If the offer really does end, say when — a deadline nobody " +
      "set is a claim about your business that is not true.",
  },
  {
    pattern: /\b(cure|cures|heal|heals|treats?|clinically proven|doctor[- ]recommended|weight loss|anti[- ]ageing|anti[- ]aging)\b/i,
    message:
      "This reads as a health claim. Meta restricts those and this app has no evidence to " +
      "support one, so it will not send it.",
  },
  {
    pattern: /\b(guaranteed returns?|double your money|get rich|passive income|no credit check|instant loan)\b/i,
    message:
      "This reads as a financial promise. Meta restricts those and this app has no evidence " +
      "to support one, so it will not send it.",
  },
  {
    pattern: /\b(are you (fat|poor|depressed|lonely|bald|single)|your (diabetes|depression|anxiety|debt|divorce))\b/i,
    message:
      "This calls out the reader's own circumstances, which Meta's policies prohibit. " +
      "Describe the product instead of the person.",
  },
];

// ── the specifics that need a fact behind them ──────────────────────────────

interface SpecificRule {
  pattern: RegExp;
  kind: "unsupported_specific" | "unsupported_policy_claim";
  message: string;
}

const SPECIFICS: readonly SpecificRule[] = [
  {
    pattern: /\b(free (shipping|delivery)|free returns?|cash on delivery|\bcod\b|money[- ]back|easy returns?|warranty|guarantee period|lifetime warranty)\b/i,
    kind: "unsupported_policy_claim",
    message:
      "This is a policy claim, and there is no published policy on file for this workspace " +
      "to support it. An absence of evidence is not a free pass, so it is blocked rather " +
      "than flagged.",
  },
  {
    pattern: /\b\d{1,3}\s?%\s?(off|discount|more|less|faster|cheaper)?/i,
    kind: "unsupported_specific",
    message:
      "A percentage is a checkable number, and nothing supplied to the generator says it. " +
      "Add it as a fact if it is true.",
  },
  {
    pattern: /(?:₹|rs\.?|\$|€|£)\s?\d/i,
    kind: "unsupported_specific",
    message:
      "A price is a checkable number, and nothing supplied to the generator says it. Add it " +
      "as a fact if it is true.",
  },
  {
    pattern: /\b\d+(\.\d+)?\s?(star|stars|\/\s?5)\b/i,
    kind: "unsupported_specific",
    message:
      "A rating is a checkable number, and nothing supplied to the generator says it.",
  },
  {
    pattern: /\b(\d[\d,]{2,})\+?\s?(customers|clients|orders|reviews|users|families|homes)\b/i,
    kind: "unsupported_specific",
    message:
      "A customer count is a checkable number, and nothing supplied to the generator says it.",
  },
  {
    pattern: /\b(award[- ]winning|certified|iso|fda|patented|trademarked)\b/i,
    kind: "unsupported_specific",
    message:
      "A credential like this has to come from somewhere. Nothing supplied to the generator " +
      "supports it.",
  },
  {
    pattern: /\b(same[- ]day|next[- ]day|overnight|24[- ]hour|48[- ]hour)\s?(delivery|dispatch|shipping)?\b/i,
    kind: "unsupported_policy_claim",
    message:
      "A delivery promise is a policy claim, and there is no published policy on file for " +
      "this workspace to support it.",
  },
];

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Is this phrase supported by the supplied facts?
 *
 * DELIBERATELY A SUBSTRING TEST ON THE NORMALIZED FACT TEXT, and not a
 * similarity score. Two statistical approaches to a related problem were built
 * in the reference project and BOTH FAILED on real data (its
 * `landing-page-filter.ts` header records it and says not to rebuild them). A
 * substring match is crude and it is auditable: a merchant can see the fact
 * their claim came from. The failure mode is over-blocking, which costs a
 * variant; the alternative's failure mode is a fabricated claim in a live ad.
 */
function supported(phrase: string, facts: readonly string[]): boolean {
  const needle = normalize(phrase);
  if (needle.length === 0) return false;
  return facts.some((fact) => normalize(fact).includes(needle));
}

export interface GroundingInput {
  /** Field name → text. Every field is checked; the field is reported. */
  fields: Readonly<Record<string, string>>;
  facts: CreativeFacts;
}

/**
 * Check one generated variant. Returns EVERY issue, not the first — a merchant
 * (or a regeneration prompt) should see all of it in one pass.
 */
export function checkGrounding(input: GroundingInput): GroundingVerdict {
  const issues: GroundingIssue[] = [];

  for (const [field, rawText] of Object.entries(input.fields)) {
    const text = typeof rawText === "string" ? rawText : "";
    if (text.trim().length === 0) continue;

    for (const rule of PROHIBITED) {
      const match = rule.pattern.exec(text);
      if (match) {
        issues.push({
          kind: "prohibited_claim",
          phrase: match[0].trim(),
          field,
          message: rule.message,
        });
      }
    }

    for (const rule of SPECIFICS) {
      const match = rule.pattern.exec(text);
      if (!match) continue;
      const phrase = match[0].trim();
      // ── WHICH POOL, AND WHY THEY ARE NOT SYMMETRIC ──
      //
      // A POLICY claim needs a POLICY fact — that asymmetry is the point of
      // this module and is asserted by test. A material specific (a price, a
      // percentage, a rating) may trace to ANYTHING the merchant supplied,
      // because the question there is "did a human state this number", not
      // which box they typed it in. Its own test caught the first version:
      // "Free shipping across India on orders over ₹2,000" — a policy claim
      // the policies DID support — was blocked because the ₹2,000 inside it
      // was checked against product facts alone.
      const pool =
        rule.kind === "unsupported_policy_claim"
          ? input.facts.policy
          : [...input.facts.product, ...input.facts.policy];
      if (supported(phrase, pool)) continue;
      issues.push({ kind: rule.kind, phrase, field, message: rule.message });
    }
  }

  return { grounded: issues.length === 0, issues };
}

/** True when nothing about this variant is blocked. */
export function isGrounded(input: GroundingInput): boolean {
  return checkGrounding(input).grounded;
}

/**
 * A short, closed-vocabulary reason code for the row that records the block.
 *
 * The MESSAGE is for the merchant; this is for counting. "The model keeps
 * inventing discounts" should be answerable from stored rows.
 */
export function primaryIssueKind(verdict: GroundingVerdict): GroundingIssueKind | null {
  return verdict.issues[0]?.kind ?? null;
}
