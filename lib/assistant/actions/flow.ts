import { createHash } from "node:crypto";
import { ACTION_PLATFORM, ACTION_TYPES, intentKindOf, type ActionIntent, type ActionType, type ModelAction, type ParsedModelAction } from "./intent";
import type { AssistantContext, AssistantPlatform } from "../context";
import type { AssistantActionProposalAttrs } from "../../db/models/AssistantActionProposal";
import type { AssistantMessageAttrs } from "../../db/models/AssistantConversation";
import type { MetaAdSetAttrs, MetaCampaignAttrs } from "../../db/models/MetaCampaign";
import type { MetaRecommendationAttrs } from "../../db/models/MetaRecommendation";
import type { NewAssistantMessage } from "../../db/repo/assistant";
import type { NewAssistantActionProposal } from "../../db/repo/assistant-actions";
import type { AuditEntry } from "../../db/repo/audit";
import type { ControlResult } from "../../meta-ads/campaign-controls";
import type { BudgetResult } from "../../meta-ads/budget-controls";
import type { ApplyResult } from "../../meta-ads/recommendation-apply";
import {
  CANCELLED_MESSAGE,
  DONE_PREFIX,
  EXPIRED_MESSAGE,
  INTERRUPTED_CODE,
  INTERRUPTED_MESSAGE,
  NOT_DONE_PREFIX,
  PROPOSAL_FOOTER,
  proposalOutcome,
  STALE_PREFIX,
  type ProposalOutcome,
} from "./messages";

export { INTERRUPTED_CODE, INTERRUPTED_MESSAGE } from "./messages";

// ─────────────────────────────────────────────────────────────────────────────
// GUIDED ACTIONS — Phase 4. Propose, confirm, delegate, verify, report.
//
//   a direct request (intent.ts) → the model's structured `action` → SERVER
//   VALIDATION against the workspace, platform and the CURRENT target → a
//   persisted proposal and a deterministic message → the SAME USER confirms →
//   atomic claim → RE-VALIDATION (stale? expired? moved?) → the EXISTING
//   deterministic service → a read-back that the local record agrees →
//   the action's OWN result sentence, and nothing more.
//
// ── WHAT THIS MODULE NEVER DOES ──
//
//   · Call Google, Meta or Shopify. The only mutation path is `ports.execute*`,
//     which in production is the existing Meta service, unchanged (ports.ts).
//   · Take a target from the model. The target is the campaign the page's
//     context resolved in THIS workspace; the model supplies a TYPE and, for a
//     budget, an amount the user must have typed.
//   · Show model text for an action. Every proposal, refusal and result message
//     is built here from validated values.
//   · Execute without a confirmation, twice, after expiry, after the target
//     moved, or for a different user than the one who asked.
//   · Retry automatically, or RE-RUN a stuck `executing` proposal. A proposal
//     left `executing` by a crashed process is closed as `failed`/`interrupted`
//     after `STUCK_EXECUTION_MS` ("can't say whether Meta received it") — never
//     executed again, because Meta may already have applied it.
// ─────────────────────────────────────────────────────────────────────────────

/** A proposal can be confirmed for this long. Long enough to read; short enough that the state it describes is recent. */
export const PROPOSAL_TTL_MS = 10 * 60 * 1000;

/**
 * How long a confirmation may stay `executing` before it is treated as crashed.
 * Above the confirm route's 60 s `maxDuration` (a live request is killed long
 * before this) AND above the 3-minute Meta action lock, so by the time a row is
 * recovered no request can still be running it and its per-campaign lock has
 * expired too.
 */
export const STUCK_EXECUTION_MS = 5 * 60 * 1000;



export interface ActionPorts {
  // ── reads, all `{ …, workspaceId }` ──
  findCampaign: (workspaceId: string, campaignId: string) => Promise<MetaCampaignAttrs | null>;
  findAdSet: (workspaceId: string, campaignId: string) => Promise<MetaAdSetAttrs | null>;
  listRecommendations: (workspaceId: string, campaignId: string) => Promise<MetaRecommendationAttrs[]>;
  findRecommendation: (workspaceId: string, campaignId: string, recommendationId: string) => Promise<MetaRecommendationAttrs | null>;
  /** The apply service's own rule for what can be applied — not re-decided here. */
  isActionableRecommendation: (rec: MetaRecommendationAttrs) => boolean;
  /** The budget service's own parser — not re-implemented here. */
  parseBudget: (amount: string, currencyCode: string) => { ok: true; minorUnits: number } | { ok: false; reason: string };
  describeMinorUnits: (minorUnits: number, currencyCode: string) => string;
  describeMicros: (micros: number, currencyCode: string) => string;

  // ── proposal state ──
  createProposal: (workspaceId: string, input: NewAssistantActionProposal) => Promise<AssistantActionProposalAttrs>;
  findProposal: (workspaceId: string, conversationId: string, proposalId: string) => Promise<AssistantActionProposalAttrs | null>;
  claimProposal: (
    workspaceId: string,
    input: { conversationId: string; proposalId: string; userId: string; now: Date },
  ) => Promise<AssistantActionProposalAttrs | null>;
  closeProposal: (
    workspaceId: string,
    input: { conversationId: string; proposalId: string; to: "cancelled" | "expired"; userId?: string; now: Date },
  ) => Promise<AssistantActionProposalAttrs | null>;
  /** Close `executing` rows confirmed at or before `stuckBefore` as failed/interrupted. Never re-runs them. */
  recoverStuck: (
    workspaceId: string,
    input: {
      conversationId: string;
      stuckBefore: Date;
      result: { ok: false; code: typeof INTERRUPTED_CODE; changed: null; verified: null; message: string };
      now: Date;
    },
  ) => Promise<AssistantActionProposalAttrs[]>;
  settleProposal: (
    workspaceId: string,
    input: {
      conversationId: string;
      proposalId: string;
      status: "executed" | "failed" | "stale";
      result: ProposalResult;
      now: Date;
    },
  ) => Promise<AssistantActionProposalAttrs | null>;
  appendMessages: (
    workspaceId: string,
    conversationId: string,
    messages: readonly NewAssistantMessage[],
    now: Date,
  ) => Promise<AssistantMessageAttrs[] | null | "full">;

  // ── the EXISTING deterministic actions ──
  pause: (workspaceId: string, campaignId: string, userId: string) => Promise<ControlResult>;
  resume: (workspaceId: string, campaignId: string, userId: string) => Promise<ControlResult>;
  changeBudget: (workspaceId: string, campaignId: string, amount: string, userId: string) => Promise<BudgetResult>;
  applyRecommendation: (workspaceId: string, campaignId: string, recommendationId: string, userId: string) => Promise<ApplyResult>;
  audit: (entry: AuditEntry) => Promise<void>;

  newId: () => string;
}

export interface ProposalResult {
  ok: boolean;
  code: string | null;
  changed: boolean | null;
  verified: boolean | null;
  message: string;
}

// ── the public shape — no target id, no fingerprint, no user id ─────────────

const LABELS: Record<ActionType, string> = {
  meta_pause_campaign: "Pause campaign",
  meta_resume_campaign: "Resume campaign",
  meta_set_daily_budget: "Change daily budget",
  meta_apply_budget_recommendation: "Apply recommendation",
};

export interface PublicProposal {
  id: string;
  messageId: string;
  type: ActionType;
  label: string;
  status: AssistantActionProposalAttrs["status"];
  /** What it came to, derived from status + result (`messages.ts`). The drawer renders this. */
  outcome: ProposalOutcome;
  platform: "meta";
  expiresAt: string;
  result: { ok: boolean; message: string } | null;
}

export function toPublicProposal(p: AssistantActionProposalAttrs): PublicProposal {
  return {
    id: p._id,
    messageId: p.messageId,
    type: p.type,
    label: LABELS[p.type],
    status: p.status,
    outcome: proposalOutcome(p.status, p.result ?? null),
    platform: p.platform,
    expiresAt: new Date(p.expiresAt).toISOString(),
    result: p.result ? { ok: p.result.ok, message: p.result.message } : null,
  };
}

// ── validation — the same function at proposal time and at confirmation ────

export type RejectCode =
  | "unsupported"
  | "platform_unsupported"
  | "missing_target"
  | "narrower_target"
  | "intent_mismatch"
  | "malformed"
  | "target_gone"
  | "removed"
  | "amount_missing"
  | "invalid_amount"
  | "no_ad_set"
  | "no_change"
  | "no_recommendation"
  | "ambiguous_recommendation";

const NOTHING = "Nothing was changed.";

const REJECT_MESSAGES: Record<Exclude<RejectCode, "invalid_amount" | "no_change" | "ambiguous_recommendation">, string> = {
  unsupported:
    "That isn't something the assistant can do for you. From here it can pause or resume a Meta campaign, change a " +
    "Meta campaign's daily budget, or apply its pending budget recommendation — each only after you confirm. " +
    NOTHING,
  platform_unsupported:
    "The assistant can't change Google Ads campaigns — AutoAds AI has no manual Google Ads action yet. " +
    `${NOTHING} You can make this change in Google Ads directly.`,
  missing_target:
    "Open the Meta campaign you want to change, then ask again from its page. The assistant only acts on the " +
    `campaign you're looking at. ${NOTHING}`,
  narrower_target:
    "The assistant can only act on a whole Meta campaign, not on a single ad set or ad. Open the campaign's own " +
    `page and ask again. ${NOTHING}`,
  intent_mismatch:
    "I couldn't tell exactly which change you want, so I haven't proposed one. Ask for one change at a time — for " +
    `example “pause this campaign” or “set the daily budget to 600”. ${NOTHING}`,
  malformed:
    "I couldn't turn that into a change AutoAds AI can check, so I haven't proposed one. Ask for one change at a time — " +
    `for example “pause this campaign” or “set the daily budget to 600”. ${NOTHING}`,
  target_gone: `That campaign could not be found in this business any more. ${NOTHING}`,
  removed: `This campaign is deleted or archived on Meta (as last confirmed), so it can't be changed. ${NOTHING}`,
  amount_missing:
    `Say the new daily budget as an amount — for example “set the daily budget to 600”. ${NOTHING}`,
  no_ad_set: `This campaign has no ad set yet, so it has no daily budget to change. ${NOTHING}`,
  no_recommendation: `There is no pending budget recommendation for this campaign to apply. ${NOTHING}`,
};

export type Rejection = { ok: false; code: RejectCode; message: string };

function reject(code: keyof typeof REJECT_MESSAGES): Rejection {
  return { ok: false, code, message: REJECT_MESSAGES[code] };
}

export interface ValidTarget {
  ok: true;
  type: ActionType;
  target: { campaignId: string; recommendationId: string | null };
  dailyBudget: string | null;
  fingerprint: string;
  /** The deterministic proposal text, built from current saved values. */
  summary: string;
}

/** What a request is validated against. Built from the resolved context, or from a stored proposal. */
export interface TargetScope {
  platform: AssistantPlatform | null;
  campaignId: string | null;
  /** An ad set, ad group or ad is in context — narrower than any supported action. */
  narrower: boolean;
}

export function scopeFromContext(context: AssistantContext): TargetScope {
  return {
    platform: context.platform,
    campaignId: context.campaign?.id ?? null,
    narrower: Boolean(context.adSet || context.adGroup || context.ad),
  };
}

function numbersIn(text: string): number[] {
  return (text.match(/\d+(?:[.,]\d+)*/g) ?? []).map((t) => Number(t.replace(/,/g, ""))).filter(Number.isFinite);
}

function fingerprint(parts: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function statusWords(status: string): string {
  return status === "paused" ? "paused" : status === "enabled" ? "active" : "not confirmed";
}

const FOOTER = PROPOSAL_FOOTER;

/**
 * Validate a requested action against the CURRENT saved state of its target in
 * THIS workspace. Database reads only. `question` is the user's own text for
 * the amount check; at confirmation it is omitted (the amount was checked when
 * proposed and is replayed from the stored proposal).
 */
export async function validateAction(
  ports: ActionPorts,
  workspaceId: string,
  scope: TargetScope,
  request: { type: ActionType; dailyBudget: string | null; recommendationId?: string | null },
  question: string | null,
): Promise<ValidTarget | Rejection> {
  if (!(ACTION_TYPES as readonly string[]).includes(request.type)) return reject("unsupported");
  if (!scope.platform || !scope.campaignId) return reject("missing_target");
  // Platform separation: a Meta action is never run on a Google context, and
  // there is no Google action at all.
  if (ACTION_PLATFORM[request.type] !== scope.platform) {
    return reject(scope.platform === "google" ? "platform_unsupported" : "unsupported");
  }
  if (scope.narrower) return reject("narrower_target");

  const isBudget = request.type === "meta_set_daily_budget";
  if (!isBudget && request.dailyBudget !== null) return reject("malformed");

  const campaign = await ports.findCampaign(workspaceId, scope.campaignId);
  if (!campaign) return reject("target_gone");
  if (campaign.localStatus === "removed") return reject("removed");
  const name = `“${campaign.campaignName}”`;
  const base = { type: request.type, campaignId: campaign._id, status: campaign.localStatus, currency: campaign.currencyCode };

  switch (request.type) {
    case "meta_pause_campaign":
      return {
        ok: true,
        type: request.type,
        target: { campaignId: campaign._id, recommendationId: null },
        dailyBudget: null,
        fingerprint: fingerprint(base),
        summary:
          `Pause the Meta campaign ${name}.\n` +
          `Meta will be asked to stop delivering it. AutoAds AI's last confirmed status: ${statusWords(campaign.localStatus)}.\n\n${FOOTER}`,
      };

    case "meta_resume_campaign": {
      const budget = ports.describeMinorUnits(campaign.budgetDailyMinorUnits, campaign.currencyCode);
      return {
        ok: true,
        type: request.type,
        target: { campaignId: campaign._id, recommendationId: null },
        dailyBudget: null,
        fingerprint: fingerprint({ ...base, budget: campaign.budgetDailyMinorUnits }),
        summary:
          `Resume the Meta campaign ${name}.\n` +
          `Its ad, ad set and campaign will be set active on Meta, and it can spend its daily budget of ${budget} again. ` +
          `AutoAds AI's last confirmed status: ${statusWords(campaign.localStatus)}.\n\n${FOOTER}`,
      };
    }

    case "meta_set_daily_budget": {
      const amount = request.dailyBudget;
      if (amount === null) return reject("amount_missing");
      // The model may only echo an amount the USER typed — compared by value.
      if (question !== null) {
        const value = Number(amount.replace(/,/g, ""));
        if (!Number.isFinite(value) || !numbersIn(question).includes(value)) return reject("amount_missing");
      }
      const parsed = ports.parseBudget(amount.replace(/,/g, ""), campaign.currencyCode);
      if (!parsed.ok) return { ok: false, code: "invalid_amount", message: `${parsed.reason} ${NOTHING}` };
      const adSet = await ports.findAdSet(workspaceId, campaign._id);
      if (!adSet) return reject("no_ad_set");
      const from = ports.describeMinorUnits(adSet.budgetDailyMinorUnits, campaign.currencyCode);
      if (parsed.minorUnits === adSet.budgetDailyMinorUnits) {
        return {
          ok: false,
          code: "no_change",
          message: `AutoAds AI's record already shows a daily budget of ${from} for ${name}, so there is nothing to change.`,
        };
      }
      const to = ports.describeMinorUnits(parsed.minorUnits, campaign.currencyCode);
      return {
        ok: true,
        type: request.type,
        target: { campaignId: campaign._id, recommendationId: null },
        dailyBudget: amount.replace(/,/g, ""),
        fingerprint: fingerprint({ ...base, adSetBudget: adSet.budgetDailyMinorUnits, to: parsed.minorUnits }),
        summary:
          `Change the daily budget of the Meta campaign ${name} from ${from} to ${to}.\n` +
          "AutoAds AI reads the live budget from Meta first, and refuses if it was changed elsewhere or if this is more " +
          `than ×1.5 either way in one step.\n\n${FOOTER}`,
      };
    }

    case "meta_apply_budget_recommendation": {
      const pending = (await ports.listRecommendations(workspaceId, campaign._id)).filter(
        (rec) => rec.status === "pending" && ports.isActionableRecommendation(rec),
      );
      if (pending.length === 0) return reject("no_recommendation");
      if (pending.length > 1) {
        return {
          ok: false,
          code: "ambiguous_recommendation",
          message:
            `${name} has ${pending.length} pending budget recommendations, so I can't tell which one you mean. ` +
            `Apply the one you want from the campaign's stats page. ${NOTHING}`,
        };
      }
      const rec = pending[0];
      // At confirmation the one pending recommendation must still be the one proposed.
      if (request.recommendationId && rec._id !== request.recommendationId) return reject("no_recommendation");
      const change = rec.proposedChange!;
      const from = ports.describeMicros(change.fromMicros, campaign.currencyCode);
      const to = ports.describeMicros(change.toMicros, campaign.currencyCode);
      return {
        ok: true,
        type: request.type,
        target: { campaignId: campaign._id, recommendationId: rec._id },
        dailyBudget: null,
        fingerprint: fingerprint({
          ...base,
          budget: campaign.budgetDailyMinorUnits,
          rec: rec._id,
          recStatus: rec.status,
          from: change.fromMicros,
          to: change.toMicros,
        }),
        summary:
          `Apply the recommendation “${rec.title}” to the Meta campaign ${name}: change its daily budget from ${from} to ${to}.\n` +
          `It runs through the same checks as the stats page's Apply button.\n\n${FOOTER}`,
      };
    }
  }
}

// ── 1. PROPOSE ───────────────────────────────────────────────────────────────

export type ProposeOutcome =
  | { kind: "proposed"; messageId: string; content: string; proposal: AssistantActionProposalAttrs }
  | { kind: "refused"; content: string; code: RejectCode };

/**
 * Turn the model's `action` into a validated, persisted proposal — or a
 * deterministic refusal. The caller appends the returned message (with
 * `messageId` when proposed) and closes the proposal if that append fails.
 */
export async function proposeAction(
  ports: ActionPorts,
  input: {
    workspaceId: string;
    userId: string;
    conversationId: string;
    context: AssistantContext;
    question: string;
    intent: ActionIntent;
    parsed: Exclude<ParsedModelAction, { kind: "none" }>;
    now: Date;
  },
): Promise<ProposeOutcome> {
  if (input.parsed.kind === "malformed") return { kind: "refused", code: "malformed", content: REJECT_MESSAGES.malformed };
  const action: ModelAction = input.parsed.action;
  const scope = scopeFromContext(input.context);

  if (action.type === "unsupported") {
    const rejected = scope.platform === "google" ? reject("platform_unsupported") : reject("unsupported");
    return { kind: "refused", code: rejected.code, content: rejected.message };
  }
  // Key two: the type must be one the user's own words asked for, unambiguously.
  const kind = intentKindOf(action.type);
  const conflicting = kind === "pause" ? input.intent.kinds.has("resume") : kind === "resume" ? input.intent.kinds.has("pause") : false;
  if (!input.intent.kinds.has(kind) || conflicting) {
    return { kind: "refused", code: "intent_mismatch", content: REJECT_MESSAGES.intent_mismatch };
  }

  const valid = await validateAction(
    ports,
    input.workspaceId,
    scope,
    { type: action.type, dailyBudget: action.dailyBudget ?? null },
    input.question,
  );
  if (!valid.ok) return { kind: "refused", code: valid.code, content: valid.message };

  const messageId = ports.newId();
  const proposal = await ports.createProposal(input.workspaceId, {
    _id: ports.newId(),
    conversationId: input.conversationId,
    messageId,
    createdByUserId: input.userId,
    platform: "meta",
    type: valid.type,
    target: valid.target,
    dailyBudget: valid.dailyBudget,
    targetFingerprint: valid.fingerprint,
    expiresAt: new Date(input.now.getTime() + PROPOSAL_TTL_MS),
    now: input.now,
  });
  return { kind: "proposed", messageId, content: valid.summary, proposal };
}

// ── 2. CONFIRM OR CANCEL ─────────────────────────────────────────────────────

export type DecideResult =
  | { ok: true; proposal: PublicProposal; messages: AssistantMessageAttrs[] }
  | { ok: false; status: 404 | 409; message: string; proposal: PublicProposal | null };

const NOT_FOUND = { ok: false as const, status: 404 as const, message: "That proposal was not found.", proposal: null };

/** Why a proposal that is no longer open cannot be confirmed — its CURRENT state, never a retry. */
export function replayMessage(
  status: AssistantActionProposalAttrs["status"],
  result?: AssistantActionProposalAttrs["result"],
): string {
  if (status === "failed" && result?.code === INTERRUPTED_CODE) return INTERRUPTED_MESSAGE;
  switch (status) {
    case "executing":
      return "This change is already being carried out. Check the campaign's stats page for its current state.";
    case "executed":
      return "This change was already carried out. It will not be sent again.";
    case "failed":
      return "This change was already tried and did not go through. It will not be retried — ask again for a fresh proposal.";
    case "cancelled":
      return "This proposal was cancelled. Nothing was sent to Meta.";
    case "expired":
      return EXPIRED_MESSAGE;
    case "stale":
      return "This proposal was out of date when it was confirmed. Nothing was sent to Meta — ask again for a fresh proposal.";
    case "superseded":
      return "A newer proposal replaced this one. Nothing was sent to Meta for it.";
    default:
      return "This proposal can no longer be confirmed.";
  }
}

async function say(
  ports: ActionPorts,
  workspaceId: string,
  conversationId: string,
  content: string,
  now: Date,
): Promise<AssistantMessageAttrs[]> {
  const written = await ports.appendMessages(
    workspaceId,
    conversationId,
    [{ role: "assistant", kind: "action", content, context: null, userId: null }],
    now,
  );
  // A full conversation still gets the result in the response and on the proposal row.
  return Array.isArray(written) ? written : [];
}

export async function decideProposal(
  ports: ActionPorts,
  input: {
    workspaceId: string;
    userId: string;
    conversationId: string;
    proposalId: string;
    decision: "confirm" | "cancel";
    now: Date;
  },
): Promise<DecideResult> {
  const ws = input.workspaceId;
  const ref = { conversationId: input.conversationId, proposalId: input.proposalId };
  // A crashed confirmation is closed honestly before anything is decided.
  await recoverInterruptedProposals(ports, ws, input.conversationId, input.now);
  const existing = await ports.findProposal(ws, input.conversationId, input.proposalId);
  // Another user's proposal is indistinguishable from one that does not exist.
  if (!existing || existing.createdByUserId !== input.userId) return NOT_FOUND;

  if (existing.status !== "proposed") {
    return { ok: false, status: 409, message: replayMessage(existing.status, existing.result), proposal: toPublicProposal(existing) };
  }

  if (input.decision === "cancel") {
    const closed = await ports.closeProposal(ws, { ...ref, to: "cancelled", userId: input.userId, now: input.now });
    if (!closed) return conflict(ports, ws, ref);
    const messages = await say(ports, ws, input.conversationId, CANCELLED_MESSAGE, input.now);
    return { ok: true, proposal: toPublicProposal(closed), messages };
  }

  if (new Date(existing.expiresAt).getTime() <= input.now.getTime()) {
    const closed = await ports.closeProposal(ws, { ...ref, to: "expired", now: input.now });
    if (!closed) return conflict(ports, ws, ref);
    const messages = await say(ports, ws, input.conversationId, replayMessage("expired"), input.now);
    return { ok: true, proposal: toPublicProposal(closed), messages };
  }

  // ── the claim: exactly one confirmation gets past this line ──
  const claimed = await ports.claimProposal(ws, { ...ref, userId: input.userId, now: input.now });
  if (!claimed) return conflict(ports, ws, ref);

  // ── re-validate against the state NOW ──
  const revalidated = await validateAction(
    ports,
    ws,
    { platform: claimed.platform, campaignId: claimed.target.campaignId, narrower: false },
    { type: claimed.type, dailyBudget: claimed.dailyBudget ?? null, recommendationId: claimed.target.recommendationId ?? null },
    null,
  ).catch(() => null);
  if (!revalidated || !revalidated.ok || revalidated.fingerprint !== claimed.targetFingerprint) {
    const why = revalidated && !revalidated.ok ? ` ${revalidated.message}` : " The campaign changed since it was proposed.";
    const message = `${STALE_PREFIX}${why} Ask again for a fresh proposal.`;
    const settled = await ports.settleProposal(ws, {
      ...ref,
      status: "stale",
      result: { ok: false, code: "stale", changed: false, verified: null, message },
      now: input.now,
    });
    const messages = await say(ports, ws, input.conversationId, message, input.now);
    return { ok: true, proposal: toPublicProposal(settled ?? { ...claimed, status: "stale" }), messages };
  }

  // ── delegate to the existing service ──
  const outcome = await execute(ports, ws, claimed, input.userId);
  const settled = await ports.settleProposal(ws, {
    ...ref,
    status: outcome.ok ? "executed" : "failed",
    result: outcome,
    now: input.now,
  });
  const content = outcome.ok
    ? `${DONE_PREFIX}${outcome.message}${outcome.verified === false ? VERIFY_NOTE : ""}`
    : `${NOT_DONE_PREFIX}${outcome.message}`;
  const messages = await say(ports, ws, input.conversationId, content, input.now);
  return {
    ok: true,
    proposal: toPublicProposal(settled ?? { ...claimed, status: outcome.ok ? "executed" : "failed", result: outcome }),
    messages,
  };
}

/**
 * CRASH RECOVERY for one conversation of this workspace — run lazily when the
 * conversation is opened or a decision is made. Each recovered proposal is
 * audited and gets one `action` message saying what is (not) known. The
 * action is NEVER re-run. Returns the messages written.
 */
export async function recoverInterruptedProposals(
  ports: ActionPorts,
  workspaceId: string,
  conversationId: string,
  now: Date,
): Promise<AssistantMessageAttrs[]> {
  const recovered = await ports.recoverStuck(workspaceId, {
    conversationId,
    stuckBefore: new Date(now.getTime() - STUCK_EXECUTION_MS),
    result: { ok: false, code: INTERRUPTED_CODE, changed: null, verified: null, message: INTERRUPTED_MESSAGE },
    now,
  });
  const messages: AssistantMessageAttrs[] = [];
  for (const proposal of recovered) {
    await ports.audit({
      workspaceId,
      userId: proposal.confirmedByUserId ?? null,
      action: "platform.mutation",
      outcome: "failure",
      platform: "meta",
      detail: {
        campaignId: proposal.target.campaignId,
        type: proposal.type,
        code: INTERRUPTED_CODE,
        via: "assistant",
        proposalId: proposal._id,
      },
    });
    messages.push(...(await say(ports, workspaceId, conversationId, `${NOT_DONE_PREFIX}${INTERRUPTED_MESSAGE}`, now)));
  }
  return messages;
}

async function conflict(
  ports: ActionPorts,
  workspaceId: string,
  ref: { conversationId: string; proposalId: string },
): Promise<DecideResult> {
  const now = await ports.findProposal(workspaceId, ref.conversationId, ref.proposalId);
  if (!now) return NOT_FOUND;
  return { ok: false, status: 409, message: replayMessage(now.status, now.result), proposal: toPublicProposal(now) };
}

const VERIFY_NOTE =
  "\n\nMeta confirmed the change, but AutoAds AI's saved record doesn't show it yet. Check the campaign's stats page.";

const INTERNAL_FAILURE =
  "Something went wrong while carrying this out, so AutoAds AI can't say whether Meta received it. Check the " +
  "campaign's stats page for its current state before trying again.";

async function execute(
  ports: ActionPorts,
  workspaceId: string,
  proposal: AssistantActionProposalAttrs,
  userId: string,
): Promise<ProposalResult> {
  const campaignId = proposal.target.campaignId;
  const via = { via: "assistant", proposalId: proposal._id };
  try {
    switch (proposal.type) {
      case "meta_pause_campaign":
      case "meta_resume_campaign": {
        const pause = proposal.type === "meta_pause_campaign";
        const result = pause ? await ports.pause(workspaceId, campaignId, userId) : await ports.resume(workspaceId, campaignId, userId);
        await ports.audit({
          workspaceId,
          userId,
          action: pause ? "campaign.paused" : "campaign.resumed",
          outcome: result.ok ? "success" : "refused",
          platform: "meta",
          detail: { campaignId, changed: result.ok ? result.changed : false, code: result.ok ? null : result.code, ...via },
        });
        if (!result.ok) return { ok: false, code: result.code, changed: false, verified: null, message: result.message };
        const after = await ports.findCampaign(workspaceId, campaignId).catch(() => null);
        const verified = after?.localStatus === (pause ? "paused" : "enabled");
        return { ok: true, code: null, changed: result.changed, verified, message: result.message };
      }

      case "meta_set_daily_budget": {
        const result = await ports.changeBudget(workspaceId, campaignId, proposal.dailyBudget ?? "", userId);
        await ports.audit({
          workspaceId,
          userId,
          action: "campaign.budget_changed",
          outcome: result.ok ? "success" : "refused",
          platform: "meta",
          detail: result.ok
            ? { campaignId, changed: result.changed, fromMinorUnits: result.fromMinorUnits, toMinorUnits: result.toMinorUnits, currencyCode: result.currencyCode, ...via }
            : { campaignId, code: result.code, ...via },
        });
        if (!result.ok) return { ok: false, code: result.code, changed: false, verified: null, message: result.message };
        const adSet = await ports.findAdSet(workspaceId, campaignId).catch(() => null);
        const verified = !result.changed || adSet?.budgetDailyMinorUnits === result.toMinorUnits;
        return { ok: true, code: null, changed: result.changed, verified, message: result.message };
      }

      case "meta_apply_budget_recommendation": {
        const recommendationId = proposal.target.recommendationId ?? "";
        const result = await ports.applyRecommendation(workspaceId, campaignId, recommendationId, userId);
        await ports.audit({
          workspaceId,
          userId,
          action: "campaign.recommendation_decided",
          outcome: result.ok ? "success" : "refused",
          platform: "meta",
          detail: { campaignId, recommendationId, decision: "apply", applied: result.ok, code: result.ok ? null : result.code, ...via },
        });
        if (!result.ok) return { ok: false, code: result.code, changed: false, verified: null, message: result.message };
        const rec = await ports.findRecommendation(workspaceId, campaignId, recommendationId).catch(() => null);
        return { ok: true, code: null, changed: null, verified: rec?.status === "applied", message: result.message };
      }
    }
  } catch {
    await ports.audit({
      workspaceId,
      userId,
      action: "platform.mutation",
      outcome: "failure",
      platform: "meta",
      detail: { campaignId, type: proposal.type, code: "internal_error", ...via },
    });
    return { ok: false, code: "internal_error", changed: null, verified: null, message: INTERNAL_FAILURE };
  }
}
