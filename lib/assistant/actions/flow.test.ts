import { test } from "node:test";
import { metaTest } from "../../testing/meta-test";
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  decideProposal,
  proposeAction,
  PROPOSAL_TTL_MS,
  recoverInterruptedProposals,
  STUCK_EXECUTION_MS,
  validateAction,
  type ActionPorts,
} from "./flow";
import { detectActionIntent, type ModelAction } from "./intent";
import { EMPTY_CONTEXT, type AssistantContext } from "../context";
import type { AssistantActionProposalAttrs } from "../../db/models/AssistantActionProposal";
import type { AssistantMessageAttrs } from "../../db/models/AssistantConversation";
import type { MetaAdSetAttrs, MetaCampaignAttrs } from "../../db/models/MetaCampaign";
import type { MetaRecommendationAttrs } from "../../db/models/MetaRecommendation";
import type { AuditEntry } from "../../db/repo/audit";
import { repoRel, readSourceText } from "../../testing/source-scan";

// Phase 4's guided-action flow over IN-MEMORY ports that behave like the
// repositories (every read keyed by workspace; every transition conditional).
// The execute ports are fakes that RECORD calls, so "nothing ran" is asserted,
// not assumed. The real services, lock and Meta-first order are covered by
// their own tests; the real-mongod composition by `repo/assistant-actions.test.ts`.

const WS = "ws-alpha";
const OTHER_WS = "ws-beta";
const USER = "user-1";
const CONV = "conv-1";
const NOW = new Date("2026-09-25T10:00:00Z");

type Call = { port: string; args: unknown[] };

function world() {
  const campaigns: (MetaCampaignAttrs & { workspaceId: string })[] = [
    {
      _id: "m-camp-a",
      workspaceId: WS,
      metaPipelineId: "mp-a",
      metaCampaignId: "111",
      campaignName: "Autumn sale",
      objective: "OUTCOME_TRAFFIC",
      budgetDailyMinorUnits: 50000,
      currencyCode: "INR",
      locationCode: null,
      localStatus: "enabled",
      statusConfirmedAt: null,
      budgetConfirmedAt: null,
      launchedAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
    } as MetaCampaignAttrs & { workspaceId: string },
    {
      _id: "m-camp-b",
      workspaceId: OTHER_WS,
      campaignName: "Beta campaign",
      budgetDailyMinorUnits: 50000,
      currencyCode: "INR",
      localStatus: "enabled",
    } as MetaCampaignAttrs & { workspaceId: string },
  ];
  const adSets = [{ _id: "m-set-a", workspaceId: WS, campaignId: "m-camp-a", budgetDailyMinorUnits: 50000 } as MetaAdSetAttrs];
  const recs: MetaRecommendationAttrs[] = [];
  const proposals: AssistantActionProposalAttrs[] = [];
  const messages: AssistantMessageAttrs[] = [];
  const calls: Call[] = [];
  const audits: AuditEntry[] = [];
  let seq = 0;

  const record = (port: string, ...args: unknown[]) => calls.push({ port, args });
  const executes = () => calls.filter((c) => ["pause", "resume", "changeBudget", "applyRecommendation"].includes(c.port));

  const ports: ActionPorts = {
    findCampaign: async (ws, id) => (record("findCampaign", ws, id), campaigns.find((c) => c._id === id && c.workspaceId === ws) ?? null),
    findAdSet: async (ws, id) => adSets.find((s) => s.campaignId === id && s.workspaceId === ws) ?? null,
    listRecommendations: async (ws, id) => recs.filter((r) => r.workspaceId === ws && r.campaignId === id),
    findRecommendation: async (ws, cid, id) => recs.find((r) => r.workspaceId === ws && r.campaignId === cid && r._id === id) ?? null,
    isActionableRecommendation: (rec) => rec.type === "budget_change" && rec.proposedChange?.kind === "daily_budget",
    parseBudget: (amount) => {
      const n = Number(amount);
      return Number.isFinite(n) && n > 0 && Number.isInteger(n * 100) ? { ok: true, minorUnits: Math.round(n * 100) } : { ok: false, reason: "Enter a daily budget greater than zero." };
    },
    describeMinorUnits: (minor, cur) => `${(minor / 100).toFixed(2)} ${cur}`,
    describeMicros: (micros, cur) => `${(micros / 1_000_000).toFixed(2)} ${cur}`,

    createProposal: async (ws, input) => {
      for (const p of proposals) if (p.workspaceId === ws && p.conversationId === input.conversationId && p.status === "proposed") p.status = "superseded";
      const row = { ...input, workspaceId: ws, status: "proposed", confirmedByUserId: null, confirmedAt: null, settledAt: null, result: null, createdAt: input.now, updatedAt: input.now } as unknown as AssistantActionProposalAttrs;
      proposals.push(row);
      return { ...row };
    },
    findProposal: async (ws, conv, id) => {
      const p = proposals.find((x) => x._id === id && x.workspaceId === ws && x.conversationId === conv);
      return p ? { ...p } : null;
    },
    claimProposal: async (ws, input) => {
      const p = proposals.find(
        (x) =>
          x._id === input.proposalId && x.workspaceId === ws && x.conversationId === input.conversationId &&
          x.createdByUserId === input.userId && x.status === "proposed" && new Date(x.expiresAt) > input.now,
      );
      if (!p) return null;
      p.status = "executing";
      p.confirmedAt = input.now;
      p.confirmedByUserId = input.userId;
      return { ...p };
    },
    closeProposal: async (ws, input) => {
      const p = proposals.find((x) => x._id === input.proposalId && x.workspaceId === ws && x.status === "proposed");
      if (!p) return null;
      p.status = input.to;
      return { ...p };
    },
    recoverStuck: async (ws, input) => {
      const stuck = proposals.filter(
        (x) => x.workspaceId === ws && x.conversationId === input.conversationId && x.status === "executing" && x.confirmedAt && new Date(x.confirmedAt) <= input.stuckBefore,
      );
      for (const p of stuck) {
        p.status = "failed";
        p.result = input.result as AssistantActionProposalAttrs["result"];
      }
      return stuck.map((p) => ({ ...p }));
    },
    settleProposal: async (ws, input) => {
      const p = proposals.find(
        (x) => x._id === input.proposalId && x.workspaceId === ws && (x.status === "executing" || (x.status === "failed" && x.result?.code === "interrupted")),
      );
      if (!p) return null;
      p.status = input.status;
      p.result = input.result as AssistantActionProposalAttrs["result"];
      return { ...p };
    },
    appendMessages: async (ws, conv, list) => {
      const docs = list.map((m) => ({ ...m, _id: m.id ?? `msg-${++seq}`, workspaceId: ws, conversationId: conv, seq, createdAt: NOW }) as unknown as AssistantMessageAttrs);
      messages.push(...docs);
      return docs;
    },

    pause: async (ws, id, user) => {
      record("pause", ws, id, user);
      const c = campaigns.find((x) => x._id === id && x.workspaceId === ws)!;
      c.localStatus = "paused";
      return { ok: true, status: "paused", changed: true, message: "Paused on Meta. The campaign has stopped delivering." };
    },
    resume: async (ws, id, user) => {
      record("resume", ws, id, user);
      return { ok: true, status: "enabled", changed: true, message: "Resumed on Meta." };
    },
    changeBudget: async (ws, id, amount, user) => {
      record("changeBudget", ws, id, amount, user);
      adSets[0].budgetDailyMinorUnits = Math.round(Number(amount) * 100);
      return { ok: true, changed: true, fromMinorUnits: 50000, toMinorUnits: Math.round(Number(amount) * 100), currencyCode: "INR", message: "The daily budget is now 600.00 INR on Meta." };
    },
    applyRecommendation: async (ws, id, recId, user) => {
      record("applyRecommendation", ws, id, recId, user);
      const r = recs.find((x) => x._id === recId)!;
      r.status = "applied";
      return { ok: true, status: "applied", message: "The daily budget is now 600.00 INR on Meta." };
    },
    audit: async (entry) => void audits.push(entry),
    newId: () => `id-${++seq}`,
  };
  return { ports, campaigns, adSets, recs, proposals, messages, calls, audits, executes };
}

const META_CONTEXT: AssistantContext = {
  ...EMPTY_CONTEXT,
  platform: "meta",
  campaign: { id: "m-camp-a", name: "Autumn sale", status: "enabled" },
};
const GOOGLE_CONTEXT: AssistantContext = {
  ...EMPTY_CONTEXT,
  platform: "google",
  campaign: { id: "g-camp-a", name: "Search", status: "enabled" },
};

async function propose(w: ReturnType<typeof world>, question: string, action: ModelAction | "malformed", context = META_CONTEXT, now = NOW) {
  return proposeAction(w.ports, {
    workspaceId: WS,
    userId: USER,
    conversationId: CONV,
    context,
    question,
    intent: detectActionIntent(question),
    parsed: action === "malformed" ? { kind: "malformed" } : { kind: "action", action },
    now,
  });
}

const decide = (w: ReturnType<typeof world>, proposalId: string, decision: "confirm" | "cancel" = "confirm", extra: { userId?: string; workspaceId?: string; now?: Date } = {}) =>
  decideProposal(w.ports, {
    workspaceId: extra.workspaceId ?? WS,
    userId: extra.userId ?? USER,
    conversationId: CONV,
    proposalId,
    decision,
    now: extra.now ?? NOW,
  });

// ── confirmation is required ────────────────────────────────────────────────

metaTest("a proposal EXECUTES NOTHING: it is persisted as `proposed`, with a deterministic summary", async () => {
  const w = world();
  const out = await propose(w, "Pause this campaign", { type: "meta_pause_campaign" });
  assert.equal(out.kind, "proposed");
  assert.equal(w.executes().length, 0, "no action runs before confirmation");
  assert.equal(w.proposals.length, 1);
  assert.equal(w.proposals[0].status, "proposed");
  assert.deepEqual(w.proposals[0].target, { campaignId: "m-camp-a", recommendationId: null });
  assert.equal(new Date(w.proposals[0].expiresAt).getTime(), NOW.getTime() + PROPOSAL_TTL_MS);
  if (out.kind !== "proposed") return;
  assert.match(out.content, /^Pause the Meta campaign “Autumn sale”\./);
  assert.match(out.content, /Nothing has been changed yet\. Confirm/);
  assert.doesNotMatch(out.content, /m-camp-a|111|mp-a/, "no internal id in the summary");
});

// ── successful delegation ───────────────────────────────────────────────────

metaTest("CONFIRM delegates to the existing action ONCE, with this workspace, target and user; verified; audited", async () => {
  const w = world();
  const out = await propose(w, "please pause it", { type: "meta_pause_campaign" });
  assert.equal(out.kind, "proposed");
  const result = await decide(w, w.proposals[0]._id);
  assert.ok(result.ok);
  assert.deepEqual(w.executes(), [{ port: "pause", args: [WS, "m-camp-a", USER] }]);
  assert.equal(result.proposal.status, "executed");
  assert.equal(w.proposals[0].result?.verified, true, "the local record was read back and agrees");
  assert.match(result.messages[0].content, /^Done\. Paused on Meta\./);
  assert.equal(result.messages[0].kind, "action");
  assert.equal(w.audits.length, 1);
  assert.equal(w.audits[0].action, "campaign.paused");
  assert.equal(w.audits[0].workspaceId, WS);
  assert.equal((w.audits[0].detail as { via: string }).via, "assistant");
  // The public shape carries no target id, fingerprint or user id.
  assert.doesNotMatch(JSON.stringify(result.proposal), /m-camp-a|targetFingerprint|user-1/);
});

metaTest("a BUDGET proposal needs the amount the user typed, and confirms through the budget action with it", async () => {
  const w = world();
  const out = await propose(w, "Set the daily budget to 600", { type: "meta_set_daily_budget", dailyBudget: "600" });
  assert.equal(out.kind, "proposed");
  if (out.kind === "proposed") assert.match(out.content, /from 500\.00 INR to 600\.00 INR/);
  const result = await decide(w, w.proposals[0]._id);
  assert.ok(result.ok);
  assert.deepEqual(w.executes(), [{ port: "changeBudget", args: [WS, "m-camp-a", "600", USER] }]);
  assert.equal(result.proposal.status, "executed");
});

metaTest("APPLY RECOMMENDATION targets the ONE pending budget recommendation; two is ambiguous and refused", async () => {
  const w = world();
  const rec = (id: string) =>
    ({ _id: id, workspaceId: WS, campaignId: "m-camp-a", type: "budget_change", status: "pending", title: "Scale up", proposedChange: { kind: "daily_budget", fromMicros: 500_000_000, toMicros: 600_000_000, factor: 1.2 } }) as MetaRecommendationAttrs;
  w.recs.push(rec("rec-1"));
  const out = await propose(w, "apply the budget recommendation", { type: "meta_apply_budget_recommendation" });
  assert.equal(out.kind, "proposed");
  const result = await decide(w, w.proposals[0]._id);
  assert.ok(result.ok);
  assert.deepEqual(w.executes(), [{ port: "applyRecommendation", args: [WS, "m-camp-a", "rec-1", USER] }]);

  const w2 = world();
  w2.recs.push(rec("rec-1"), rec("rec-2"));
  const ambiguous = await propose(w2, "apply the budget recommendation", { type: "meta_apply_budget_recommendation" });
  assert.equal(ambiguous.kind, "refused");
  if (ambiguous.kind === "refused") assert.equal(ambiguous.code, "ambiguous_recommendation");
  assert.equal(w2.proposals.length, 0);
});

// ── failed delegation ───────────────────────────────────────────────────────

metaTest("a REFUSED or FAILED action is reported in its own words as `failed`, never as done", async () => {
  const w = world();
  w.ports.pause = async () => ({ ok: false, code: "account_mismatch", message: "This campaign does not belong to the ad account this workspace is connected to now, so nothing was sent to Meta.", httpStatus: 409 });
  await propose(w, "pause it", { type: "meta_pause_campaign" });
  const result = await decide(w, w.proposals[0]._id);
  assert.ok(result.ok);
  assert.equal(result.proposal.status, "failed");
  assert.match(result.messages[0].content, /^Not done\. This campaign does not belong/);
  assert.doesNotMatch(result.messages[0].content, /Done\. /);
  assert.equal(w.audits[0].outcome, "refused");
});

metaTest("an action that THROWS is `failed` with an honest 'can't say' message, and is not retried", async () => {
  const w = world();
  let n = 0;
  w.ports.resume = async () => {
    n += 1;
    throw new Error("boom — token abc");
  };
  await propose(w, "resume it", { type: "meta_resume_campaign" });
  const result = await decide(w, w.proposals[0]._id);
  assert.ok(result.ok);
  assert.equal(result.proposal.status, "failed");
  assert.match(result.messages[0].content, /can't say whether Meta received it/);
  assert.doesNotMatch(result.messages[0].content, /boom|token/, "the error text never reaches the user");
  const again = await decide(w, w.proposals[0]._id);
  assert.equal(again.ok, false);
  assert.equal(n, 1, "a failed proposal is never re-run");
});

// ── replay and duplicate confirmation ───────────────────────────────────────

metaTest("a REPLAYED confirmation is a 409 and runs nothing; two CONCURRENT confirmations run the action once", async () => {
  const w = world();
  await propose(w, "pause this campaign", { type: "meta_pause_campaign" });
  const id = w.proposals[0]._id;
  const [a, b] = await Promise.all([decide(w, id), decide(w, id)]);
  assert.equal([a, b].filter((r) => r.ok).length, 1);
  const loser = [a, b].find((r) => !r.ok)!;
  assert.equal(loser.ok, false);
  if (!loser.ok) assert.equal(loser.status, 409);
  const replay = await decide(w, id);
  assert.equal(replay.ok, false);
  if (!replay.ok) {
    assert.equal(replay.status, 409);
    assert.match(replay.message, /already carried out/);
  }
  assert.equal(w.executes().length, 1);
});

metaTest("CANCEL closes it; a later confirm is refused. A NEWER proposal supersedes the older one", async () => {
  const w = world();
  await propose(w, "pause it", { type: "meta_pause_campaign" });
  const first = w.proposals[0]._id;
  const cancelled = await decide(w, first, "cancel");
  assert.ok(cancelled.ok);
  assert.equal(cancelled.proposal.status, "cancelled");
  assert.equal((await decide(w, first)).ok, false);

  await propose(w, "pause it", { type: "meta_pause_campaign" });
  await propose(w, "set the daily budget to 600", { type: "meta_set_daily_budget", dailyBudget: "600" });
  assert.equal(w.proposals[1].status, "superseded");
  const old = await decide(w, w.proposals[1]._id);
  assert.equal(old.ok, false);
  assert.equal(w.executes().length, 0);
});

// ── stale and invalid targets ───────────────────────────────────────────────

metaTest("a STALE proposal — the target moved since it was proposed — is refused at confirmation; nothing runs", async () => {
  const w = world();
  await propose(w, "pause it", { type: "meta_pause_campaign" });
  w.campaigns[0].localStatus = "paused"; // e.g. paused from the stats page in between
  const result = await decide(w, w.proposals[0]._id);
  assert.ok(result.ok);
  assert.equal(result.proposal.status, "stale");
  assert.match(result.messages[0].content, /out of date, so nothing was sent to Meta/);
  assert.equal(w.executes().length, 0);

  const w2 = world();
  await propose(w2, "set the daily budget to 600", { type: "meta_set_daily_budget", dailyBudget: "600" });
  w2.adSets[0].budgetDailyMinorUnits = 55000;
  assert.equal((await decide(w2, w2.proposals[0]._id)).ok && w2.proposals[0].status, "stale");

  const w3 = world();
  await propose(w3, "pause it", { type: "meta_pause_campaign" });
  w3.campaigns.splice(0, 1); // the campaign is gone
  assert.equal((await decide(w3, w3.proposals[0]._id)).ok && w3.proposals[0].status, "stale");
  assert.equal(w2.executes().length + w3.executes().length, 0);
});

metaTest("an EXPIRED proposal is refused and closed; nothing runs", async () => {
  const w = world();
  await propose(w, "pause it", { type: "meta_pause_campaign" });
  const later = new Date(NOW.getTime() + PROPOSAL_TTL_MS + 1);
  const result = await decide(w, w.proposals[0]._id, "confirm", { now: later });
  assert.ok(result.ok);
  assert.equal(result.proposal.status, "expired");
  assert.equal(w.executes().length, 0);
});

metaTest("invalid requests are REFUSED before any proposal: removed, missing or narrower target, amount not typed, no change", async () => {
  const cases: { question: string; action: ModelAction; context?: AssistantContext; code: string; setup?: (w: ReturnType<typeof world>) => void }[] = [
    { question: "pause it", action: { type: "meta_pause_campaign" }, context: EMPTY_CONTEXT, code: "missing_target" },
    { question: "pause it", action: { type: "meta_pause_campaign" }, context: { ...META_CONTEXT, adSet: { id: "m-set-a", name: "Set" } }, code: "narrower_target" },
    { question: "pause it", action: { type: "meta_pause_campaign" }, code: "removed", setup: (w) => void (w.campaigns[0].localStatus = "removed") },
    { question: "pause it", action: { type: "meta_pause_campaign" }, code: "target_gone", setup: (w) => void w.campaigns.splice(0, 1) },
    // The model invented an amount the user never typed.
    { question: "increase the budget by 20%", action: { type: "meta_set_daily_budget", dailyBudget: "600" }, code: "amount_missing" },
    { question: "set the daily budget to 500", action: { type: "meta_set_daily_budget", dailyBudget: "500" }, code: "no_change" },
    { question: "set the daily budget to 0", action: { type: "meta_set_daily_budget", dailyBudget: "0" }, code: "invalid_amount" },
    { question: "pause it", action: { type: "meta_pause_campaign", dailyBudget: "600" }, code: "malformed" },
  ];
  for (const c of cases) {
    const w = world();
    c.setup?.(w);
    const out = await propose(w, c.question, c.action, c.context);
    assert.equal(out.kind, "refused", c.code);
    if (out.kind === "refused") {
      assert.equal(out.code, c.code);
      assert.match(out.content, /Nothing was changed|nothing to change/);
    }
    assert.equal(w.proposals.length, 0, `${c.code} persisted a proposal`);
  }
});

test("the model's type must match the USER'S words: 'pause it' can never become a resume", async () => {
  const w = world();
  const out = await propose(w, "pause it", { type: "meta_resume_campaign" });
  assert.equal(out.kind, "refused");
  if (out.kind === "refused") assert.equal(out.code, "intent_mismatch");
  const both = await propose(w, "pause or resume it", { type: "meta_pause_campaign" });
  assert.equal(both.kind, "refused");
  assert.equal((await propose(w, "pause it", "malformed")).kind, "refused");
  assert.equal(w.proposals.length, 0);
});

// ── unsupported actions ─────────────────────────────────────────────────────

test("an UNSUPPORTED action is refused with what IS possible; nothing is persisted or run", async () => {
  const w = world();
  const out = await propose(w, "delete this campaign", { type: "unsupported" });
  assert.equal(out.kind, "refused");
  if (out.kind === "refused") {
    assert.equal(out.code, "unsupported");
    assert.match(out.content, /pause or resume a Meta campaign/);
  }
  assert.equal(w.proposals.length + w.executes().length, 0);
});

// ── platform separation ─────────────────────────────────────────────────────

metaTest("PLATFORM SEPARATION: on a Google campaign every action is refused — no Meta read, no proposal, no call", async () => {
  for (const action of [{ type: "meta_pause_campaign" }, { type: "unsupported" }] as ModelAction[]) {
    const w = world();
    const out = await propose(w, "pause this campaign", action, GOOGLE_CONTEXT);
    assert.equal(out.kind, "refused");
    if (out.kind === "refused") {
      assert.equal(out.code, "platform_unsupported");
      assert.match(out.content, /can't change Google Ads campaigns/);
    }
    assert.equal(w.calls.filter((c) => c.port === "findCampaign").length, 0, "a Google context never reads a Meta row");
    assert.equal(w.proposals.length + w.executes().length, 0);
  }
});

// ── workspace isolation ─────────────────────────────────────────────────────

metaTest("WORKSPACE ISOLATION: another workspace's campaign is not a target, and another user or workspace cannot confirm", async () => {
  const w = world();
  // A context naming B's campaign (the resolver would already refuse it; the validator does too).
  const cross = await validateAction(w.ports, WS, { platform: "meta", campaignId: "m-camp-b", narrower: false }, { type: "meta_pause_campaign", dailyBudget: null }, "pause it");
  assert.equal(cross.ok, false);
  if (!cross.ok) assert.equal(cross.code, "target_gone");

  await propose(w, "pause it", { type: "meta_pause_campaign" });
  const id = w.proposals[0]._id;
  const otherWorkspace = await decide(w, id, "confirm", { workspaceId: OTHER_WS });
  const otherUser = await decide(w, id, "confirm", { userId: "user-2" });
  for (const r of [otherWorkspace, otherUser]) {
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.status, 404);
      assert.equal(r.proposal, null, "nothing about the proposal is revealed");
    }
  }
  assert.equal(w.proposals[0].status, "proposed");
  assert.equal(w.executes().length, 0);
});

// ── crash recovery ──────────────────────────────────────────────────────────

/** A confirmation that "crashed": claimed, then the process died before settling. */
async function crashMidAction(w: ReturnType<typeof world>, question = "pause it") {
  await propose(w, question, { type: "meta_pause_campaign" });
  const claimed = await w.ports.claimProposal(WS, { conversationId: CONV, proposalId: w.proposals[0]._id, userId: USER, now: NOW });
  assert.ok(claimed);
  return claimed._id;
}

metaTest("CRASH RECOVERY: a stuck `executing` proposal is closed as interrupted after the threshold — NEVER re-run", async () => {
  const w = world();
  const id = await crashMidAction(w);

  // Inside the threshold a live request may still be running: nothing is touched.
  const early = await decide(w, id, "confirm", { now: new Date(NOW.getTime() + STUCK_EXECUTION_MS - 1) });
  assert.equal(early.ok, false);
  if (!early.ok) assert.match(early.message, /already being carried out/);
  assert.equal(w.proposals[0].status, "executing");

  // Past it: recovered honestly, audited, one message — and the action never runs.
  const later = new Date(NOW.getTime() + STUCK_EXECUTION_MS);
  const result = await decide(w, id, "confirm", { now: later });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 409);
    assert.match(result.message, /can't say whether Meta received it/);
    assert.equal(result.proposal?.status, "failed");
  }
  assert.equal(w.proposals[0].result?.code, "interrupted");
  assert.equal(w.executes().length, 0, "a crashed action is never re-run");
  assert.deepEqual(w.audits.map((a) => [a.action, a.outcome, (a.detail as { code: string }).code]), [["platform.mutation", "failure", "interrupted"]]);
  assert.equal(w.messages.filter((m) => /interrupted/.test(m.content)).length, 1);

  // Recovery is idempotent: running it again recovers nothing and writes nothing.
  assert.deepEqual(await recoverInterruptedProposals(w.ports, WS, CONV, new Date(later.getTime() + 60_000)), []);
  assert.equal(w.audits.length, 1);
});

metaTest("CRASH RECOVERY is scoped to THIS workspace's conversation, and never touches an open or settled proposal", async () => {
  const w = world();
  const id = await crashMidAction(w);
  const later = new Date(NOW.getTime() + STUCK_EXECUTION_MS + 1);
  assert.deepEqual(await recoverInterruptedProposals(w.ports, OTHER_WS, CONV, later), []);
  assert.deepEqual(await recoverInterruptedProposals(w.ports, WS, "conv-other", later), []);
  assert.equal(w.proposals.find((p) => p._id === id)?.status, "executing");

  const w2 = world();
  await propose(w2, "pause it", { type: "meta_pause_campaign" });
  assert.deepEqual(await recoverInterruptedProposals(w2.ports, WS, CONV, later), [], "an unconfirmed proposal is not 'stuck'");
  assert.equal(w2.proposals[0].status, "proposed");
});

metaTest("a REAL result arriving after recovery still wins over 'interrupted' (the truth replaces the stand-in)", async () => {
  const w = world();
  await propose(w, "pause it", { type: "meta_pause_campaign" });
  const id = w.proposals[0]._id;
  // The action is slow: while it runs, a recovery pass (past the threshold) marks it interrupted.
  w.ports.pause = async () => {
    await recoverInterruptedProposals(w.ports, WS, CONV, new Date(NOW.getTime() + STUCK_EXECUTION_MS + 1));
    w.campaigns[0].localStatus = "paused";
    return { ok: true, status: "paused", changed: true, message: "Paused on Meta. The campaign has stopped delivering." };
  };
  const result = await decide(w, id);
  assert.ok(result.ok);
  assert.equal(w.proposals[0].status, "executed");
  assert.equal(w.proposals[0].result?.verified, true);
});

// ── the delegation boundary, statically ─────────────────────────────────────

const ROOT = join(import.meta.dirname, "..", "..", "..");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

test("ONE assistant module value-imports the Meta action services; nothing imports a Google mutation or launch", () => {
  const sources = [
    ...walk(join(ROOT, "lib/assistant")),
    // Phase 9: re-pointed — the SaaS `app/api/workspaces/[id]/assistant` routes are `app/api/assistant` (S3).
    ...walk(join(ROOT, "app/api/assistant")),
    ...walk(join(ROOT, "components/assistant")),
  ].filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".test.ts"));
  const valueImports = (f: string) =>
    [...readSourceText(f).matchAll(/^import\s+(?!type\b)[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]);

  const actionServices = /meta-ads\/(campaign-controls|budget-controls|recommendation-apply)$/;
  const importers = sources.filter((f) => valueImports(f).some((s) => actionServices.test(s))).map((f) => repoRel(ROOT, f));
  assert.deepEqual(importers, ["lib/assistant/actions/ports.ts"]);

  // Whole module names: Phase 2's read-only `launch-status` / `launch-readiness` readers are allowed.
  const forbidden = /(google-ads\/(launch|reconcile|api)$|meta-ads\/(launch|api|carousel-launch|graph)$|lib\/queue|\/queue\/|credentials)/;
  const offenders = sources.filter((f) => valueImports(f).some((s) => forbidden.test(s))).map((f) => repoRel(ROOT, f));
  assert.deepEqual(offenders, []);

  // The knowledge and answer layers stay read-only: they import no action module at all.
  const readOnly = sources.filter((f) => /lib\/assistant\/(knowledge|answer)\//.test(f));
  for (const f of readOnly) {
    assert.ok(!valueImports(f).some((s) => /actions\/|campaign-controls|budget-controls|recommendation-apply/.test(s)), repoRel(ROOT, f));
  }
});
