import type { AiFailure } from "../../ai/anthropic";

// ─────────────────────────────────────────────────────────────────────────────
// THE REPLY CHECK — enforced, not asked for. Pure.
//
// The model's text is shown ONLY if it passes every check below; otherwise the
// user gets an honest fallback and never the unchecked text (the
// `analysis-summary.ts` rule: "the page never shows model text that failed a
// check").
//
//   1. NO NUMBER THE FACTS OR THE QUESTION DO NOT CONTAIN. Numbers are compared
//      by VALUE (so "1,234.50" matches "1234.50" and "2.5%" matches "2.50%"),
//      and a whole-number or one-decimal ROUNDING of a fact is accepted — the
//      figure is still the fact's. Anything else is refused: an invented spend,
//      a computed average, a figure carried over from an earlier turn.
//   2. NO INTERNAL IDENTIFIER OR SYSTEM DETAIL: none of the ids retrieval saw,
//      no UUID shape, no storage path.
//   3. NO CLAIM OF HAVING ACTED. The assistant is read-only; "I've paused the
//      campaign" is refused even if the facts mention pausing.
//   4. Present, a string, and bounded.
// ─────────────────────────────────────────────────────────────────────────────

/** Room for a ranked table of up to ten rows plus a sentence and a source line. */
export const MAX_ANSWER_CHARS = 6_000;

const NUMBER = /\d+(?:[.,]\d+)*/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const SYSTEM_DETAIL = /(adpilot-shopify\/|\/workspaces\/|\bworkspaceId\b|\bcampaignId\b|\bmongo\w*|\bS3 (?:key|bucket)\b|\bsystem prompt\b|<facts>|<history>)/i;
const ACTED =
  /\b(?:i|i've|i have|we|we've|we have)\s+(?:just\s+|now\s+|already\s+)?(?:paused|resumed|launched|relaunched|changed|updated|edited|applied|increased|decreased|raised|lowered|set|created|deleted|removed|enabled|disabled|turned (?:on|off)|stopped|started|approved|dismissed)\b/i;

const ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/g;

/**
 * DATES ARE WHOLE TOKENS. Without this, "2026-09-23" in the facts would make 9
 * and 23 "grounded", and with a month's worth of dates in a daily series every
 * small number would pass — an invented "9 conversions" included. A date in a
 * reply must be a date the facts or the question contain; its parts never
 * count as figures.
 */
function dates(text: string): string[] {
  return text.match(ISO_DATE) ?? [];
}

function numericValues(text: string): number[] {
  return (text.replace(ISO_DATE, " ").match(NUMBER) ?? [])
    .map((token) => Number(token.replace(/,/g, "")))
    .filter((n) => Number.isFinite(n));
}

/** List markers ("1." / "2)" at a line start) are layout, not figures. */
function withoutListMarkers(text: string): string {
  return text.replace(/^\s*\d{1,2}[.)]\s+/gm, "");
}

function isGrounded(n: number, allowed: readonly number[]): boolean {
  return allowed.some(
    (a) => a === n || Math.round(a) === n || Number(a.toFixed(1)) === n || Math.abs(a - n) < 1e-9,
  );
}

export type AnswerCheck = { ok: true; answer: string } | { ok: false; reason: string };

export function checkAnswer(
  raw: unknown,
  input: { factText: string; question: string; secrets: readonly string[] },
): AnswerCheck {
  const answer = raw !== null && typeof raw === "object" ? (raw as { answer?: unknown }).answer : undefined;
  if (typeof answer !== "string" || answer.trim().length === 0) return { ok: false, reason: "no answer in the reply" };
  const text = answer.trim();
  if (text.length > MAX_ANSWER_CHARS) return { ok: false, reason: "the answer was too long" };

  if (ACTED.test(text)) return { ok: false, reason: "the answer claimed to have changed something" };
  if (UUID.test(text) || SYSTEM_DETAIL.test(text)) return { ok: false, reason: "the answer exposed an internal detail" };
  for (const secret of input.secrets) {
    if (secret.length >= 6 && text.includes(secret)) return { ok: false, reason: "the answer exposed an internal identifier" };
  }

  const allowedDates = new Set([...dates(input.factText), ...dates(input.question)]);
  for (const d of dates(text)) {
    if (!allowedDates.has(d)) return { ok: false, reason: `the answer stated a date (${d}) that is not in the saved data` };
  }
  const allowed = [...numericValues(input.factText), ...numericValues(input.question)];
  for (const n of numericValues(withoutListMarkers(text))) {
    if (!isGrounded(n, allowed)) return { ok: false, reason: `the answer stated a number (${n}) that is not in the saved data` };
  }
  return { ok: true, answer: text };
}

/**
 * Every identifier retrieval saw — the values under `id` / `…Id` keys, however
 * deeply nested — so the check can refuse an answer that repeats one. The fact
 * sheet never renders them; this catches a model that guesses or echoes one.
 */
export function collectSecrets(value: unknown, extra: readonly string[] = []): string[] {
  const out = new Set<string>(extra.filter(Boolean));
  const walk = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v === null || typeof v !== "object") return;
    for (const [key, child] of Object.entries(v)) {
      if ((key === "id" || /Id$/.test(key)) && typeof child === "string" && child.length >= 6) out.add(child);
      walk(child);
    }
  };
  walk(value);
  return [...out];
}

// ── the fallbacks — deterministic, and never a fabricated answer ────────────

const SAVED = "Your question and the page it was asked from are saved, and nothing in your accounts was changed.";

export function refusedAnswerFallback(sectionsSeen: readonly string[]): string {
  return (
    "I couldn't produce an answer I could check against your saved AutoAds AI data, so I haven't shown one. " +
    "Try asking about one thing at a time — for example one campaign's spend, its keywords, or its review status." +
    (sectionsSeen.length ? `\n\nWhat I could see for this question: ${sectionsSeen.map((s) => s.toLowerCase()).join("; ")}.` : "") +
    `\n\n${SAVED}`
  );
}

export function modelFailureFallback(failure: Pick<AiFailure, "code" | "message" | "retryAfterMs">): string {
  switch (failure.code) {
    case "not_configured":
      return `The AI assistant is not set up on this deployment, so no answer was generated and nothing was charged. ${SAVED}`;
    case "rate_limited_locally": {
      const seconds = failure.retryAfterMs ? Math.max(1, Math.ceil(failure.retryAfterMs / 1000)) : null;
      return `Too many AI requests for this business in a short time${seconds ? ` — try again in about ${seconds} seconds` : " — try again shortly"}. ${SAVED}`;
    }
    case "cost_ceiling":
      // The ledger's own sentence names the ceiling and says it is an estimate.
      return `${failure.message} ${SAVED}`;
    case "timeout":
      return `The AI service took too long to answer, so no answer was shown. Try again, or ask a narrower question. ${SAVED}`;
    case "network":
    case "http":
      return `The AI service is busy or unavailable right now, so no answer was generated. Try again shortly. ${SAVED}`;
    case "malformed_response":
    default:
      return `The AI service returned a reply AutoAds AI could not read, so no answer was shown. Try again. ${SAVED}`;
  }
}
