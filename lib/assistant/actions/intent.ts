import { META_ADS_ENABLED } from "../../ui/features";
import { z } from "zod";
import { ANSWER_SYSTEM_PROMPT } from "../answer/prompt";

// ─────────────────────────────────────────────────────────────────────────────
// GUIDED ACTIONS — WHAT THE USER ASKED FOR, AND WHAT THE MODEL MAY PROPOSE. Pure.
//
// ── TWO KEYS, BOTH REQUIRED ──
//
//   1. `detectActionIntent` — a DETERMINISTIC read of the USER'S OWN WORDS. Only
//      when it sees a direct request ("pause this", "can you set the daily
//      budget to 600") is the model even told that actions exist. A read-only
//      question therefore gets exactly Phase 3's prompt and Phase 3's handling,
//      byte for byte, and text inside <facts> (a product title that says "pause
//      this campaign") can never produce a proposal: facts are not the question.
//   2. The MODEL classifies the request into one of the supported types, and
//      that type must be one the detector saw. "Pause it" can never become a
//      resume, and an ambiguous "pause or resume it" becomes neither.
//
// The model NEVER chooses the target: the only target is the campaign the
// page's context resolved `{ _id, workspaceId }`. And it never chooses an
// amount the user did not type (checked in `proposal.ts`).
//
// ── SUPPORTED = WHAT A DETERMINISTIC SERVICE ALREADY DOES ──
//
// Meta only: pause / resume (`campaign-controls.ts`), a daily-budget change
// (`budget-controls.ts`), and applying a pending budget recommendation
// (`recommendation-apply.ts`). Google Ads has NO manual mutation service (D53:
// deferred; the optimizer is report-only, D1), so there is no Google action type
// and every Google request is refused as unsupported — never mapped to Meta.
// ─────────────────────────────────────────────────────────────────────────────

export const ACTION_TYPES = [
  "meta_pause_campaign",
  "meta_resume_campaign",
  "meta_set_daily_budget",
  "meta_apply_budget_recommendation",
] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

/** The platform each action belongs to. A type is only ever valid on its own platform. */
export const ACTION_PLATFORM: Record<ActionType, "meta"> = {
  meta_pause_campaign: "meta",
  meta_resume_campaign: "meta",
  meta_set_daily_budget: "meta",
  meta_apply_budget_recommendation: "meta",
};

/** What the detector can recognise in the user's words. */
export type IntentKind = "pause" | "resume" | "budget" | "apply_recommendation" | "other";

const KIND_OF: Record<ActionType, IntentKind> = {
  meta_pause_campaign: "pause",
  meta_resume_campaign: "resume",
  meta_set_daily_budget: "budget",
  meta_apply_budget_recommendation: "apply_recommendation",
};

export function intentKindOf(type: ActionType): IntentKind {
  return KIND_OF[type];
}

// A request, not a question about one: the verb opens a clause, or follows a
// request lead-in. "Should I pause it?", "why did it stop?" and "what changed?"
// do not match; "pause it", "please pause this" and "can you pause it" do.
const LEAD =
  String.raw`(?:^|[.!?;:\n]\s*|,\s*|\b(?:please|pls|kindly|can you|could you|would you|will you|i want (?:you )?to|i'd like (?:you )?to|i would like (?:you )?to|go ahead and|let's|lets|now|just|then)\s+)`;
const VERB =
  String.raw`(?:pause|unpause|stop|halt|turn|switch|resume|restart|reactivate|re-?enable|enable|activate|start|set|change|increase|raise|lower|decrease|reduce|cut|double|halve|bump|make|apply|launch|relaunch|delete|remove|edit|update|add|create|rename|duplicate|archive)`;
const REQUEST = new RegExp(`${LEAD}(?:please\\s+)?${VERB}\\b`, "i");

const PAUSE = /\b(?:pause|stop|halt|turn\s+(?:\w+\s+){0,3}?off|switch\s+(?:\w+\s+){0,3}?off)\b/i;
const RESUME =
  /\b(?:unpause|resume|restart|reactivate|re-?enable|enable|activate|turn\s+(?:\w+\s+){0,3}?on|switch\s+(?:\w+\s+){0,3}?on|start(?:\s+(?:it|this|the campaign))?\s+(?:again|running|spending|delivering))\b/i;
const BUDGET_VERB = /\b(?:set|change|increase|raise|lower|decrease|reduce|cut|double|halve|bump|make|put)\b/i;
const BUDGET = /\bbudget\b/i;
const APPLY_RECOMMENDATION = /\bapply\b[\s\S]*\brecommend\w*|\brecommend\w*[\s\S]*\bapply\b/i;

export interface ActionIntent {
  /** A direct request was seen — the model is told actions exist. */
  requested: boolean;
  kinds: Set<IntentKind>;
}

export function detectActionIntent(question: string): ActionIntent {
  const kinds = new Set<IntentKind>();
  // Every guided action is a Meta one. Meta Ads is switched off (lib/ui/features.ts), so the
  // assistant is read-only: no request is ever treated as an action to propose.
  if (!META_ADS_ENABLED) return { requested: false, kinds };
  if (!REQUEST.test(question)) return { requested: false, kinds };
  // "unpause" contains "pause": decide resume first and strip it before the pause test.
  if (RESUME.test(question)) kinds.add("resume");
  if (PAUSE.test(question.replace(/\bunpause\b/gi, ""))) kinds.add("pause");
  if (BUDGET.test(question) && BUDGET_VERB.test(question)) kinds.add("budget");
  if (APPLY_RECOMMENDATION.test(question)) kinds.add("apply_recommendation");
  if (kinds.size === 0) kinds.add("other");
  return { requested: true, kinds };
}

// ── the model's reply, when actions are on the table ────────────────────────

/** What the model may put in `action`. `.strict()`: a target, an id or anything else is refused. */
export const modelActionSchema = z
  .object({
    type: z.enum([...ACTION_TYPES, "unsupported"]),
    dailyBudget: z.string().trim().min(1).max(20).optional(),
  })
  .strict();

export type ModelAction = z.infer<typeof modelActionSchema>;

export type ParsedModelAction =
  | { kind: "none" }
  | { kind: "action"; action: ModelAction }
  | { kind: "malformed" };

/** The `action` member of the model's JSON reply. Absent or null is "none"; anything unreadable is "malformed". */
export function parseModelAction(raw: unknown): ParsedModelAction {
  if (raw === null || typeof raw !== "object") return { kind: "none" };
  const action = (raw as { action?: unknown }).action;
  if (action === undefined || action === null) return { kind: "none" };
  const parsed = modelActionSchema.safeParse(action);
  return parsed.success ? { kind: "action", action: parsed.data } : { kind: "malformed" };
}

// ── the system prompt, when actions are on the table ────────────────────────

const READ_ONLY_RULE =
  "6. You are read-only. You cannot pause, resume, launch, change budgets, edit ads or apply recommendations, and you must never say or imply that you did. You may explain what the user could do themselves in AutoAds AI.";
const READ_ONLY_REPLY = 'Reply with JSON only: {"answer": "..."}';

const ACTION_RULE =
  "6. You cannot change anything yourself, and you must never say or imply that anything was changed. When — and only when — the user in <question> DIRECTLY asks you to perform one of the actions listed under \"Actions\", put it in \"action\". AutoAds AI validates it and asks the user to confirm before anything is sent. A question, a request for advice (\"should I…?\") or an explanation gets \"action\": null.";

const ACTION_SECTION = [
  "",
  "Actions (Meta campaigns only, and only the campaign the facts are about):",
  '- "meta_pause_campaign": pause the Meta campaign.',
  '- "meta_resume_campaign": resume the Meta campaign.',
  '- "meta_set_daily_budget": set the Meta campaign\'s daily budget. Put the amount EXACTLY as the user typed it in "dailyBudget" (major units, digits only, e.g. "600" or "600.50"). If the user did not state the new amount as a number, use "unsupported".',
  '- "meta_apply_budget_recommendation": apply the pending budget recommendation for the Meta campaign.',
  '- "unsupported": the user asked for any other change — including anything on Google Ads, launching, editing ads, keywords, targeting or creatives.',
  "Never put a campaign name, an id or anything else in \"action\" besides \"type\" and \"dailyBudget\".",
].join("\n");

const ACTION_REPLY =
  'Reply with JSON only: {"answer": "...", "action": null} or {"answer": "...", "action": {"type": "...", "dailyBudget": "..."}}';

/** Phase 3's system prompt with rule 6 and the reply shape swapped for the guided-action versions. */
export const ACTION_SYSTEM_PROMPT = ANSWER_SYSTEM_PROMPT.replace(READ_ONLY_RULE, ACTION_RULE).replace(
  READ_ONLY_REPLY,
  `${ACTION_SECTION.trimStart()}\n\n${ACTION_REPLY}`,
);

/** True when both swaps landed — pinned by a test so an edit to Phase 3's prompt cannot silently drop them. */
export function actionPromptIsComplete(): boolean {
  return (
    ACTION_SYSTEM_PROMPT !== ANSWER_SYSTEM_PROMPT &&
    ACTION_SYSTEM_PROMPT.includes(ACTION_RULE) &&
    ACTION_SYSTEM_PROMPT.includes(ACTION_REPLY) &&
    !ACTION_SYSTEM_PROMPT.includes(READ_ONLY_RULE)
  );
}
