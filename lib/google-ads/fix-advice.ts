import { callAnthropicJson, parseJsonReply, type AiResult } from "../ai/anthropic";
import type { RefusalIssue } from "./refusal-location";

// ─────────────────────────────────────────────────────────────────────────────
// PLAIN-WORDS ADVICE for a refusal reason the fix rules do not cover.
//
// THE MODEL EXPLAINS; IT NEVER CHANGES ANYTHING. What comes back is shown as advice with
// no Apply button, so a model's opinion cannot alter a campaign. It is also held to rules
// the code checks rather than trusts: no amounts or figures (it must never suggest money),
// no links, no claim that something was changed, and a short length. A reply that breaks
// one is dropped and the person gets nothing rather than something unsafe. Only enum names
// and field names go in: nothing from Google's prose and no merchant text beyond the names
// the merchant gave their own ad groups.
// ─────────────────────────────────────────────────────────────────────────────

export const ADVICE_MAX_CHARS = 600;

export function buildAdvicePrompt(input: { campaignType: string; issues: readonly RefusalIssue[] }): string {
  const typeName = input.campaignType === "shopping" ? "Shopping" : input.campaignType === "pmax" ? "Performance Max" : "Search";
  const lines = input.issues
    .slice(0, 8)
    .map((i) => `- reason: ${i.code ?? "unknown"}; part: ${i.part.replace(/_/g, " ")}; field: ${(i.field ?? "unknown").replace(/_/g, " ")}`);
  return [
    `Google Ads refused a ${typeName} campaign that someone built in a tool called AutoAds AI. Google gave these reasons, each with the part and field it found the problem in:`,
    ...lines,
    "",
    "Write 2 or 3 short sentences, in plain words for someone who has never run an ad, saying what is probably wrong and what they should look at or change in AutoAds AI (the campaign name, budget, keywords, ad groups, ad copy, product feed label or target market).",
    "Rules: do not give any number, amount, price or percentage. Do not include links. Do not say you changed anything. Do not promise this will fix it; say it is the most likely cause.",
    'Answer only with JSON: {"advice": "..."}',
  ].join("\n");
}

export function parseAdvice(text: string): string {
  const parsed = parseJsonReply(text) as { advice?: unknown } | null;
  if (typeof parsed?.advice !== "string") throw new Error("advice missing");
  return parsed.advice.trim();
}

/** Why a piece of advice may not be shown, or null when it can be. */
export function adviceProblem(advice: string): string | null {
  if (advice.length < 20) return "too short";
  if (advice.length > ADVICE_MAX_CHARS) return "too long";
  if (/https?:\/\/|www\./i.test(advice)) return "contains a link";
  if (/[₹$€£]/.test(advice) || /\d/.test(advice)) return "contains a figure";
  if (/\b(i|we)\s+(have\s+)?(changed|fixed|updated|applied|set|saved)\b/i.test(advice)) return "claims a change";
  return null;
}

export interface AdvicePorts {
  callAi: typeof callAnthropicJson;
}

export type Advice =
  | { ok: true; advice: string }
  | { ok: false; kind: "none" }
  | { ok: false; kind: "provider"; result: Extract<AiResult<unknown>, { ok: false }> };

export async function adviseOnRefusal(
  input: { workspaceId: string; campaignType: string; issues: readonly RefusalIssue[] },
  ports: AdvicePorts = { callAi: callAnthropicJson },
): Promise<Advice> {
  if (input.issues.length === 0) return { ok: false, kind: "none" };
  const result = await ports.callAi(
    { workspaceId: input.workspaceId, units: 1, subject: "campaign", maxOutputTokens: 400, timeoutMs: 30_000 },
    buildAdvicePrompt(input),
    parseAdvice,
  );
  if (!result.ok) return { ok: false, kind: "provider", result };
  return adviceProblem(result.value) === null ? { ok: true, advice: result.value } : { ok: false, kind: "none" };
}
