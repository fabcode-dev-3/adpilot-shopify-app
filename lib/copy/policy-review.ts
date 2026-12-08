import { callAnthropicJson, parseJsonReply, type AiResult } from "../ai/anthropic";
import type { CopyContext } from "./context";
import {
  performanceCheckKeys,
  type PerformanceCheck,
  type PerformanceCheckKey,
  type PolicyIssue,
  type PolicyQualityRating,
  type PolicyReviewResult,
} from "./policy-checks";

// ─────────────────────────────────────────────────────────────────────────────
// THE AI POLICY PASS. Two roles, one call.
//
//   ROLE 1 — a strict POLICY reviewer. A hard gate: a blocking finding is a
//            reason a human has to look before this ad runs.
//   ROLE 2 — a 20-year media buyer running a pre-launch HYGIENE check. Purely
//            informational; it never blocks, it tells the merchant what an
//            expert would have flagged.
//
// ── IT FAILS CLOSED ──
//
// An unreadable reply is treated as NOT PASSING, not as passing. The alternative
// is that a provider hiccup silently ships unreviewed copy, which is the one
// outcome this call exists to prevent.
//
// ── IT IS NOT THE GROUNDING CHECK, AND MUST NOT BE TRUSTED AS ONE ──
//
// `checkGrounding` and `pricingViolations` are deterministic and authoritative.
// This pass reports the judgement calls a word list cannot make, and where the
// two disagree about groundedness the deterministic one wins — see
// `reconcileGroundednessCheck`. The reference shipped without that rule and
// rendered "Groundedness PASS — 'Handcrafted' is not used" above a description
// that began with the word "Handcrafted".
//
// ── THE REVIEWER SEES EXACTLY WHAT THE DRAFTER SAW ──
//
// Same `CopyContext`, same evidence blocks, landing page included. Withholding
// the page is what made the reference block copy that was TRUE: a figure printed
// in the landing page's own title, refused as "fabricated … unless this figure
// is published". It was published. Two verdicts on one claim, disagreeing only
// because one of them had the evidence.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A reviewer writes a note per check plus a reason per issue, so the reply is
 * several times the size of the copy it grades. The client's default ceiling is
 * sized for ONE ad's text, and a truncated reply is unparseable JSON — which
 * this function would then report as a blocking issue, i.e. a red badge caused
 * by our own output cap.
 */
export const REVIEW_MAX_OUTPUT_TOKENS = 6_000;
export const REVIEW_TIMEOUT_MS = 120_000;

const CHECK_DEFINITIONS: Record<PerformanceCheckKey, string> = {
  message_match:
    "message_match — does the copy's language plausibly continue the searcher's intent (the keywords above) into the ad, rather than feeling disconnected from what they were looking for?",
  specificity:
    "specificity — does the copy use concrete, verifiable details (a real capability, deliverable, material or timeframe) instead of generic filler adjectives?",
  differentiation:
    "differentiation — does each line make a genuinely distinct selling point rather than repeating the same argument reworded?",
  cta_clarity:
    "cta_clarity — is there at least one clear, specific call to action a reader could act on immediately? NOTE: a Google Responsive Search Ad has NO CTA BUTTON — Google assembles the headlines and descriptions itself. An imperative phrase in ANY headline or description satisfies this. Do not look for button labels such as \"Add to Cart\".",
  diversity:
    "diversity — across the whole set, is there real variety in opening words, sentence structure and theme, rather than one shape repeated?",
  benefit_over_feature:
    "benefit_over_feature — does the copy translate capabilities into customer outcomes (what the customer GETS) rather than only listing attributes?",
  trust_signal:
    "trust_signal — is there at least one credibility element somewhere in the set, WHERE THE EVIDENCE SUPPORTS ONE? If the evidence lists no trust signal, pass this check and say so — do NOT advise adding one, because anything added would be invented.",
  readability:
    "readability — is the language simple, clear and grammatically correct, with no awkward phrasing that would slow a reader down?",
  urgency_integrity:
    "urgency_integrity — if any urgency or offer language is used, is it specific and genuinely tied to the evidence (a real deadline, a real constraint) rather than generic filler urgency?",
  character_budget:
    "character_budget — do the headlines and descriptions make reasonably efficient use of the available character limit, so they carry maximum persuasive content within the format?",
  groundedness:
    "groundedness — is EVERY checkable factual claim (what it is made of, where it comes from, how it is made, what is promised, any number, any credential) either stated in the evidence above or a clear synonym of something there? Softer wording must NOT be upgraded into a stronger claim — \"crafted\" does not licence \"handcrafted\". Fail this check if any such claim cannot be traced to the evidence, and NAME the claim.",
};

export interface PolicyReviewInput {
  workspaceId: string;
  headlines: readonly string[];
  descriptions: readonly string[];
  context: CopyContext;
}

/**
 * The verdict a failed or unreadable review produces.
 *
 * A BLOCKING issue with `index: -1`: it is about the set, not about a line, and
 * `verdictMismatches` skips set-level findings precisely so this cannot be
 * mistaken for a claim about text the copy does not hold.
 */
export function unreviewedVerdict(reason: string): PolicyReviewResult {
  return {
    pass: false,
    summary: `${reason} The copy was not reviewed, so it is held for a human to look at.`,
    issues: [
      { field: "headline", index: -1, text: "", reason, severity: "block" },
    ],
    qualityRating: "weak",
    qualityReasoning: "Not evaluated — the review did not complete.",
    performanceChecks: [],
  };
}

export function buildReviewPrompt(input: PolicyReviewInput): string {
  const keys = performanceCheckKeys();
  const sections = [
    `HEADLINES:\n${input.headlines.map((h, i) => `${i}. ${h}`).join("\n")}`,
    `DESCRIPTIONS:\n${input.descriptions.map((d, i) => `${i}. ${d}`).join("\n")}`,
  ].join("\n\n");

  return `You are acting as two roles for this Google Ads copy: (1) a strict POLICY compliance reviewer, and (2) a 20-year veteran media buyer running a pre-launch PERFORMANCE hygiene check. Role 1 is a hard gate; role 2 is informational — it never blocks the copy, it tells the user what a human expert would flag before hitting launch.

${input.context.blocks.business}

${input.context.blocks.facts}

${input.context.blocks.landingPage ? `${input.context.blocks.landingPage}\n\n` : ""}${input.context.blocks.keywords}

A claim is SUBSTANTIATED when the evidence above states it. Everything above was read from this advertiser's own website and published pages — treat it as verified fact, not as an unsourced assertion, and do NOT ask for a citation, a portfolio link or a third-party audit for a figure that appears there. Only flag a claim the evidence does not support.

AD COPY TO REVIEW:
${sections}

ROLE 1 — POLICY: for each line, decide whether it violates Google Ads policy. Common violation types: unsubstantiated superlative or absolute claims ("best", "#1", "guaranteed" with no proof), fabricated urgency or scarcity, prohibited or restricted content (health, medical or financial promises, before/after claims), calling out the reader's personal attributes or circumstances (including indirect or rhetorical framing), trademark misuse, misleading claims, excessive punctuation or ALL CAPS, and a destination mismatch with the landing page shown above.

ROLE 2 — PERFORMANCE HYGIENE: evaluate the copy as a WHOLE SET against each check and mark it pass/fail with a short note:
${keys.map((k) => `  - ${CHECK_DEFINITIONS[k]}`).join("\n")}
This is a heuristic read on the TEXT ONLY — explicitly NOT a prediction of click-through rate, conversion rate or ad performance, which depend on targeting, bids, market and timing you cannot see.

Also give an overall QUALITY read ("strong" / "moderate" / "weak") summarising the hygiene checklist, with one sentence of reasoning.

Return ONLY the JSON object below and NOTHING else — no markdown fences, no commentary before or after it:
{
  "issues": [
    { "field": "headline"|"description", "index": 0, "reason": "short reason", "severity": "block"|"warn" }
  ],
  "summary": "one sentence: clean pass, or what failed and why",
  "qualityRating": "strong"|"moderate"|"weak",
  "qualityReasoning": "one sentence overall — not a performance guarantee",
  "performanceChecks": [
    { "check": ${keys.map((k) => `"${k}"`).join("|")}, "passed": true|false, "note": "one short sentence" }
  ]
}
Include exactly one entry per performance check key. An empty "issues" array means the copy is policy-clean. Only flag genuine policy risk — never invent an issue for a stylistic preference; those belong in performanceChecks.`;
}

/**
 * Reads the model's verdict, filling every issue's `text` FROM THE ARRAY WE SENT.
 *
 * The model reports an index; it never supplies the text. That is what makes the
 * stored verdict quotable against the stored copy, and what lets
 * `verdictMismatches` assert the two describe one attempt.
 */
export function parseReview(
  text: string,
  headlines: readonly string[],
  descriptions: readonly string[],
): PolicyReviewResult {
  const payload = parseJsonReply(text);
  if (payload === null || typeof payload !== "object") throw new Error("review is not an object");
  const raw = payload as Record<string, unknown>;

  const rawIssues = Array.isArray(raw.issues) ? raw.issues : [];
  const issues: PolicyIssue[] = [];
  for (const entry of rawIssues) {
    if (entry === null || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    if (row.field !== "headline" && row.field !== "description") continue;
    const field = row.field;
    const index = typeof row.index === "number" ? Math.trunc(row.index) : -1;
    const list = field === "headline" ? headlines : descriptions;
    issues.push({
      field,
      index,
      // From OUR array, never from the model. An index outside the set yields
      // "" and becomes a set-level finding rather than an invented quotation.
      text: list[index] ?? "",
      reason: typeof row.reason === "string" && row.reason.trim() ? row.reason.trim() : "Flagged by the policy reviewer.",
      severity: row.severity === "warn" ? "warn" : "block",
    });
  }

  const rating: PolicyQualityRating =
    raw.qualityRating === "strong" || raw.qualityRating === "weak"
      ? raw.qualityRating
      : "moderate";

  const reported = new Map<string, { passed?: unknown; note?: unknown }>();
  if (Array.isArray(raw.performanceChecks)) {
    for (const entry of raw.performanceChecks) {
      if (entry === null || typeof entry !== "object") continue;
      const row = entry as Record<string, unknown>;
      if (typeof row.check === "string") reported.set(row.check, row);
    }
  }

  // Every key, always, in our own order. A check the reviewer omitted defaults
  // to PASSED and says it was not evaluated — a missing answer is not a failure,
  // and inventing a failure would gate copy on the reviewer's formatting.
  const performanceChecks: PerformanceCheck[] = performanceCheckKeys().map((check) => {
    const found = reported.get(check);
    const note = typeof found?.note === "string" ? found.note.trim() : "";
    return {
      check,
      passed: typeof found?.passed === "boolean" ? found.passed : true,
      note: note || "Not evaluated by the reviewer.",
    };
  });

  const blocking = issues.filter((issue) => issue.severity === "block");
  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";

  return {
    pass: blocking.length === 0,
    summary:
      summary ||
      (blocking.length === 0
        ? "Passed — no policy issues found."
        : `Failed — ${blocking.length} issue(s) flagged.`),
    issues,
    qualityRating: rating,
    qualityReasoning:
      typeof raw.qualityReasoning === "string" && raw.qualityReasoning.trim()
        ? raw.qualityReasoning.trim()
        : "Not provided by the reviewer.",
    performanceChecks,
  };
}

export interface PolicyReviewPorts {
  callAi: typeof callAnthropicJson;
}

export function defaultPolicyReviewPorts(): PolicyReviewPorts {
  return { callAi: callAnthropicJson };
}

/**
 * Reviews one set of copy.
 *
 * Returns the transport's `AiResult`, so a caller can tell a REFUSAL (rate
 * limit, cost ceiling, provider down — nothing was reviewed, say so) apart from
 * a VERDICT. Collapsing the two would present "we could not look" as "we looked
 * and it failed".
 */
export async function reviewAdCopyPolicy(
  input: PolicyReviewInput,
  ports: PolicyReviewPorts = defaultPolicyReviewPorts(),
): Promise<AiResult<PolicyReviewResult>> {
  return ports.callAi(
    {
      workspaceId: input.workspaceId,
      units: 1,
      subject: "ad copy",
      maxOutputTokens: REVIEW_MAX_OUTPUT_TOKENS,
      timeoutMs: REVIEW_TIMEOUT_MS,
      // A review inside a generation run is the half that makes the drafts
      // usable. Refusing it mid-run would leave copy that was paid for and
      // never checked — see the drafter's note in `generate.ts`.
      costMode: "record",
    },
    buildReviewPrompt(input),
    (text) => parseReview(text, input.headlines, input.descriptions),
  );
}
