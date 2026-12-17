import { callAnthropicJson, parseJsonReply, type AiResult } from "../ai/anthropic";
import type { CopyContext } from "./context";
import { findGroundingDefects } from "./generate";
import {
  charLength,
  describeProblem,
  validateRsaAssets,
  MAX_DESCRIPTION_CHARS,
  MAX_HEADLINE_CHARS,
} from "./rsa";

// ─────────────────────────────────────────────────────────────────────────────
// A SUGGESTED FIX FOR ONE FLAGGED LINE.
//
// The review says which line is wrong and why. This proposes ONE replacement for
// that one line, which the merchant then APPLIES or DISCARDS. Nothing here
// writes: applying goes through the ad copy step's own PUT, so the same validator
// and the same edited-line protection govern it, and the verdict goes stale by
// the same fingerprint rule.
//
// ── THE MODEL PROPOSES; DETERMINISTIC CODE DECIDES WHETHER IT IS OFFERED ──
//
// A replacement is offered only if putting it back into the saved set leaves the
// set SENDABLE (limits, duplicates, symbols) and leaves THIS line free of any
// grounding defect. A suggestion that would itself be refused, or would trade
// one unsupported claim for another, is never shown — the merchant sees either a
// fix that works or an honest "no safe suggestion", never a plausible one that
// fails when they press Apply. Nothing is truncated or repaired: a reply that
// does not pass is a reply that is not offered.
// ─────────────────────────────────────────────────────────────────────────────

export type FixField = "headline" | "description";

export const FIX_MAX_OUTPUT_TOKENS = 600;
export const FIX_TIMEOUT_MS = 45_000;
/** One try plus one retry that tells the writer exactly what was wrong. */
export const FIX_MAX_ATTEMPTS = 2;

export interface FixRequest {
  field: FixField;
  index: number;
  headlines: readonly string[];
  descriptions: readonly string[];
  /** The reviewer's own sentence about this line. */
  reason: string;
  context: CopyContext;
}

const limitFor = (field: FixField): number =>
  field === "headline" ? MAX_HEADLINE_CHARS : MAX_DESCRIPTION_CHARS;

export function buildFixPrompt(input: FixRequest, feedback: string | null = null): string {
  const list = input.field === "headline" ? input.headlines : input.descriptions;
  const original = list[input.index] ?? "";
  const label = input.field === "headline" ? "headline" : "description";
  const limit = limitFor(input.field);
  const others = list
    .map((line, i) => (i === input.index ? null : `- ${line}`))
    .filter((line): line is string => line !== null)
    .join("\n");

  return `You are fixing ONE line of Google Ads copy that a policy reviewer flagged.

${input.context.blocks.business}

${input.context.blocks.facts}

${input.context.blocks.landingPage ? `${input.context.blocks.landingPage}\n\n` : ""}${input.context.blocks.keywords}

THE FLAGGED ${label.toUpperCase()}:
"${original}"

WHY IT WAS FLAGGED:
${input.reason}

THE OTHER ${label.toUpperCase()}S IN THIS AD (do not repeat or closely reword any of them):
${others || "(none)"}

Write ONE replacement ${label} that fixes the problem.
RULES:
- At most ${limit} characters, counting every character.
- Use ONLY what the evidence above states. Do not invent a figure, a guarantee, a credential, a price, a deadline or a capability. If the flagged claim cannot be supported by the evidence, REMOVE the claim and say something true that the evidence does support.
- Keep the same purpose as the original line where the evidence allows.
- No superlatives ("best", "#1"), no ALL CAPS, no exclamation marks, no emoji or symbols.
${feedback ? `\nYOUR PREVIOUS ATTEMPT WAS NOT USABLE: ${feedback}\nFix exactly that.\n` : ""}
Return ONLY this JSON and nothing else:
{ "replacement": "the new ${label}", "explanation": "one short sentence: what you changed and why it now fits the evidence" }`;
}

export interface ParsedFix {
  replacement: string;
  explanation: string;
}

/** Reads the reply. Anything that is not a non-empty string replacement throws. */
export function parseFix(text: string): ParsedFix {
  const payload = parseJsonReply(text);
  if (payload === null || typeof payload !== "object") throw new Error("fix is not an object");
  const raw = payload as Record<string, unknown>;
  if (typeof raw.replacement !== "string" || raw.replacement.trim().length === 0) {
    throw new Error("fix has no replacement");
  }
  return {
    replacement: raw.replacement.trim().replace(/\s+/g, " "),
    explanation: typeof raw.explanation === "string" ? raw.explanation.trim() : "",
  };
}

export type ReplacementCheck = { ok: true } | { ok: false; reason: string };

/**
 * Would this replacement leave the set sendable, and this line clean? Pure — the
 * deterministic gate every suggestion passes before a merchant is shown it.
 */
export function checkReplacement(input: FixRequest, replacement: string): ReplacementCheck {
  const list = input.field === "headline" ? input.headlines : input.descriptions;
  const original = list[input.index];
  if (original === undefined) return { ok: false, reason: "That line no longer exists." };

  const next = replacement.trim();
  if (next.length === 0) return { ok: false, reason: "The replacement was empty." };
  if (next.toLowerCase() === original.trim().toLowerCase()) {
    return { ok: false, reason: "The replacement is the same as the flagged line." };
  }
  if (charLength(next) > limitFor(input.field)) {
    return {
      ok: false,
      reason: `The replacement is ${charLength(next)} characters; the limit is ${limitFor(input.field)}.`,
    };
  }

  const nextList = list.map((line, i) => (i === input.index ? next : line));
  const set = {
    headlines: input.field === "headline" ? nextList : [...input.headlines],
    descriptions: input.field === "description" ? nextList : [...input.descriptions],
  };

  const problems = validateRsaAssets(set);
  if (problems.length > 0) {
    return { ok: false, reason: `Google would refuse the set: ${problems.map(describeProblem).join(" ")}` };
  }

  // Only THIS line's defects matter: other lines were reviewed as they are and
  // are the merchant's to deal with separately.
  const own = `${input.field} ${input.index + 1}`;
  const defects = findGroundingDefects(set, input.context).filter((d) => d.field === own);
  if (defects.length > 0) {
    return { ok: false, reason: `It still makes a claim the evidence does not support: ${defects[0].message}` };
  }

  return { ok: true };
}

export interface FixPorts {
  callAi: typeof callAnthropicJson;
}

export function defaultFixPorts(): FixPorts {
  return { callAi: callAnthropicJson };
}

export type FixSuggestion =
  | { ok: true; replacement: string; explanation: string; original: string }
  | { ok: false; kind: "none"; message: string }
  | { ok: false; kind: "provider"; result: Extract<AiResult<unknown>, { ok: false }> };

/**
 * Proposes one replacement. A refusal from the provider (rate limit, ceiling,
 * outage) is returned as such so the route can say "we could not ask"; a reply
 * that never passed the gate is `none` — "no safe suggestion" is an honest answer.
 */
export async function suggestLineFix(
  input: FixRequest & { workspaceId: string },
  ports: FixPorts = defaultFixPorts(),
): Promise<FixSuggestion> {
  const list = input.field === "headline" ? input.headlines : input.descriptions;
  const original = list[input.index];
  if (original === undefined) {
    return { ok: false, kind: "none", message: "That line is no longer in the saved copy." };
  }

  let feedback: string | null = null;
  for (let attempt = 0; attempt < FIX_MAX_ATTEMPTS; attempt += 1) {
    const result = await ports.callAi(
      {
        workspaceId: input.workspaceId,
        units: 1,
        subject: "ad copy",
        maxOutputTokens: FIX_MAX_OUTPUT_TOKENS,
        timeoutMs: FIX_TIMEOUT_MS,
      },
      buildFixPrompt(input, feedback),
      parseFix,
    );
    if (!result.ok) return { ok: false, kind: "provider", result };

    const checked = checkReplacement(input, result.value.replacement);
    if (checked.ok) {
      return { ok: true, replacement: result.value.replacement, explanation: result.value.explanation, original };
    }
    feedback = checked.reason;
  }

  return {
    ok: false,
    kind: "none",
    message:
      "AutoAds AI could not write a replacement that passes its own checks. Edit this line by hand below, " +
      "or remove the claim the reviewer named.",
  };
}
