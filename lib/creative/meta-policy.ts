import { checkGrounding, type CreativeFacts, type GroundingIssue } from "./grounding";
import { CTA_OPTIONS, type CtaType } from "./concepts";

// ─────────────────────────────────────────────────────────────────────────────
// THE META CREATIVE REVIEW, DETERMINISTIC HALF. **PURE — no network, no clock.**
//
// ── IT REUSES THE GROUNDING CHECKER RATHER THAN RESTATING IT ──
//
// `lib/creative/grounding.ts` already refuses superlatives, guarantees,
// invented urgency, health claims, financial promises, personal-attribute
// targeting, unsupported percentages and policy claims with no published policy
// behind them (D60). Every one of those is on this review's list, and NONE of
// them is re-implemented here: `checkGrounding` runs over the ad's real fields
// and its issues become findings. A second copy of that word list is two lists,
// one of which would be wrong — the failure both reference changelogs are
// largely a record of.
//
// What this module adds is the five checks that layer does not make, because
// they are about the SHAPE of an ad rather than the truth of a claim:
//
//   · BEFORE / AFTER framing, which Meta restricts regardless of evidence.
//   · CLAIMED AFFILIATION — "official Meta partner", "Amazon approved".
//   · SHOUTING — excessive capitals and punctuation.
//   * THE BUTTON AND THE WORDS DISAGREEING — "Shop now" over "book a call".
//   · A DIFFERENT DOMAIN NAMED IN THE COPY than the one the ad links to.
//
// ── WHAT IS DETERMINISTIC HERE, AND WHAT IS NOT ──
//
// §3.6.3: deterministic code decides what is TRUE; a model decides what things
// MEAN. So this half is the gate — it produces the blocking findings — and the
// model's half (`meta-policy-review.ts`) may only ADD warnings. A reviewer that
// could clear a deterministic block would make the block advisory, and the one
// thing worse than no check is one that can be argued out of.
//
// ── IT NEVER REWRITES ANYTHING ──
//
// Every finding names the field, quotes the phrase and says what to do. There
// is no repair path in this module and there is no auto-fix anywhere in the
// flow: repaired copy is copy nobody wrote and nobody approved (D60), and on an
// ad it is copy a merchant would be launching under their own name.
// ─────────────────────────────────────────────────────────────────────────────

/** The creative fields a finding can be attached to. */
export const META_POLICY_FIELDS = [
  "primaryText",
  "headline",
  "description",
  "callToAction",
  "media",
] as const;

export type MetaPolicyField = (typeof META_POLICY_FIELDS)[number];

export type MetaPolicyCode =
  // ── reused from `grounding.ts` ──
  | "prohibited_claim"
  | "unsupported_specific"
  | "unsupported_policy_claim"
  // ── added here ──
  | "before_after"
  | "claimed_affiliation"
  | "excessive_caps"
  | "excessive_punctuation"
  | "cta_mismatch"
  | "destination_mismatch"
  // ── from the sendability check, so one list covers the whole ad ──
  | "not_sendable"
  // ── from `checkAdMedia`, which never blocks (D61) ──
  //
  // Its own code rather than `reviewer_note`, which is what media warnings were
  // first stored as: that made an image problem read as the written reviewer's
  // opinion and left it with no fix. Rows written before this still carry
  // `reviewer_note` on `media`, and the language module reads both.
  | "media_check"
  // ── from the model's half, which may only ever warn ──
  | "reviewer_note";

export interface MetaPolicyFinding {
  field: MetaPolicyField;
  code: MetaPolicyCode;
  /** `block` stops a launch. `warn` never does. */
  severity: "block" | "warn";
  /** The phrase that triggered it, as it appeared. Never the whole field. */
  phrase: string;
  /** OUR sentence, for a merchant. Says what to change. */
  message: string;
  /**
   * What to do about THIS finding in THIS ad — set by `meta-policy-fix.ts`
   * after the review, never by a check. Absent on a row written before it.
   */
  suggestion?: string;
  /**
   * The exact new text for the field (a CTA value for `callToAction`), only
   * when it was VERIFIED to clear this finding and add none. Never applied by
   * anything here — the merchant pastes it into the ad's own editor.
   */
  replacement?: string | null;
}

/** The ad as the review sees it. Single-valued fields — Meta has no RSA set. */
export interface MetaCreativeUnderReview {
  primaryText: string;
  headline: string;
  description: string;
  callToAction: string;
  /** Where the button goes. Used for the destination check. */
  linkUrl: string;
}

// ── 1. before / after ───────────────────────────────────────────────────────
//
// Meta restricts before-and-after imagery and framing in its own right — it is
// not a claim that better evidence would license, which is why it cannot live
// in the grounding layer. A merchant CAN still describe a result; what they may
// not do is stage the comparison.

const BEFORE_AFTER =
  /\b(before\s*(?:and|&|\/|,)\s*after|after\s*(?:and|&|\/|,)\s*before|before[- ]after)\b|\b(\d+\s*(?:kg|kgs|lbs|pounds|inches|cm)\s*(?:lighter|lost|gone|down))\b|\btransformation\s+(?:photo|picture|pic|story)\b/i;

// ── 2. claimed affiliation ──────────────────────────────────────────────────
//
// THIS APP HAS NO TRADEMARK DATABASE AND WILL NOT PRETEND TO. Checking a brand
// list would mean shipping one, keeping it current, and refusing a merchant's
// own brand name the day it collided with somebody else's — a machine verdict
// on ownership that nobody here is entitled to make.
//
// What IS checkable is a claimed RELATIONSHIP with a named platform: "official
// Meta partner", "Amazon approved", "certified by Google". That is a statement
// about somebody else's endorsement, this app has no evidence of one, and it is
// the trademark misuse that actually appears in ad copy.

const AFFILIATION =
  /\b(official|officially|authorised|authorized|certified|approved|endorsed|partnered|partner)\b[^.!?]{0,30}\b(meta|facebook|instagram|whatsapp|google|amazon|apple|shopify|paypal|microsoft)\b|\b(meta|facebook|instagram|whatsapp|google|amazon|apple|shopify|paypal|microsoft)\b[- ]?(official|approved|certified|endorsed|partner)\b/i;

// ── 3. shouting ─────────────────────────────────────────────────────────────

/** Below this many letters, a caps ratio says nothing. "NEW" is not shouting. */
export const CAPS_MIN_LETTERS = 12;
/** Above this share of letters in capitals, it reads as shouting. */
export const CAPS_MAX_RATIO = 0.5;
/** An all-caps run longer than this is a word, not an acronym. */
export const CAPS_MAX_WORD_LENGTH = 4;
/** More than this many `!` or `?` in one field is not emphasis. */
export const MAX_EXCLAMATIONS = 2;

// ── 4. the button and the words ─────────────────────────────────────────────
//
// A CTA is an enum, so this is the one place a "field" is checked against
// something other than itself: the button a merchant picked against what their
// own copy asks the reader to do. Both directions are wrong in the same way —
// "Shop now" over "book a free consultation" sends a buyer to a calendar, and
// "Book now" over a product page sends them nowhere they can book.

/**
 * What each button ASKS FOR, keyed off the shared vocabulary (D10).
 *
 * THE KEYS ARE `CtaType`, so this is exhaustive by construction: adding a
 * button to `CTA_OPTIONS` without saying what it asks for stops compiling, and
 * a button removed from the vocabulary cannot be left here as a dead entry
 * pointing at a value no ad can hold. A hand-written set of string literals —
 * which is what this was first — is a second source of truth for values that
 * are PERSISTED on launched ads, and the creative boundary test caught it.
 *
 * `LEARN_MORE` is deliberately `null`: it asks for nothing in particular, so it
 * can never be the wrong button for any copy.
 */
export const CTA_INTENT: Readonly<Record<CtaType, "buy" | "book" | "signup" | null>> = {
  SHOP_NOW: "buy",
  LEARN_MORE: null,
  CONTACT_US: "book",
  BOOK_NOW: "book",
  GET_QUOTE: "book",
  DOWNLOAD: "signup",
  SIGN_UP: "signup",
};

function ctaIntent(value: string): "buy" | "book" | "signup" | null {
  const known = CTA_OPTIONS.find((option) => option.value === value);
  return known ? CTA_INTENT[known.value] : null;
}

const BOOKING_LANGUAGE =
  /\b(book (?:a|an|your)|consultation|appointment|get a quote|call us|speak to|schedule)\b/i;
const BUYING_LANGUAGE = /\b(shop|buy|order|add to (?:cart|bag)|in stock|free shipping|checkout)\b/i;
const SIGNUP_LANGUAGE = /\b(sign up|subscribe|join|download|newsletter|free trial)\b/i;

// ── 5. a different domain in the copy than the one it links to ──────────────
//
// Deterministic and real: copy that says "visit shopname.com" while the button
// goes somewhere else is a destination mismatch anyone can verify. The JUDGEMENT
// half of message match — does this copy describe what is actually on that page
// — is the model's, and it can only warn.

const DOMAIN_IN_TEXT = /\b((?:[a-z0-9-]+\.)+(?:com|co|net|org|io|shop|store|in|uk|ca|au|de|fr))\b/gi;

/**
 * Every deterministic finding for one ad.
 *
 * `facts` are the store-grounded pools (Step 6g). An EMPTY pool is the
 * interesting case rather than an error: with nothing to trace a claim to,
 * every checkable claim is blocked, which is the correct behaviour for a
 * workspace nobody has crawled.
 */
export function reviewMetaCreative(input: {
  creative: MetaCreativeUnderReview;
  facts: CreativeFacts;
  /** From `validateCreative` — an empty or over-long field. Already computed. */
  sendabilityProblems?: readonly string[];
  /** From `checkAdMedia` — never blocking, carried so one list covers the ad. */
  mediaWarnings?: readonly string[];
}): MetaPolicyFinding[] {
  const findings: MetaPolicyFinding[] = [];
  const creative = input.creative;

  const textFields: { field: MetaPolicyField; text: string }[] = [
    { field: "primaryText", text: creative.primaryText },
    { field: "headline", text: creative.headline },
    { field: "description", text: creative.description },
  ];

  // ── the grounding layer, REUSED and not restated ────────────────────────
  const grounding = checkGrounding({
    fields: {
      primaryText: creative.primaryText,
      headline: creative.headline,
      description: creative.description,
    },
    facts: input.facts,
  });
  for (const issue of grounding.issues) {
    findings.push(fromGroundingIssue(issue));
  }

  // ── the five checks that layer does not make ────────────────────────────
  for (const { field, text } of textFields) {
    if (text.trim().length === 0) continue;

    const beforeAfter = BEFORE_AFTER.exec(text);
    if (beforeAfter) {
      findings.push({
        field,
        code: "before_after",
        severity: "block",
        phrase: beforeAfter[0].trim(),
        message:
          "Meta restricts before-and-after framing, whatever the evidence behind it. " +
          "Describe what the product does instead of staging the comparison.",
      });
    }

    const affiliation = AFFILIATION.exec(text);
    if (affiliation) {
      findings.push({
        field,
        code: "claimed_affiliation",
        severity: "block",
        phrase: affiliation[0].trim(),
        message:
          "This claims a relationship with a company whose endorsement this app has no " +
          "evidence of. Remove it, or say what the relationship actually is.",
      });
    }

    const shouting = capsFinding(text);
    if (shouting) {
      findings.push({
        field,
        code: "excessive_caps",
        severity: "warn",
        phrase: shouting,
        message:
          "This is mostly capitals. Meta's own guidance is against shouting in ad text, " +
          "and it reads as spam — it will still be sent.",
      });
    }

    const marks = (text.match(/[!?]/g) ?? []).length;
    if (marks > MAX_EXCLAMATIONS || /[!?]{2,}/.test(text)) {
      findings.push({
        field,
        code: "excessive_punctuation",
        severity: "warn",
        phrase: /[!?]{2,}/.exec(text)?.[0] ?? `${marks} marks`,
        message:
          "Repeated exclamation or question marks read as spam and Meta's guidance is " +
          "against them. It will still be sent.",
      });
    }
  }

  // ── the button against the words ────────────────────────────────────────
  const ctaFinding = ctaMismatch(creative);
  if (ctaFinding) findings.push(ctaFinding);

  // ── a different domain than the destination ─────────────────────────────
  findings.push(...destinationFindings(creative, textFields));

  // ── the sendability problems, so ONE list covers the whole ad ───────────
  //
  // `validateCreative` already produced these (an empty field, an over-long
  // one). They are blocking by definition — Meta would refuse the request — and
  // carrying them here means a merchant reads one list rather than assembling
  // two screens' worth.
  for (const problem of input.sendabilityProblems ?? []) {
    findings.push({
      field: fieldFromProblem(problem),
      code: "not_sendable",
      severity: "block",
      phrase: "",
      message: problem,
    });
  }

  // ── the media findings, which never block (D61) ─────────────────────────
  for (const warning of input.mediaWarnings ?? []) {
    findings.push({
      field: "media",
      code: "media_check",
      severity: "warn",
      phrase: "",
      message: warning,
    });
  }

  return findings;
}

/** A grounding issue, mapped onto this review's field union. */
function fromGroundingIssue(issue: GroundingIssue): MetaPolicyFinding {
  return {
    field: isPolicyField(issue.field) ? issue.field : "primaryText",
    code: issue.kind,
    // EVERY GROUNDING ISSUE BLOCKS. That layer's whole design is that a claim
    // tracing to nothing is refused rather than flagged — "an absence of
    // evidence is not a free pass" — and downgrading it here would quietly
    // undo D60.
    severity: "block",
    phrase: issue.phrase,
    message: issue.message,
  };
}

function isPolicyField(value: string): value is MetaPolicyField {
  return (META_POLICY_FIELDS as readonly string[]).includes(value);
}

/**
 * Which field a sendability sentence is about.
 *
 * `describeCreativeProblem` writes "Primary text is empty." and similar, so the
 * label is the only thing in it that names a field. Falling back to
 * `primaryText` rather than dropping the finding: a blocking problem attached
 * to the wrong field is recoverable, one that vanished is not.
 */
function fieldFromProblem(message: string): MetaPolicyField {
  if (/^primary text/i.test(message)) return "primaryText";
  if (/^headline/i.test(message)) return "headline";
  if (/^description/i.test(message)) return "description";
  if (/call to action/i.test(message)) return "callToAction";
  return "primaryText";
}

/** The longest all-caps stretch, when the field reads as shouting. */
function capsFinding(text: string): string | null {
  const letters = text.replace(/[^\p{L}]/gu, "");
  if (letters.length >= CAPS_MIN_LETTERS) {
    const upper = letters.replace(/[^\p{Lu}]/gu, "").length;
    if (upper / letters.length > CAPS_MAX_RATIO) return text.trim().slice(0, 60);
  }

  // A single long all-caps WORD is shouting even in an otherwise normal line.
  // The length floor is what keeps "NEW", "UK" and "SALE" from firing — an
  // acronym is not a raised voice.
  const shouted = new RegExp(`\\b\\p{Lu}{${CAPS_MAX_WORD_LENGTH + 1},}\\b`, "u").exec(text);
  return shouted ? shouted[0] : null;
}

/** The button a merchant picked, against what their own copy asks for. */
function ctaMismatch(creative: MetaCreativeUnderReview): MetaPolicyFinding | null {
  const copy = `${creative.primaryText} ${creative.headline} ${creative.description}`;
  const cta = creative.callToAction;

  const intent = ctaIntent(cta);

  if (intent === "buy" && BOOKING_LANGUAGE.test(copy) && !BUYING_LANGUAGE.test(copy)) {
    return {
      field: "callToAction",
      code: "cta_mismatch",
      severity: "warn",
      phrase: cta,
      message:
        "The copy asks the reader to book or enquire, and the button says buy. Whichever " +
        "is right, the other one sends them somewhere they cannot do it.",
    };
  }

  if (intent === "book" && BUYING_LANGUAGE.test(copy) && !BOOKING_LANGUAGE.test(copy)) {
    return {
      field: "callToAction",
      code: "cta_mismatch",
      severity: "warn",
      phrase: cta,
      message:
        "The copy asks the reader to buy, and the button asks them to book or get in " +
        "touch. One of the two is pointing at the wrong thing.",
    };
  }

  if (intent === "signup" && BUYING_LANGUAGE.test(copy) && !SIGNUP_LANGUAGE.test(copy)) {
    return {
      field: "callToAction",
      code: "cta_mismatch",
      severity: "warn",
      phrase: cta,
      message:
        "The copy is about buying and the button asks the reader to sign up. Check the " +
        "button matches what the landing page actually offers.",
    };
  }

  return null;
}

/** A domain named in the copy that is not the one the ad links to. */
function destinationFindings(
  creative: MetaCreativeUnderReview,
  textFields: { field: MetaPolicyField; text: string }[],
): MetaPolicyFinding[] {
  const destination = hostOf(creative.linkUrl);
  if (!destination) return [];

  const findings: MetaPolicyFinding[] = [];
  for (const { field, text } of textFields) {
    // A FRESH REGEX PER FIELD. A `/g` pattern carries `lastIndex` between
    // calls, so reusing one across three fields silently skips matches in the
    // second and third — the classic version of this bug.
    const pattern = new RegExp(DOMAIN_IN_TEXT.source, "gi");
    for (const match of text.matchAll(pattern)) {
      const named = match[1].toLowerCase();
      if (!sameSite(named, destination)) {
        findings.push({
          field,
          code: "destination_mismatch",
          severity: "warn",
          phrase: match[1],
          message:
            `This names ${match[1]}, and the ad's button goes to ${destination}. A reader ` +
            "who clicks lands somewhere other than where the copy sent them.",
        });
      }
    }
  }
  return findings;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Same site, allowing a subdomain either way.
 *
 * `shop.example.com` in the copy and `example.com` as the destination is not a
 * mismatch worth a finding — warning about it would train merchants to ignore
 * the check, which is the only way this check can fail.
 */
function sameSite(named: string, destination: string): boolean {
  return (
    named === destination ||
    named.endsWith(`.${destination}`) ||
    destination.endsWith(`.${named}`)
  );
}

// ── the verdict ─────────────────────────────────────────────────────────────

export interface MetaPolicyVerdict {
  /** No BLOCKING finding. Warnings never affect it. */
  pass: boolean;
  findings: MetaPolicyFinding[];
  /** Findings grouped by the field a merchant would go and fix. */
  byField: Record<MetaPolicyField, MetaPolicyFinding[]>;
  blockingCount: number;
  warningCount: number;
}

export function summariseFindings(findings: readonly MetaPolicyFinding[]): MetaPolicyVerdict {
  const byField = Object.fromEntries(
    META_POLICY_FIELDS.map((field) => [field, [] as MetaPolicyFinding[]]),
  ) as Record<MetaPolicyField, MetaPolicyFinding[]>;

  let blockingCount = 0;
  let warningCount = 0;
  for (const finding of findings) {
    byField[finding.field].push(finding);
    if (finding.severity === "block") blockingCount += 1;
    else warningCount += 1;
  }

  return {
    pass: blockingCount === 0,
    findings: [...findings],
    byField,
    blockingCount,
    warningCount,
  };
}
