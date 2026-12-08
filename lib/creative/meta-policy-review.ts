import {
  META_POLICY_FIELDS,
  summariseFindings,
  type MetaCreativeUnderReview,
  type MetaPolicyField,
  type MetaPolicyFinding,
  type MetaPolicyVerdict,
} from "./meta-policy";
import type { PolicyStatus } from "../domain/vocabulary";
import { CTA_OPTIONS } from "./concepts";

// ─────────────────────────────────────────────────────────────────────────────
// THE MODEL'S HALF OF THE META CREATIVE REVIEW. **PURE — prompt and parser.**
//
// ── IT MAY ONLY EVER ADD A WARNING ──
//
// §3.6.3: deterministic code decides what is TRUE; the model decides what
// things MEAN. `meta-policy.ts` produces the blocking findings and IS the gate;
// everything that comes back from here is forced to `severity: "warn"` by
// `mergeReview`, whatever the model said about itself.
//
// That is not caution about model quality, it is the only arrangement in which
// the deterministic layer means anything. A reviewer that could raise a block
// would make merchants argue with it; a reviewer that could CLEAR one would
// make every deterministic refusal advisory — and D60's whole design is that a
// claim tracing to nothing is refused rather than flagged.
//
// So the model is asked for the judgements a word list genuinely cannot make:
// whether the copy describes what is actually at the destination, whether the
// promise is one the business can keep, and whether the tone would read as
// spam. Each comes back attached to a FIELD, because "this ad has a problem" is
// not something anyone can act on.
//
// ── IT IS NEVER THE THING THAT APPROVES ──
//
// A model reply cannot produce `passed`: `deriveStatus` reads the DETERMINISTIC
// blocking count, and the model's notes only ever change what is displayed
// beside it. A run that fails, times out or returns nonsense therefore degrades
// to the deterministic verdict rather than to "unreviewed" — the checks that
// actually gate a launch all ran.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A whole ad's review is three short fields plus notes — and, since each note
 * may carry replacement wording for its field, room for that text too.
 */
export const META_REVIEW_MAX_OUTPUT_TOKENS = 2_500;

export interface MetaReviewContext {
  creative: MetaCreativeUnderReview;
  /** The business, from the crawl. The reviewer judges the copy against this. */
  businessSummary: string;
  /** The grounded fact pools, so the model sees the same evidence the gate did. */
  productFacts: readonly string[];
  policyFacts: readonly string[];
  /** The campaign's objective, in this project's vocabulary. */
  objective: string;
}

export interface MetaReviewNote {
  field: MetaPolicyField;
  message: string;
  /**
   * The model's proposed new text for the field, or null. UNTRUSTED: it is
   * kept only if `meta-policy-fix.ts` verifies it clears the note's field and
   * introduces no deterministic finding (no invented claim, figure or policy).
   */
  replacement?: string | null;
}

export interface MetaReviewReply {
  /** One sentence a merchant reads first. Never a verdict on its own. */
  summary: string;
  notes: MetaReviewNote[];
}

export function buildMetaReviewPrompt(context: MetaReviewContext): string {
  const creative = context.creative;
  return [
    "You are reviewing ONE Meta ad before it is submitted, on behalf of the",
    "business that wrote it. Report problems a careful media buyer would raise.",
    "",
    "THE BUSINESS",
    context.businessSummary,
    `Campaign objective: ${context.objective}`,
    "",
    "WHAT THE BUSINESS CAN ACTUALLY SUPPORT",
    context.productFacts.length > 0
      ? context.productFacts.map((fact) => `- ${fact}`).join("\n")
      : "- nothing was supplied, so any specific claim is unsupported",
    context.policyFacts.length > 0
      ? context.policyFacts.map((fact) => `- ${fact}`).join("\n")
      : "- no published policy, so any shipping/returns/warranty claim is unsupported",
    "",
    "THE AD",
    `Primary text: ${creative.primaryText}`,
    `Headline: ${creative.headline}`,
    `Description: ${creative.description}`,
    `Button: ${creative.callToAction}`,
    `Button goes to: ${creative.linkUrl}`,
    "",
    "WHAT TO LOOK FOR",
    "- DESTINATION MATCH: would someone who read this ad find what it describes",
    "  at that address? Say so if the copy promises something the link does not",
    "  obviously lead to.",
    "- A PROMISE THE BUSINESS CANNOT KEEP, given the facts above.",
    "- TONE that would read as spam or pressure to a normal reader.",
    "- ANYTHING A REASONABLE PERSON WOULD CALL MISLEADING, even if every",
    "  individual word is true.",
    "",
    "RULES",
    "- report only what is WRONG. Do not compliment, and do not rewrite a field",
    "  that has no problem.",
    "- attach every note to exactly one field:",
    `  ${META_POLICY_FIELDS.join(", ")}.`,
    "- one sentence per note, naming what is wrong and why, written to the",
    "  business owner. Never refer to yourself or to \"the reviewer\".",
    "- for each note, give \"replacement\": the COMPLETE new text for that field",
    "  that fixes the problem, built ONLY from the facts listed above and the",
    "  ad's own wording. Never add an offer, product, price, figure, discount,",
    "  guarantee, delivery or returns promise, or service the facts do not state.",
    "  For the button, the replacement is one of: " +
      CTA_OPTIONS.map((option) => option.value).join(", ") + ".",
    "  Use null when the facts do not support replacement wording, and always",
    "  for media — the business then gets an instruction instead of your guess.",
    "- if nothing is wrong, return an empty notes array. An empty array is a",
    "  perfectly good answer and is better than a note invented to fill it.",
    "- never cite a statistic, a benchmark or a policy document — you have none,",
    "  and a rule you invent is worse than one you leave out.",
    "",
    "Reply with JSON only, exactly this shape:",
    "{",
    '  "summary": "…",',
    '  "notes": [{ "field": "headline", "message": "…", "replacement": "…" }]',
    "}",
  ].join("\n");
}

export class MetaReviewParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetaReviewParseError";
  }
}

/**
 * Read the reviewer's reply.
 *
 * VALIDATED, NEVER COERCED — except in one direction: a note against a field
 * this app does not model is DROPPED rather than refused. The reply is
 * advisory, so one unusable note must not throw away the rest of a review the
 * merchant has already paid for. A malformed reply as a whole still throws,
 * because at that point there is nothing to keep.
 */
export function parseMetaReviewReply(value: unknown): MetaReviewReply {
  if (typeof value !== "object" || value === null) {
    throw new MetaReviewParseError("The reply was not an object.");
  }
  const row = value as Record<string, unknown>;

  const summary = typeof row.summary === "string" ? row.summary.trim().slice(0, 600) : "";
  if (summary.length === 0) {
    throw new MetaReviewParseError("The reply carried no summary.");
  }

  const rawNotes = Array.isArray(row.notes) ? row.notes : [];
  const notes: MetaReviewNote[] = [];
  for (const entry of rawNotes) {
    if (typeof entry !== "object" || entry === null) continue;
    const note = entry as Record<string, unknown>;
    const field = note.field;
    const message = typeof note.message === "string" ? note.message.trim().slice(0, 400) : "";
    if (typeof field !== "string" || message.length === 0) continue;
    if (!(META_POLICY_FIELDS as readonly string[]).includes(field)) continue;
    // A missing or unusable replacement is simply absent — the note stands.
    const replacement =
      typeof note.replacement === "string" && note.replacement.trim().length > 0
        ? note.replacement.trim().slice(0, 2_000)
        : null;
    notes.push({ field: field as MetaPolicyField, message, replacement });
  }

  return { summary, notes };
}

/**
 * The deterministic findings, plus the reviewer's notes as WARNINGS.
 *
 * `reply` may be null — a failed, refused or unreadable model call. The verdict
 * is then the deterministic one, which is the half that gates, so a provider
 * outage degrades the review rather than voiding it.
 */
export function mergeReview(
  deterministic: readonly MetaPolicyFinding[],
  reply: MetaReviewReply | null,
): MetaPolicyVerdict {
  const merged: MetaPolicyFinding[] = [...deterministic];

  for (const note of reply?.notes ?? []) {
    merged.push({
      field: note.field,
      code: "reviewer_note",
      // FORCED, whatever the model said. See the header: a reviewer that could
      // raise a block would make the deterministic layer arguable.
      severity: "warn",
      phrase: "",
      message: note.message,
      // CARRIED, NOT TRUSTED. `suggestFixes` re-verifies every replacement
      // before anything is stored with it.
      replacement: note.replacement ?? null,
    });
  }

  return summariseFindings(merged);
}

/**
 * The stored status.
 *
 * `manual_review` is NOT a third outcome of the same question — it is this app
 * saying it could not finish asking. A run whose model half failed still has
 * every deterministic check behind it, so a clean one is reported as
 * `manual_review` rather than `passed`: "nothing blocking was found AND a
 * reviewer looked" is a different claim from "nothing blocking was found", and
 * collapsing them is how an unreviewed ad comes to read as an approved one.
 *
 * A BLOCKING FINDING IS `needs_revision` WHATEVER THE MODEL DID, because the
 * deterministic half is complete on its own.
 */
export function deriveStatus(
  verdict: MetaPolicyVerdict,
  reviewerRan: boolean,
): PolicyStatus {
  if (verdict.blockingCount > 0) return "needs_revision";
  return reviewerRan ? "passed" : "manual_review";
}

/** One sentence for the merchant, from whichever halves actually ran. */
export function describeVerdict(
  verdict: MetaPolicyVerdict,
  reply: MetaReviewReply | null,
): string {
  if (verdict.blockingCount > 0) {
    const blocking = verdict.blockingCount;
    return (
      `${blocking} thing${blocking === 1 ? "" : "s"} must be fixed before this ad can be ` +
      `sent${verdict.warningCount > 0 ? `, and ${verdict.warningCount} worth a look` : ""}.`
    );
  }
  if (!reply) {
    return (
      "Nothing blocking was found by the automatic checks. The written review could not " +
      "be completed, so this has not had a second read."
    );
  }
  return reply.summary;
}
