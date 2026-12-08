import { callAnthropicJson, parseJsonReply, type AiFailure, type AiResult } from "../ai/anthropic";
import { checkGrounding, type GroundingIssue } from "../creative/grounding";
import { collapseWhitespace } from "./rsa";
import { clampPhrase } from "./phrase";
import { pricingViolations, unsupportedPromises } from "./facts";
import { renderDrafterPrompt, headlineBatchAngles, type CopyContext } from "./context";
import {
  describeLineIssues,
  prepareDraft,
  stripKeywordVerbatim,
  lineKey,
  unavailableLines,
  DESCRIPTION_DRAFT_COUNT,
  RSA_TARGET_DESCRIPTIONS,
  RSA_TARGET_HEADLINES,
  type LineIssue,
} from "./draft";
import { MAX_DESCRIPTION_CHARS, MAX_HEADLINE_CHARS, MIN_DESCRIPTIONS, MIN_HEADLINES } from "./rsa";
import {
  blockingIssues,
  buildRegenerationFeedback,
  hasUnresolvedFindings,
  toHistoryEntry,
  type PolicyHistoryEntry,
  type PolicyIssue,
} from "./policy-checks";
import {
  buildPersistedPolicy,
  pickBetterOutcome,
  isSavable,
  verdictMismatches,
  type AttemptOutcome,
  type PersistedPolicy,
} from "./outcome";
import { reviewAdCopyPolicy, unreviewedVerdict, type PolicyReviewPorts } from "./policy-review";
import { RunClock, type RunTimings } from "./timing";

// ─────────────────────────────────────────────────────────────────────────────
// WRITING A RESPONSIVE SEARCH AD. Draft → prepare → ground → review → retry.
//
// ── IT REFUSES RATHER THAN SAVING WHATEVER IT REACHED ──
//
// A set that never reaches 15 usable headlines and 4 usable descriptions is a
// HARD FAILURE. The reference saved whatever state it got to, and what that
// produced in its live database was every headline cut mid-word at exactly 30
// characters, stored with a "manual review" badge, and shipped by the launch
// route. Refusing costs a merchant one click; saving that costs them an ad.
//
// ── NOTHING IS EVER INVENTED TO REACH A COUNT ──
//
// Not a headline to reach fifteen, not a sentence to fill a description. The
// drafter is asked for MORE than is kept so that dropping a bad line usually
// still fills the set, and when it does not, the run says so.
//
// ── THE BEST ATTEMPT IS KEPT, NOT THE LAST ──
//
// See `outcome.ts`. Regeneration is not monotonic.
//
// ── PORTS ARE INJECTABLE, WHICH IS HOW THIS IS TESTED ──
//
// Every model call goes through a port defaulting to the real implementation, so
// the refusal paths — a malformed reply, an ungrounded claim that survives, a
// cost ceiling, a set that never fills — are exercised with fixtures, with no
// API key, no network and no database.
// ─────────────────────────────────────────────────────────────────────────────

/** Draft + review pairs. Beyond three, a model is not converging, it is guessing. */
export const MAX_ATTEMPTS = 3;

/**
 * How many headlines one call is asked for, and how many such calls.
 *
 * ── THE FAILURE THIS SIZING EXISTS TO END ──
 *
 * The drafter asked for 30 headlines AND 8 descriptions in one reply against a
 * 4,000-token ceiling. On a reasoning model the thinking and the answer come out
 * of the SAME budget, so the JSON arrived cut off, the client refused it
 * (`stop_reason: "max_tokens"`), and the merchant was told "the reply was longer
 * than this app allows" — on every attempt, because each retry sent the
 * identical request and was cut off in the identical place. Nothing was ever
 * saved. This project had already written the same diagnosis for the keyword
 * classifier; the copy drafter had not learned it.
 *
 * Three batches of ten is the fix at the cause. The over-draw is UNCHANGED at
 * 30 candidates and the final requirement is UNCHANGED at 15 — what changed is
 * that no single reply has to carry thirty headlines plus eight descriptions.
 * Ten short strings is roughly 120 tokens of JSON, so the ceiling below is
 * something like ten times the answer's size and the thinking has room.
 */
export const HEADLINE_BATCH_SIZE = 10;
export const HEADLINE_BATCH_COUNT = 3;

/**
 * Per-call ceilings, sized to the batch rather than to the whole set.
 *
 * Generous against the JSON (a ten-headline reply is ~120 tokens, an
 * eight-description reply ~350) precisely because the margin is what the
 * model's deliberation spends. Being wrong here does not look like a limit — it
 * looks like the AI service failing.
 */
export const HEADLINE_BATCH_MAX_OUTPUT_TOKENS = 1_500;
export const DESCRIPTION_MAX_OUTPUT_TOKENS = 2_000;

/**
 * How long ONE draft batch may take.
 *
 * Ten short headlines at `low` effort is a small, fast call. The previous 120s
 * was copied from the review's budget and meant a single hung batch held the
 * whole run for two minutes before the retry that would hang for two more — the
 * merchant waiting four minutes to be told the same thing twice. Cutting it
 * makes a stuck call fail while there is still budget to try again, which is the
 * opposite of raising a timeout to paper over slowness.
 */
export const DRAFT_TIMEOUT_MS = 45_000;
export const REPAIR_MAX_OUTPUT_TOKENS = 1_500;

/**
 * Deliberation effort for the drafter, and why it is `low`.
 *
 * The same setting and the same reasoning as `CLASSIFIER_EFFORT`: on this model
 * thinking tokens are drawn from the output ceiling, so an unbounded effort is
 * what turns a small answer into a truncated reply. Ad copy is a writing task
 * against evidence that is already assembled and rules that are already stated —
 * the deliberation was never where the quality came from.
 */
export const DRAFT_EFFORT = "low" as const;

export interface DraftPayload {
  headlines: string[];
  descriptions: string[];
}

/**
 * Reads the drafter's reply, VALIDATING rather than coercing.
 *
 * Throws on anything unexpected, which the transport turns into
 * `malformed_response`. A half-read reply that silently produced four headlines
 * would be a degraded result presented as a normal one.
 */
/**
 * Reads ONE array of lines out of a batch reply.
 *
 * Throws on anything unexpected, which the transport turns into
 * `malformed_response`. A half-read reply that silently produced four headlines
 * would be a degraded result presented as a normal one — and, critically, a
 * TRUNCATED reply never reaches here at all: the client refuses it upstream on
 * `stop_reason`, so this can never parse the readable half of a cut-off answer.
 */
export function parseDraftLines(text: string, key: "headlines" | "descriptions"): string[] {
  const payload = parseJsonReply(text);
  if (payload === null || typeof payload !== "object") throw new Error("draft is not an object");
  const rows = (payload as Record<string, unknown>)[key];
  if (!Array.isArray(rows)) throw new Error(`${key} is not an array`);
  const lines = rows
    .filter((row): row is string => typeof row === "string")
    .map((row) => collapseWhitespace(row))
    .filter((row) => row.length > 0);
  if (lines.length === 0) throw new Error(`${key} is empty`);
  return lines;
}

/** Replacement lines for the indices a repair pass was pointed at. */
export function parseRepair(text: string, expected: number): string[] {
  const payload = parseJsonReply(text);
  const rows = (payload as { lines?: unknown } | null)?.lines;
  if (!Array.isArray(rows)) throw new Error("no lines");
  return rows.slice(0, expected).map((row) => (typeof row === "string" ? collapseWhitespace(row) : ""));
}

/**
 * Every deterministic defect in one attempt's text.
 *
 * TWO CHECKS, BOTH AUTHORITATIVE: the shared grounding rules, and the pricing
 * rule for a campaign that may not state a price. Combined here so the retry
 * feedback, the repair pass and the stored verdict cannot disagree about what
 * counts as a defect — the three call sites all read this one function.
 */
export function findGroundingDefects(
  payload: { headlines: readonly string[]; descriptions: readonly string[] },
  context: CopyContext,
): GroundingIssue[] {
  const fields: Record<string, string> = {};
  payload.headlines.forEach((text, i) => {
    fields[`headline ${i + 1}`] = text;
  });
  payload.descriptions.forEach((text, i) => {
    fields[`description ${i + 1}`] = text;
  });

  const issues = checkGrounding({ fields, facts: context.facts }).issues;

  // Promises the word lists were blind to: a guarantee phrased as an absence
  // ("without the downtime"), and a commitment about how the customer is served
  // ("talk directly to senior devs"). Both evidence-checked, not banned.
  for (const violation of unsupportedPromises(fields, context.facts)) {
    issues.push({
      kind: "unsupported_specific",
      phrase: violation.phrase,
      field: violation.field,
      message: violation.message,
    });
  }

  for (const violation of pricingViolations(fields, context.facts.pricingAllowed)) {
    issues.push({
      kind: "unsupported_specific",
      phrase: violation.phrase,
      field: violation.field,
      message: violation.message,
    });
  }

  // A term the campaign pays to exclude, written into the ad it is paying for.
  for (const [field, text] of Object.entries(fields)) {
    for (const term of context.excludedTerms) {
      if (!new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text)) continue;
      issues.push({
        kind: "unsupported_specific",
        phrase: term,
        field,
        message: `This uses "${term}", which this campaign excludes as a negative keyword and this business's own text never uses.`,
      });
    }
  }

  return issues;
}

/** Which line an issue names, or null when it is about the set. */
function lineRef(field: string): { field: "headline" | "description"; index: number } | null {
  const match = /^(headline|description) (\d+)$/.exec(field);
  if (!match) return null;
  return { field: match[1] as "headline" | "description", index: Number(match[2]) - 1 };
}

function buildCorrectionFeedback(
  lineIssues: readonly LineIssue[],
  grounding: readonly GroundingIssue[],
  shortfall: readonly string[],
): string {
  const parts: string[] = [];
  if (lineIssues.length > 0) {
    parts.push(
      `CHARACTER BUDGET AND SHAPE (must fix — these lines did not fit or were dropped):\n${describeLineIssues(
        lineIssues,
      )
        .map((l) => `- ${l}`)
        .join("\n")}`,
    );
  }
  if (grounding.length > 0) {
    parts.push(
      `UNSUPPORTED CLAIMS (must fix — the evidence does not say these):\n${grounding
        .map((i) => `- ${i.field}: "${i.phrase}" — ${i.message}`)
        .join("\n")}`,
    );
  }
  if (shortfall.length > 0) {
    parts.push(`COUNT (must fix):\n${shortfall.map((l) => `- ${l}`).join("\n")}`);
  }
  if (parts.length === 0) return "";
  return `\n\nYOUR PREVIOUS DRAFT HAD THE FOLLOWING DEFECTS. Fix every one of them and return a complete new set:\n\n${parts.join("\n\n")}`;
}

interface RepairTarget {
  field: "headline" | "description";
  index: number;
  original: string;
  max: number;
  problems: string[];
  phrases: string[];
}

/**
 * The lines one last pass is asked to rewrite.
 *
 * A line flagged by BOTH the grounding check and the reviewer gets ONE entry
 * carrying both problems — asking twice for the same index would put two
 * replacements into one slot.
 */
export function buildRepairTargets(
  payload: { headlines: readonly string[]; descriptions: readonly string[] },
  grounding: readonly GroundingIssue[],
  policy: readonly PolicyIssue[],
): RepairTarget[] {
  const byLine = new Map<string, RepairTarget>();
  const at = (field: "headline" | "description", index: number) => {
    const list = field === "headline" ? payload.headlines : payload.descriptions;
    const original = list[index];
    if (typeof original !== "string" || !original) return null;
    const key = `${field}:${index}`;
    let target = byLine.get(key);
    if (!target) {
      target = {
        field,
        index,
        original,
        max: field === "headline" ? MAX_HEADLINE_CHARS : MAX_DESCRIPTION_CHARS,
        problems: [],
        phrases: [],
      };
      byLine.set(key, target);
    }
    return target;
  };

  for (const issue of grounding) {
    const ref = lineRef(issue.field);
    if (!ref) continue;
    const target = at(ref.field, ref.index);
    if (!target) continue;
    target.phrases.push(issue.phrase);
    target.problems.push(`makes the unsupported claim "${issue.phrase}" (${issue.message})`);
  }
  for (const issue of policy) {
    if (issue.index < 0 || !issue.text) continue;
    const target = at(issue.field, issue.index);
    if (!target) continue;
    target.problems.push(`breaks Google Ads policy: ${issue.reason}`);
  }

  return [...byLine.values()];
}

export function buildRepairPrompt(context: CopyContext, targets: readonly RepairTarget[]): string {
  return `You are fixing specific lines of Google Ads copy that make claims the evidence does not support.

${context.blocks.business}

${context.blocks.facts}

${context.blocks.landingPage ? `${context.blocks.landingPage}\n\n` : ""}Rewrite ONLY these lines. Each replacement must fix every problem listed for it and say something else that IS supported by the evidence above:
${targets
  .map(
    (t, n) =>
      `${n + 1}. ${t.field} — currently "${t.original}" — PROBLEM: ${t.problems.join("; ")}. Max ${t.max} characters. Write a complete, persuasive ${t.field} that fixes this${
        t.phrases.length > 0
          ? ` and never implies ${t.phrases.map((p) => `"${p}"`).join(" or ")}, or any synonym`
          : ""
      }.`,
  )
  .join("\n")}

Rules: stay inside the character limit, write a complete thought (never end mid-phrase or on a preposition), do not reuse the wording that caused the problem, and make no claim of rank, uniqueness, totality or guarantee that the evidence does not state outright.

The replacement has to clear the same policy review the original failed, so it must ALSO avoid: promising an outcome you cannot control ("rank higher", "double your sales", "results in 30 days"); health, medical, financial or before/after claims; addressing the reader's own situation, even as a question ("Struggling with...?", "Tired of...?"); urgency or scarcity the evidence does not state; another company's brand name; ALL-CAPS words or repeated punctuation. Restating one client's result as a general promise is the same mistake in another form — quote it only with that client named, or not at all.

Return ONLY valid JSON: { "lines": ["replacement 1", "replacement 2", ...] } with exactly ${targets.length} entries, in the same order.`;
}

export interface GenerationPorts extends PolicyReviewPorts {
  callAi: typeof callAnthropicJson;
}

export function defaultGenerationPorts(): GenerationPorts {
  return { callAi: callAnthropicJson };
}

export type GenerationRefusal =
  | { code: "provider"; message: string; failure: AiFailure["code"]; retryable: boolean }
  | { code: "incomplete"; message: string; details: string[] }
  | { code: "inconsistent"; message: string; details: string[] };

export interface GenerationResult {
  ok: boolean;
  headlines: string[];
  descriptions: string[];
  policy: PersistedPolicy;
  history: PolicyHistoryEntry[];
  attempts: number;
  /** Non-blocking notes the merchant should see. */
  warnings: string[];
  /** Where the run spent its time. Labels and numbers only — never content. */
  timings: RunTimings;
  refusal?: GenerationRefusal;
}

function providerRefusal(failure: AiFailure): GenerationRefusal {
  return {
    code: "provider",
    message: failure.message,
    failure: failure.code,
    retryable: failure.retryable,
  };
}

/**
 * Writes one campaign's ad copy.
 *
 * Returns the outcome; it WRITES NOTHING. Persisting is the route's job, so a
 * refusal cannot leave half a document behind and the same function is usable
 * from a preview that saves nothing at all.
 */
/**
 * Which field a run rewrites.
 *
 * `undefined` means BOTH — the first generation, where there is nothing to keep.
 * Naming a field is what makes "Regenerate headlines" cost a headline's work
 * instead of the whole ad's: the other field is carried through from what is
 * already saved, unchanged and unreviewed by the drafter.
 */
export type GenerateField = "headlines" | "descriptions";

export interface DraftedCandidates {
  headlines: string[];
  descriptions: string[];
  /** Batches that did not come back, so the caller can report and decide. */
  failures: AiFailure[];
}

/**
 * One attempt's candidates, drafted in parallel batches.
 *
 * ── THE BATCHES RUN CONCURRENTLY, AND THAT IS WHY THE ANGLES ARE DISJOINT ──
 *
 * Four small calls in sequence would cost four times the wall-clock of the one
 * big call this replaces, on a path a merchant is already waiting on. Run
 * together they cost roughly the same as one — but they cannot see each other's
 * output, so diversity cannot come from "don't repeat what you already wrote".
 * It comes from the ANGLE SLICE each batch is handed instead, which is
 * deterministic (`splitAngles`) and therefore reproducible across runs.
 *
 * ── A FAILED BATCH DEGRADES THE ATTEMPT, IT DOES NOT FAIL IT ──
 *
 * Twenty usable headlines out of three batches still fills a fifteen-headline
 * set. Failing the whole attempt because one call was rate-limited would throw
 * away copy the merchant has already paid for. What a shortfall DOES do is feed
 * the existing count feedback into the next attempt, exactly as before.
 *
 * Duplicates across batches are not deduped here on purpose: `prepareDraft`
 * already dedupes on the FINAL clamped text, which is the only comparison that
 * matters, and doing it twice would hide a collision from the issue list.
 */
export async function draftCandidates(
  workspaceId: string,
  context: CopyContext,
  feedback: string,
  ports: GenerationPorts,
  /** Rewrite only this field. Omitted means both. */
  field?: GenerateField,
  clock?: RunClock,
): Promise<DraftedCandidates> {
  const wantHeadlines = field !== "descriptions";
  const wantDescriptions = field !== "headlines";
  const angles = headlineBatchAngles(context, HEADLINE_BATCH_COUNT);

  const shared = {
    workspaceId,
    units: 1,
    subject: "ad copy" as const,
    timeoutMs: DRAFT_TIMEOUT_MS,
    effort: DRAFT_EFFORT,
    // RECORD, NOT RESERVE — the same gate keyword analysis already settled
    // (`lib/keywords/analysis.ts`), for a sharper version of the same reason.
    //
    // A copy run is several calls per attempt. Under `"reserve"` the ceiling can
    // trip partway through, which spends the merchant's allowance on the batches
    // that did land and delivers NOTHING. Refusing part of a generation is
    // strictly worse than refusing all of it, and the decision to start belongs
    // at the button, not three model calls in.
    //
    // The spend is still metered per call and still written to the usage ledger,
    // so what is RECORDED is unchanged. Only the mid-run gate goes.
    costMode: "record" as const,
  };

  const calls = [
    // ONLY THE FIELD BEING REWRITTEN. A headline regeneration used to spend a
    // description call as well and then throw the result away, which is a
    // quarter of the drafting cost and a model call the merchant paid for.
    ...(wantHeadlines ? angles : []).map((slice, index) =>
      ports.callAi(
        { ...shared, maxOutputTokens: HEADLINE_BATCH_MAX_OUTPUT_TOKENS },
        renderDrafterPrompt(
          context,
          {
            kind: "headlines",
            count: HEADLINE_BATCH_SIZE,
            angles: slice,
            batch: index + 1,
            batches: HEADLINE_BATCH_COUNT,
          },
          feedback,
        ),
        (text) => ({ headlines: parseDraftLines(text, "headlines"), descriptions: [] as string[] }),
      ),
    ),
    ...(wantDescriptions
      ? [
          ports.callAi(
            { ...shared, maxOutputTokens: DESCRIPTION_MAX_OUTPUT_TOKENS },
            renderDrafterPrompt(context, { kind: "descriptions", count: DESCRIPTION_DRAFT_COUNT }, feedback),
            (text) => ({ headlines: [] as string[], descriptions: parseDraftLines(text, "descriptions") }),
          ),
        ]
      : []),
  ];

  const began = Date.now();
  const results = await Promise.all(calls);
  clock?.add({
    stage: field ? `draft:${field}` : "draft:all",
    ms: Date.now() - began,
    ok: results.some((result) => result.ok),
    ...(results.every((r) => !r.ok) ? { code: "all_batches_failed" } : {}),
  });

  const headlines: string[] = [];
  const descriptions: string[] = [];
  const failures: AiFailure[] = [];

  for (const result of results) {
    if (!result.ok) {
      failures.push(result);
      continue;
    }
    headlines.push(...result.value.headlines);
    descriptions.push(...result.value.descriptions);
  }

  return { headlines, descriptions, failures };
}

export async function generateAdCopy(
  input: {
    workspaceId: string;
    context: CopyContext;
    /** Rewrite only this field, carrying the other through unchanged. */
    field?: GenerateField;
    /** The copy already saved. Required when `field` is set. */
    existing?: { headlines: readonly string[]; descriptions: readonly string[] };
    /**
     * Lines ANOTHER AD GROUP in this campaign already uses.
     *
     * Enforced deterministically rather than left to the prompt: the sibling
     * block asks the writer not to repeat them, and this drops any it repeats
     * anyway. A prompt rule is something a model can ignore — the same reason
     * `stripKeywordVerbatim` exists beside the instruction not to write a bare
     * keyword. Empty for a campaign-level generation, which is what keeps that
     * path byte-identical.
     */
    unavailable?: { headlines?: readonly string[]; descriptions?: readonly string[] };
  },
  ports: GenerationPorts = defaultGenerationPorts(),
): Promise<GenerationResult> {
  const { workspaceId, context, field } = input;
  const unavailable = {
    headlines: unavailableLines(input.unavailable?.headlines ?? []),
    descriptions: unavailableLines(input.unavailable?.descriptions ?? []),
  };
  const clock = new RunClock();
  const history: PolicyHistoryEntry[] = [];
  const warnings: string[] = [];
  let best: AttemptOutcome | null = null;
  let feedback = "";
  let lastFailure: AiFailure | null = null;
  let repeatedFailureCode: string | null = null;

  // The field that is NOT being rewritten, carried from what is saved. It has
  // already passed this app's rules, so it is not re-prepared and not re-judged
  // as a draft — it is simply what the ad still says.
  const keptHeadlines = field === "descriptions" ? [...(input.existing?.headlines ?? [])] : null;
  const keptDescriptions = field === "headlines" ? [...(input.existing?.descriptions ?? [])] : null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const drafted = await draftCandidates(workspaceId, context, feedback, ports, field, clock);

    if (drafted.failures.length > 0) {
      const failure = drafted.failures[drafted.failures.length - 1];
      // THE SAME DETERMINISTIC FAILURE TWICE IS NOT WORTH A THIRD ATTEMPT.
      // A missing API key, a refused parameter or a cost ceiling answers the
      // same way every time, and retrying it only makes the merchant wait
      // longer to read the message they could have had on attempt one.
      if (repeatedFailureCode === failure.code && drafted.headlines.length === 0 && drafted.descriptions.length === 0) {
        lastFailure = failure;
        break;
      }
      repeatedFailureCode = failure.code;
      lastFailure = failure;
    }

    const nothingCameBack =
      (field !== "descriptions" && drafted.headlines.length === 0) ||
      (field !== "headlines" && drafted.descriptions.length === 0);

    if (nothingCameBack) {
      if (drafted.failures.some((failure) => !failure.retryable)) break;
      continue;
    }

    // Deterministic guard against the "headline = keyword" failure mode,
    // regardless of how well the drafter followed the prompt.
    const cleanedHeadlines = stripKeywordVerbatim(drafted.headlines, context.keywordPhrases);

    // PREPARE FIRST. The reviewer must see exactly the text that would be
    // saved — grading pre-clamp output produces a verdict about stumps the
    // writer never wrote and cannot act on.
    const draftedOnly = prepareDraft(
      { headlines: cleanedHeadlines, descriptions: drafted.descriptions },
      { overBudget: "whole", unavailable },
    );

    const headlines = keptHeadlines ?? draftedOnly.headlines;
    const descriptions = keptDescriptions ?? draftedOnly.descriptions;

    const shortfall: string[] = [];
    if (field !== "descriptions" && headlines.length < RSA_TARGET_HEADLINES) {
      shortfall.push(
        // Asks for a BATCH's worth, not the whole set: this feedback is appended to
        // each batch prompt, and telling one batch to "return 30 headlines" is
        // both wrong and the exact instruction that overran the output ceiling.
        `Only ${headlines.length} of ${RSA_TARGET_HEADLINES} headlines survived across all batches — return a full ${HEADLINE_BATCH_SIZE} distinct headlines for your own batch, each fitting ${MAX_HEADLINE_CHARS} characters as a complete thought.`,
      );
    }
    if (field !== "headlines" && descriptions.length < RSA_TARGET_DESCRIPTIONS) {
      shortfall.push(
        `Only ${descriptions.length} of ${RSA_TARGET_DESCRIPTIONS} descriptions were usable — return ${DESCRIPTION_DRAFT_COUNT} distinct descriptions that each fit ${MAX_DESCRIPTION_CHARS} characters as complete sentences.`,
      );
    }

    const groundingIssues = findGroundingDefects({ headlines, descriptions }, context);

    // ── THE ORDERING THAT MAKES THIS FAST ──────────────────────────────────
    //
    // Everything above is FREE: clamping, counting, the claim checks. The
    // review is the one slow call in the pipeline, and it used to run BEFORE
    // this decision — so a draft already known to be short or ungrounded was
    // still sent for a full twelve-check policy review whose verdict was then
    // thrown away with it. On a three-attempt run that is three expensive
    // reviews where one was needed.
    //
    // Now a draft with deterministic defects goes straight back to the writer
    // with the defects as feedback, and the review happens only on a set that
    // could actually be saved — or on the last attempt, so a run that never
    // gets there still has a real verdict to store rather than no verdict.
    const deterministicallyClean =
      draftedOnly.issues.length === 0 && groundingIssues.length === 0 && shortfall.length === 0;
    const lastChance = attempt === MAX_ATTEMPTS;

    if (!deterministicallyClean && !lastChance) {
      feedback = buildCorrectionFeedback(draftedOnly.issues, groundingIssues, shortfall);
      // Kept as the best-so-far WITHOUT a review, so a later attempt that also
      // fails cannot lose a better earlier draft. `unreviewedVerdict` records
      // plainly that nothing judged it.
      best = pickBetterOutcome(best, {
        attempt,
        headlines,
        descriptions,
        lineIssues: draftedOnly.issues,
        groundingIssues,
        shortfall,
        review: unreviewedVerdict("This draft was replaced before it was reviewed."),
      });
      continue;
    }

    const reviewed = await clock.time(
      "review",
      () =>
        reviewAdCopyPolicy(
          { workspaceId, headlines, descriptions, context },
          ports,
        ),
      (result) => result.ok,
      (result) => (result.ok ? undefined : result.code),
    );
    if (!reviewed.ok) lastFailure = reviewed;
    // FAILS CLOSED: an unreviewed set is held, never quietly passed.
    const review = reviewed.ok
      ? reviewed.value
      : unreviewedVerdict(`The policy review could not run: ${reviewed.message}`);

    history.push(toHistoryEntry(history.length + 1, review));

    const outcome: AttemptOutcome = {
      attempt,
      headlines,
      descriptions,
      lineIssues: draftedOnly.issues,
      groundingIssues,
      shortfall,
      review,
    };
    best = pickBetterOutcome(best, outcome);

    if (deterministicallyClean && !hasUnresolvedFindings(review)) break;

    feedback = `${buildCorrectionFeedback(draftedOnly.issues, groundingIssues, shortfall)}${buildRegenerationFeedback(review)}`;
  }

  if (!best) {
    const failure = lastFailure ?? {
      ok: false as const,
      code: "malformed_response" as const,
      message: "The AI service returned a reply this app could not read, so no copy was written.",
      retryable: true,
    };
    return {
      ok: false,
      headlines: [],
      descriptions: [],
      policy: emptyPolicy(),
      history,
      attempts: history.length,
      warnings,
      timings: clock.result(),
      refusal: providerRefusal(failure),
    };
  }

  // REFUSE RATHER THAN SAVE A SHORT SET. See the header.
  //
  // Scope-aware: a headline regeneration is judged on its headlines. The
  // descriptions it carried through were already saved and already passed this
  // app's rules, so holding them to the GENERATOR's exact-4 target would refuse
  // a perfectly good headline rewrite because the merchant had once saved three
  // descriptions by hand.
  const savable = field
    ? field === "headlines"
      ? best.headlines.length === RSA_TARGET_HEADLINES && best.descriptions.length >= MIN_DESCRIPTIONS
      : best.descriptions.length === RSA_TARGET_DESCRIPTIONS && best.headlines.length >= MIN_HEADLINES
    : isSavable(best);

  if (!savable) {
    return {
      ok: false,
      headlines: best.headlines,
      descriptions: best.descriptions,
      policy: emptyPolicy(),
      history,
      attempts: history.length,
      warnings,
      timings: clock.result(),
      refusal: {
        code: "incomplete",
        message: field
          ? `The writer could not produce ${field === "headlines" ? `${RSA_TARGET_HEADLINES} headlines` : `${RSA_TARGET_DESCRIPTIONS} descriptions`} that all fit Google's limits in ${MAX_ATTEMPTS} attempts. Nothing was saved and your existing copy is unchanged.`
          : `The writer could not produce ${RSA_TARGET_HEADLINES} headlines and ${RSA_TARGET_DESCRIPTIONS} descriptions that all fit Google's limits in ${MAX_ATTEMPTS} attempts. Nothing was saved, and nothing was invented to fill the gap.`,
        details: [
          ...best.shortfall,
          ...describeLineIssues(best.lineIssues.filter((issue) => issue.reason === "too_short")),
        ],
      },
    };
  }

  // A claim that outlived the whole retry budget gets ONE targeted repair pass
  // rather than being saved flagged. `best` is rebuilt from the repaired text so
  // the verdict, the issues and the saved copy still describe one state.
  let repaired = 0;
  const surviving = blockingIssues(best.review);
  if (best.groundingIssues.length > 0 || surviving.length > 0) {
    const result = await clock.time(
      "repair",
      () => repairFlaggedLines(workspaceId, context, best!, ports, unavailable),
      (value) => value.repaired > 0,
    );
    if (result.repaired > 0) {
      const remaining = findGroundingDefects(result.outcome, context);
      const rereviewed = await clock.time(
        "review:after-repair",
        () =>
          reviewAdCopyPolicy(
            {
              workspaceId,
              headlines: result.outcome.headlines,
              descriptions: result.outcome.descriptions,
              context,
            },
            ports,
          ),
        (value) => value.ok,
        (value) => (value.ok ? undefined : value.code),
      );
      const review = rereviewed.ok
        ? rereviewed.value
        : unreviewedVerdict(`The policy review could not run: ${rereviewed.message}`);
      history.push(toHistoryEntry(history.length + 1, review));

      const candidate: AttemptOutcome = {
        ...result.outcome,
        attempt: history.length,
        groundingIssues: remaining,
        review,
      };
      // ADOPTED ONLY IF IT IS NOT WORSE. A repair is one more non-monotonic
      // model call: it can fix the line it was pointed at and introduce
      // something else on the way past.
      const adopted = pickBetterOutcome(best, candidate);
      if (adopted === candidate) {
        best = candidate;
        repaired = result.repaired;
      }
    }
  }

  const policy = buildPersistedPolicy(best);

  // The invariant, ENFORCED rather than trusted: every stored issue must quote
  // the copy stored beside it, or the document would contradict itself.
  const mismatches = verdictMismatches(best, policy.policyIssues);
  if (mismatches.length > 0) {
    return {
      ok: false,
      headlines: best.headlines,
      descriptions: best.descriptions,
      policy: emptyPolicy(),
      history,
      attempts: history.length,
      warnings,
      timings: clock.result(),
      refusal: {
        code: "inconsistent",
        message:
          "The policy verdict did not describe the copy it was about, so nothing was saved. Try generating again.",
        details: mismatches.map(
          (m) =>
            `${m.field} ${m.index + 1}: the verdict quotes ${JSON.stringify(m.verdictText)} but the copy holds ${JSON.stringify(m.savedText)}.`,
        ),
      },
    };
  }

  if (repaired > 0) {
    warnings.push(
      `${repaired} line(s) still made a claim your site does not support after every attempt, and were rewritten.`,
    );
  }
  if (best.groundingIssues.length > 0) {
    warnings.push(
      `${best.groundingIssues.length} unsupported claim(s) survived ${MAX_ATTEMPTS} attempts and are flagged on this copy: ${best.groundingIssues
        .map((i) => `"${i.phrase}"`)
        .join(", ")}. Review before launching.`,
    );
  }
  if (context.facts.policy.length === 0) {
    warnings.push(
      "No published policies were found on your site, so no returns, shipping, guarantee or payment claim could be made. Re-crawl your site to pick them up.",
    );
  }
  if (context.facts.trustSignals.length > 0) {
    const all = [...best.headlines, ...best.descriptions].join(" ").toLowerCase();
    const used = context.facts.trustSignals.some((signal) =>
      signal
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length > 3)
        .some((word) => all.includes(word)),
    );
    if (!used) {
      warnings.push(
        `None of the ${context.facts.trustSignals.length} verified trust signal(s) from your own site were used. They are real, and usually the strongest material available.`,
      );
    }
  }

  return {
    ok: true,
    headlines: best.headlines,
    descriptions: best.descriptions,
    policy,
    history,
    attempts: history.length,
    warnings,
    timings: clock.result(),
  };
}

function emptyPolicy(): PersistedPolicy {
  return {
    policyStatus: "manual_review",
    policyIssues: [],
    policySummary: "",
    policyQualityRating: "weak",
    policyQualityReasoning: "",
    policyPerformanceChecks: [],
  };
}

/**
 * The last-resort rewrite of specific flagged lines.
 *
 * A replacement is ACCEPTED ONLY IF IT IS ACTUALLY BETTER: it must fit as a
 * complete phrase, be free of the defect it was sent to fix, and not duplicate
 * a line already in the set. Anything else leaves the original untouched — this
 * pass can improve the set or leave it alone, never corrupt it.
 */
async function repairFlaggedLines(
  workspaceId: string,
  context: CopyContext,
  outcome: AttemptOutcome,
  ports: GenerationPorts,
  unavailable: { headlines: ReadonlySet<string>; descriptions: ReadonlySet<string> },
): Promise<{ outcome: AttemptOutcome; repaired: number }> {
  const targets = buildRepairTargets(outcome, outcome.groundingIssues, blockingIssues(outcome.review));
  if (targets.length === 0) return { outcome, repaired: 0 };

  const result = await ports.callAi(
    {
      workspaceId,
      units: 1,
      subject: "ad copy",
      maxOutputTokens: REPAIR_MAX_OUTPUT_TOKENS,
      // The tail of a run that has already been paid for — see the drafter.
      costMode: "record",
    },
    buildRepairPrompt(context, targets),
    (text) => parseRepair(text, targets.length),
  );
  if (!result.ok) return { outcome, repaired: 0 };

  const headlines = [...outcome.headlines];
  const descriptions = [...outcome.descriptions];
  let repaired = 0;

  targets.forEach((target, n) => {
    const candidate = result.value[n];
    if (!candidate) return;

    const clamped = clampPhrase(candidate, target.max);
    if (!clamped.text || clamped.incomplete) return;

    const list = target.field === "headline" ? headlines : descriptions;
    const single =
      target.field === "headline"
        ? { headlines: [clamped.text], descriptions: [] }
        : { headlines: [], descriptions: [clamped.text] };
    // Must not have swapped one defect for another.
    if (findGroundingDefects(single, context).length > 0) return;
    if (list.some((line, i) => i !== target.index && lineKey(line) === lineKey(clamped.text))) return;
    // …including a line a SIBLING ad group already uses. A repair is one more
    // model call and it has no idea what the other groups say.
    const taken =
      target.field === "headline" ? unavailable.headlines : unavailable.descriptions;
    if (taken.has(lineKey(clamped.text))) return;

    list[target.index] = clamped.text;
    repaired += 1;
  });

  return { outcome: { ...outcome, headlines, descriptions }, repaired };
}

export type { AiResult };
