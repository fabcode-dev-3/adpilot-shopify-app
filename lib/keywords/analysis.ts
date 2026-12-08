import type {
  KeywordFunnelStage,
  KeywordMatchType,
  KeywordPriority,
  KeywordVerdict,
  NegativeLevel,
} from "../domain/vocabulary";
import { callAnthropicJson, parseJsonReply, type AiResult } from "../ai/anthropic";
import {
  buildClassifierPrompt,
  buildNegativesPrompt,
  type CatalogueContext,
  type ClassifierSettings,
} from "./classifier-prompt";
import { matchCompetitorBrand } from "./brand-filter";
import { rowsToCsvText, type PlannerRow } from "./planner-parser";
import { MAX_NEGATIVE_SUGGESTIONS } from "./negatives";

// ─────────────────────────────────────────────────────────────────────────────
// KEYWORD ANALYSIS — the classifier's verdicts, VALIDATED rather than trusted.
//
// The prompt is in `classifier-prompt.ts`, the transport is `lib/ai/anthropic.ts`,
// and this module is the part between them: it batches the work, parses the
// reply, and REFUSES anything it cannot read. Splitting it three ways is not
// ceremony — it is what makes each part testable, since the prompt builder is
// pure, the parser is pure, and only the driver needs a workspace.
//
// ── EVERY FIELD FROM THE MODEL IS VALIDATED AGAINST A CLOSED SET ──
//
// §3.6.3's rule ("enums are validated rather than coerced") applies with unusual
// force here, because the source is a language model rather than an API with a
// schema. A verdict of `"Include"`, `"INCLUDE "` or `"probably include"` must not
// become a stored `include`, and a `priority_score` of `"eighty"` must not become
// `NaN` and then sort to the bottom of the launch set. So:
//
//   • an unreadable VERDICT drops the row from the batch and is counted
//   • an unreadable score, label, match type, funnel stage or group is left
//     ABSENT on the row rather than defaulted
//
// The second rule is the one that matters. A defaulted `priority_label: "low"`
// looks like a judgement and would silently keep a good keyword out of the launch
// set; an absent one is visibly unclassified and the merchant can see that.
//
// ── THE BRAND FILTER RUNS AGAIN, AFTER THE MODEL ──
//
// It already ran in `preFilterRows`. It runs again on the model's verdicts because
// the reference measured the exact failure: on a live import, "wayfair wall art",
// "amazon wall art" and four more came back INCLUDE, because the model was judging
// them against the category "wall art" and they are, literally, wall-art searches.
// A deterministic rule that only runs before the model is a rule the model can
// undo.
//
// ── WHAT NEVER LEAVES THIS PROCESS ──
//
// No prompt and no reply is logged, here or in the transport. A keyword list is a
// merchant's competitive position and the catalogue block is their product data.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Keywords per classification call.
 *
 * Sized against the OUTPUT ceiling, not the input: forty rows produce roughly
 * 7.5k output tokens of JSON, and a model reasoning at any real effort spends
 * more than that again on thinking. The reference measured a 40-row batch at a
 * 16,000 ceiling coming back `stop_reason: "max_tokens"` with the JSON cut off
 * mid-object — and its salvage path silently dropped the truncated keywords, so
 * they simply came back unclassified with no error anywhere.
 *
 * Exported because the progress UI sizes its bar from it, which is why it lives
 * in a module a client component can import — nothing here touches Mongoose.
 */
// Re-exported so existing importers are unchanged. It LIVES in its own file
// because the client-side progress line needs it and cannot pull this module's
// server imports into the browser bundle — see `analyze-batch.ts`.
export { ANALYZE_BATCH_SIZE } from "./analyze-batch";
import { ANALYZE_BATCH_SIZE } from "./analyze-batch";

/** Output ceiling per classification call. See `ANALYZE_BATCH_SIZE`. */
export const ANALYZE_MAX_OUTPUT_TOKENS = 32_000;

/**
 * How long a classification batch may take before the client gives up.
 *
 * The shared client defaults to 60 seconds, which is sized for a single ad's
 * copy. THE REFERENCE MEASURED THIS EXACT CALL — forty keywords against the
 * 32,000-token ceiling — at **51s on `low` effort, 87s on `medium` and 125s on
 * the model's default**. So the default abort was landing in the middle of a
 * call that was working perfectly well, and the merchant was told "the AI
 * service took too long to answer", which blames Anthropic for our own
 * stopwatch. The batch came back unclassified with the tokens already paid for.
 *
 * Three minutes leaves the measured worst case real headroom and still sits
 * well inside the route's own 300-second budget, so the client aborts before
 * the platform does and the failure is one this app can explain.
 */
export const CLASSIFIER_TIMEOUT_MS = 180_000;

/**
 * Deliberation effort for the classifier, and why it is `low`.
 *
 * THE REFERENCE'S PRODUCTION SETTING, and it is a latency control rather than a
 * quality compromise — it ran the same 40-row batch through the same prompt at
 * both levels and diffed the verdicts:
 *
 *   low     out= 7,476 tok   51s   BOFU 23 / MOFU 17   Critical 39 / High 1   5 ad groups
 *   medium  out=11,910 tok   87s   BOFU 23 / MOFU 17   Critical 36 / High 4   6 ad groups
 *
 * Identical funnel split, same negatives, same budget verdict, 40/40 classified
 * either way — for 40% less wall clock and 40% fewer output tokens.
 *
 * The model's default (`high`) is what produced the 125-second call, and on
 * `claude-sonnet-5` thinking tokens share the `max_tokens` ceiling: the
 * reference measured the default pinning output at exactly 16,000 with only
 * ~3k of it the answer, so the JSON arrived cut off mid-object and the batch
 * was reported as an unreadable reply.
 */
export const CLASSIFIER_EFFORT = "low" as const;

/**
 * One keyword's classification, AFTER validation.
 *
 * Every field except `keyword` and `verdict` is nullable, and null means the
 * model did not give a readable answer for it — never a default. See the header.
 */
export interface ClassifiedKeyword {
  keyword: string;
  verdict: KeywordVerdict;
  excludeReason: string | null;
  priorityScore: number | null;
  priorityLabel: KeywordPriority | null;
  matchType: KeywordMatchType | null;
  funnelStage: KeywordFunnelStage | null;
  adGroupName: string | null;
}

export interface ClassificationBatch {
  keywords: ClassifiedKeyword[];
  /**
   * Rows in the reply that could not be read at all, and rows in the request the
   * reply never mentioned. Both are REPORTED — a keyword the model silently
   * dropped is a keyword that stays unclassified forever if nobody counts it.
   */
  unreadable: number;
  missing: string[];
  /** Keywords the brand filter overrode after the model included them. */
  brandOverrides: number;
}

const VERDICTS: ReadonlySet<string> = new Set<KeywordVerdict>([
  "include",
  "review",
  "exclude",
]);
const PRIORITIES: ReadonlySet<string> = new Set<KeywordPriority>([
  "critical",
  "high",
  "medium",
  "low",
]);
const FUNNEL: ReadonlySet<string> = new Set<KeywordFunnelStage>(["bofu", "mofu", "tofu"]);
const MATCH_TYPES: ReadonlySet<string> = new Set<KeywordMatchType>([
  "exact",
  "phrase",
  "broad",
]);

/** Lowercased and trimmed, or null. The one normalisation applied to model text. */
function token(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed || null;
}

function sentence(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.toLowerCase() !== "null" ? trimmed : null;
}

/**
 * A score in 0..100, or null.
 *
 * CLAMPED RATHER THAN REFUSED, because a score is a ranking input and a model
 * returning 105 has still expressed "very high" unambiguously — dropping the row
 * over it would lose a good keyword to a rounding opinion. Contrast the verdict,
 * which is a decision and is refused outright when unreadable.
 */
function score(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * Parses the classifier's reply. **PURE.**
 *
 * THROWS on a reply that is not an object with a `keywords` array, because that
 * is a transport-level failure the caller must surface as `malformed_response`
 * rather than as an empty classification. It does NOT throw on a bad row — a
 * single unreadable row among forty good ones is counted and skipped.
 *
 * `requested` is the batch that was sent, and it is used for two things the reply
 * cannot be trusted to get right: matching the model's keyword text back to OUR
 * row (case-insensitively, because models re-case), and reporting what the reply
 * never mentioned.
 */
export function parseClassification(
  payload: unknown,
  requested: readonly string[],
): ClassificationBatch {
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as { keywords?: unknown }).keywords)) {
    throw new Error("The classifier's reply did not contain a keywords array.");
  }

  const byLower = new Map(requested.map((keyword) => [keyword.toLowerCase(), keyword]));
  const seen = new Set<string>();
  const keywords: ClassifiedKeyword[] = [];
  let unreadable = 0;
  let brandOverrides = 0;

  for (const raw of (payload as { keywords: unknown[] }).keywords) {
    if (!raw || typeof raw !== "object") {
      unreadable += 1;
      continue;
    }
    const row = raw as Record<string, unknown>;

    const replied = typeof row.keyword === "string" ? row.keyword.trim() : "";
    // Matched back to the text WE sent, so a model that re-cased or re-spaced a
    // keyword cannot create a row that matches no stored keyword and is then
    // silently dropped by the writer.
    const keyword = byLower.get(replied.toLowerCase());
    if (!keyword || seen.has(keyword)) {
      unreadable += 1;
      continue;
    }

    const verdictToken = token(row.verdict);
    if (!verdictToken || !VERDICTS.has(verdictToken)) {
      unreadable += 1;
      continue;
    }
    seen.add(keyword);

    let verdict = verdictToken as KeywordVerdict;
    let excludeReason = sentence(row.exclude_reason);

    // The brand filter, again, after the model. See the header.
    const brand = matchCompetitorBrand(keyword);
    if (brand && verdict !== "exclude") {
      verdict = "exclude";
      excludeReason = brand.reason;
      brandOverrides += 1;
    }

    const priorityToken = token(row.priority_label);
    const matchToken = token(row.match_type);
    const funnelToken = token(row.funnel_stage);
    const group = typeof row.ad_group === "string" ? row.ad_group.trim() : "";

    keywords.push({
      keyword,
      verdict,
      excludeReason,
      priorityScore: score(row.priority_score),
      priorityLabel:
        priorityToken && PRIORITIES.has(priorityToken)
          ? (priorityToken as KeywordPriority)
          : null,
      matchType:
        matchToken && MATCH_TYPES.has(matchToken) ? (matchToken as KeywordMatchType) : null,
      funnelStage:
        funnelToken && FUNNEL.has(funnelToken) ? (funnelToken as KeywordFunnelStage) : null,
      adGroupName: group || null,
    });
  }

  return {
    keywords,
    unreadable,
    missing: requested.filter((keyword) => !seen.has(keyword)),
    brandOverrides,
  };
}

/**
 * The classifier's raw reply text, parsed.
 *
 * `parseJsonReply`, NOT a bare `JSON.parse`. The model habitually wraps its
 * answer in a ```json fence, and that helper exists to tolerate exactly that one
 * deviation. Every other caller of this client already used it — ad copy, the
 * store niche, the seed list — and this path did not, so a fenced reply threw
 * and reached the merchant as "the AI service returned something this app could
 * not read" with the whole batch left unclassified and the spend already made.
 *
 * Nothing else is repaired. A fence is a formatting habit; anything beyond it is
 * still refused, because this project does not fix up a model's output.
 *
 * Named and exported rather than inlined so the fence case can be tested without
 * a network call.
 */
export function parseClassificationReply(
  text: string,
  requested: readonly string[],
): ClassificationBatch {
  return parseClassification(parseJsonReply(text), requested);
}

/** The negatives reply, fence-tolerant for the same reason. */
export function parseNegativesReply(
  text: string,
  adGroups: readonly string[],
): ReturnType<typeof parseNegatives> {
  return parseNegatives(parseJsonReply(text), adGroups);
}

export interface ClassifyRequest {
  workspaceId: string;
  settings: ClassifierSettings;
  catalogue?: CatalogueContext | null;
  existingAdGroups: readonly string[];
  /** One batch. The caller slices at `ANALYZE_BATCH_SIZE`. */
  rows: readonly PlannerRow[];
}

/**
 * Classifies ONE batch, through the metered door.
 *
 * Returns an `AiResult`, so a rate limit, a cost ceiling, an unconfigured key and
 * a malformed reply are all STATED outcomes the caller reports, not exceptions.
 * The driver treats a retryable failure as "this batch is still pending" and
 * leaves the rows unclaimed, which is what makes a partial run resumable.
 */
export async function classifyBatch(
  request: ClassifyRequest,
): Promise<AiResult<ClassificationBatch>> {
  const requested = request.rows.map((row) => row.keyword);
  const prompt = buildClassifierPrompt({
    settings: request.settings,
    catalogue: request.catalogue,
    existingAdGroups: request.existingAdGroups,
    keywordCsv: rowsToCsvText(request.rows),
  });

  return callAnthropicJson(
    {
      workspaceId: request.workspaceId,
      // METERED PER KEYWORD, NOT PER CALL. A 500-keyword import is twelve calls
      // and a 40-keyword one is one call, and charging both a single unit would
      // let the larger job consume forty times the shared allowance for the same
      // recorded cost. D37 makes the same argument for a Google mutate batch.
      units: request.rows.length,
      // THE CEILING THIS MODULE ALREADY DECLARED, now actually passed. It was
      // defined here and referenced nowhere, so every batch ran under the
      // client's ad-sized 2,000-token default and came back cut off mid-string —
      // reported to the merchant as an unreadable reply, with the spend already
      // made and the whole batch left unclassified.
      maxOutputTokens: ANALYZE_MAX_OUTPUT_TOKENS,
      // So a failure here says "nothing about your keywords has changed" rather
      // than naming the merchant's ad, which this call never touches.
      subject: "keywords",
      // ── THE COST CEILING RECORDS THIS CALL, IT DOES NOT REFUSE IT ────────
      //
      // A classification run is a LOOP over batches of forty, and the ceiling
      // was landing mid-loop: a 278-keyword set stopped at batch four, leaving
      // 118 keywords unclassified, no ad group for them, and a set a merchant
      // could neither finish nor launch. Refusing PART of an analysis is worse
      // than refusing all of it — the run has already spent the merchant's
      // allowance on the batches that did land, and what it bought is an
      // unusable half-classified table.
      //
      // The spend is still metered per keyword and still written to the usage
      // ledger, so nothing about what is recorded changes. Only the gate does.
      costMode: "record",
      // ── THE TWO SETTINGS THAT MAKE A 40-KEYWORD BATCH FINISH ─────────────
      //
      // The shared client's 60-second abort is sized for a single ad's copy. A
      // classification batch is forty keywords against a 32,000-token ceiling,
      // and the reference measured that exact call at 51s on `low` effort, 87s
      // on `medium` and 125s on the default. So the client was aborting a call
      // that was working, and reporting it as "the AI service took too long" —
      // which reads as an outage at Anthropic rather than as our own stopwatch.
      timeoutMs: CLASSIFIER_TIMEOUT_MS,
      effort: CLASSIFIER_EFFORT,
    },
    prompt,
    (text) => parseClassificationReply(text, requested),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// NEGATIVES
// ─────────────────────────────────────────────────────────────────────────────

export interface SuggestedNegative {
  keyword: string;
  matchType: KeywordMatchType;
  level: NegativeLevel;
  adGroupName: string | null;
  reason: string;
  /**
   * The excluded keyword or ad group this was reasoned FROM, when the model
   * named one. Shown beside the recommendation so a merchant can check the
   * reasoning against their own data rather than taking the sentence on trust.
   *
   * Null is an honest answer and is common: a campaign-level negative for a
   * wrong product type may trace to the catalogue rather than to any one row.
   */
  relatedKeyword: string | null;
  /**
   * How strongly the model rates its own evidence.
   *
   * ADVISORY, AND IT GATES NOTHING. It orders the list and nothing else — a
   * `low` recommendation is still shown, still selectable and still refused by
   * the same self-blocking check as a `high` one. Treating it as a threshold
   * would make a model's self-assessment into a safety mechanism, which it is
   * not. Defaults to `medium` when unstated rather than dropping the row.
   */
  confidence: NegativeConfidence;
}

export type NegativeConfidence = "high" | "medium" | "low";

const CONFIDENCE_VALUES = new Set(["high", "medium", "low"]);

/**
 * Parses the negatives reply. **PURE.**
 *
 * A suggestion with NO REASON IS DROPPED, and that is deliberate rather than
 * strict. Every negative shown to a merchant carries the sentence saying what it
 * excludes, because the merchant is being asked to approve blocking traffic they
 * cannot see. A reasonless suggestion cannot be approved on any basis but trust.
 *
 * An `ad_group` level with no group named is DEMOTED to campaign level rather
 * than dropped — the term itself is still evidence, and the safe reading of "I
 * could not say which group" is the broader one. It is reported by the demotion
 * count so the caller can say so.
 */
export function parseNegatives(
  payload: unknown,
  knownAdGroups: readonly string[],
): { negatives: SuggestedNegative[]; unreadable: number; demoted: number } {
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as { negatives?: unknown }).negatives)) {
    throw new Error("The negatives reply did not contain a negatives array.");
  }

  const groupByLower = new Map(knownAdGroups.map((name) => [name.toLowerCase(), name]));
  const negatives: SuggestedNegative[] = [];
  let unreadable = 0;
  let demoted = 0;

  for (const raw of (payload as { negatives: unknown[] }).negatives) {
    if (!raw || typeof raw !== "object") {
      unreadable += 1;
      continue;
    }
    const row = raw as Record<string, unknown>;

    const keyword = typeof row.keyword === "string" ? row.keyword.trim() : "";
    const reason = sentence(row.reason);
    const matchToken = token(row.match_type);
    if (!keyword || !reason || !matchToken || !MATCH_TYPES.has(matchToken)) {
      unreadable += 1;
      continue;
    }

    const levelToken = token(row.level);
    const named = typeof row.ad_group === "string" ? row.ad_group.trim() : "";
    const resolvedGroup = named ? (groupByLower.get(named.toLowerCase()) ?? null) : null;

    let level: NegativeLevel = levelToken === "ad_group" ? "ad_group" : "campaign";
    if (level === "ad_group" && !resolvedGroup) {
      level = "campaign";
      demoted += 1;
    }

    const relatedRaw =
      typeof row.related_keyword === "string" ? row.related_keyword.trim() : "";
    const confidenceToken = token(row.confidence);

    negatives.push({
      keyword,
      matchType: matchToken as KeywordMatchType,
      level,
      adGroupName: level === "ad_group" ? resolvedGroup : null,
      reason,
      relatedKeyword: relatedRaw || null,
      // Unstated is `medium`, never a dropped row: the confidence orders the
      // list and decides nothing, so a missing one is not worth losing a
      // recommendation over.
      confidence:
        confidenceToken && CONFIDENCE_VALUES.has(confidenceToken)
          ? (confidenceToken as NegativeConfidence)
          : "medium",
    });
  }

  return { negatives, unreadable, demoted };
}

export interface NegativesRequest {
  workspaceId: string;
  settings: ClassifierSettings;
  catalogue?: CatalogueContext | null;
  activeKeywords: readonly string[];
  excluded: readonly { keyword: string; reason: string }[];
  adGroups: readonly string[];
  /**
   * The rest of THIS campaign, when the caller has it.
   *
   * Optional, and every field renders only when supplied — the analysis run
   * that first used this has only the cohort it just classified, while the Ad
   * Copy step has the whole campaign. Passing it through rather than widening
   * the required shape means the older caller's prompt is unchanged.
   */
  campaignType?: string | null;
  businessSummary?: string | null;
  landingPageUrl?: string | null;
  productNames?: readonly string[];
  adGroupMembership?: readonly { name: string; keywords: readonly string[] }[];
  reservedKeywords?: readonly string[];
  existingNegatives?: readonly { text: string; matchType: string }[];
  adCopyThemes?: readonly string[];
}

/**
 * Suggests negatives for one research cohort.
 *
 * The output of this is NOT stored directly. It goes through
 * `filterSelfBlocking`, which refuses anything that would block the campaign's
 * own keywords or the merchant's own products — because a prompt instruction is a
 * request and that needs to be a guarantee. See `lib/keywords/negatives.ts`.
 */
export async function suggestNegatives(
  request: NegativesRequest,
): Promise<AiResult<{ negatives: SuggestedNegative[]; unreadable: number; demoted: number }>> {
  const prompt = buildNegativesPrompt({
    settings: request.settings,
    catalogue: request.catalogue,
    activeKeywords: request.activeKeywords,
    excluded: request.excluded,
    adGroups: request.adGroups,
    max: MAX_NEGATIVE_SUGGESTIONS,
    campaignType: request.campaignType,
    businessSummary: request.businessSummary,
    landingPageUrl: request.landingPageUrl,
    productNames: request.productNames,
    adGroupMembership: request.adGroupMembership,
    reservedKeywords: request.reservedKeywords,
    existingNegatives: request.existingNegatives,
    adCopyThemes: request.adCopyThemes,
  });

  return callAnthropicJson(
    {
      workspaceId: request.workspaceId,
      units: 1,
      // A negatives reply is a list with a reason on every row, so it outgrows
      // the ad-sized default the same way the classifier's does.
      maxOutputTokens: ANALYZE_MAX_OUTPUT_TOKENS,
      subject: "negative keywords",
    },
    prompt,
    (text) => parseNegativesReply(text, request.adGroups),
  );
}

/**
 * How many batches a set of rows takes. Exported for the progress UI, which must
 * show the same count the driver will actually run.
 */
export function batchCount(rowCount: number): number {
  return Math.ceil(Math.max(0, rowCount) / ANALYZE_BATCH_SIZE);
}

/** Slices rows into classification batches, in order. */
export function intoBatches<T>(rows: readonly T[], size = ANALYZE_BATCH_SIZE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}
