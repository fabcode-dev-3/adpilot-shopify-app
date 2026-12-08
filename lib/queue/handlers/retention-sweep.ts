import { purgeJobRunsForWorkspace } from "../../db/repo/job-runs";
import { purgeUsageForWorkspace } from "../../db/repo/usage";
import { purgeReportsForWorkspace } from "../../db/repo/reports";
import { purgeMetaInsightsForWorkspace } from "../../db/repo/meta-insights";
import { purgeSettledMetaRecommendations } from "../../db/repo/meta-recommendations";
import { purgeOptimizerRunsForWorkspace } from "../../db/repo/optimizer";
import { purgeChangeLogForWorkspace } from "../../db/repo/campaigns";
import { pruneStoreCrawlsForWorkspace } from "../../db/repo/store";
import { purgeAssistantDataForWorkspace } from "../../db/repo/assistant";
import { daysAgo, monthsAgo, findRule } from "../retention";
import type { JobHandler } from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// Enforce the retention windows for ONE Workspace.
//
// IT SWEEPS ONLY COLLECTIONS THAT EXIST. The §3.5.4 windows for
// `campaign_reports`, `optimizer_logs`, `optimizer_decision_logs`,
// `campaign_recommendations`, `campaign_change_logs` and `store_crawls` are
// registered in lib/queue/retention.ts with `present: false`, because those
// collections arrive in Step 5. Sweeping them now would report "0 removed" for
// a collection that does not exist, which is a FABRICATED ALL-CLEAR — the same
// class of error as reading a failed API call as "this account has no
// conversions". A test asserts every `present` rule has a sweep here, so the
// Step-5 collection that ships without one fails the build.
//
// THE CUTOFFS COME FROM THE POLICY TABLE, not from literals here. A window
// edited in one place and not the other is exactly the drift the table exists
// to prevent, so this file asks the table and would throw if a rule vanished.
//
// AUDITED, because a deletion is precisely what an audit log is for. Counts
// only — never a document, never an id.
// ─────────────────────────────────────────────────────────────────────────────

function requireRule(collection: string) {
  const rule = findRule(collection);
  if (!rule) {
    // Loud rather than a silent skip: a missing rule means the policy table and
    // this sweep have diverged, and the wrong outcome is quietly retaining data.
    throw new Error(
      `No retention rule is registered for "${collection}" — see lib/queue/retention.ts.`,
    );
  }
  return rule;
}

export const retentionSweepHandler: JobHandler<"retention.sweep"> = async (ctx) => {
  const workspaceId = ctx.payload.workspaceId;
  const removed: Record<string, number> = {};

  const jobRuns = requireRule("job_runs");
  if (jobRuns.window.kind !== "days") throw new Error("job_runs retention must be a day window.");
  removed.job_runs = await purgeJobRunsForWorkspace(
    workspaceId,
    daysAgo(ctx.now, jobRuns.window.days),
  );

  const usage = requireRule("workspace_usage");
  if (usage.window.kind !== "months") {
    throw new Error("workspace_usage retention must be a month window.");
  }
  removed.workspace_usage = await purgeUsageForWorkspace(
    workspaceId,
    monthsAgo(ctx.now, usage.window.months),
  );

  // ── Step 5's collections, now that they exist ───────────────────────────
  //
  // Both windows come from the POLICY TABLE, not from literals here — a window
  // edited in one place and not the other is exactly the drift the table exists
  // to prevent. `campaign_reports` also carries a Mongo TTL index as a floor;
  // this sweep is the calendar-exact enforcement of D2's 13 months.
  const reports = requireRule("campaign_reports");
  if (reports.window.kind !== "months") {
    throw new Error("campaign_reports retention must be a month window.");
  }
  removed.campaign_reports = await purgeReportsForWorkspace(
    workspaceId,
    monthsAgo(ctx.now, reports.window.months),
  );

  // Meta Stats: saved insights, on their own rule's window.
  const metaInsights = requireRule("meta_insights");
  if (metaInsights.window.kind !== "months") {
    throw new Error("meta_insights retention must be a month window.");
  }
  removed.meta_insights = await purgeMetaInsightsForWorkspace(
    workspaceId,
    monthsAgo(ctx.now, metaInsights.window.months),
  );

  // AI assistant: each collection on its OWN rule's window — messages by when
  // they were written, conversations by their last activity.
  const assistantConversations = requireRule("assistant_conversations");
  const assistantMessages = requireRule("assistant_messages");
  if (assistantConversations.window.kind !== "months" || assistantMessages.window.kind !== "months") {
    throw new Error("assistant retention must be a month window.");
  }
  const assistant = await purgeAssistantDataForWorkspace(workspaceId, {
    messagesBefore: monthsAgo(ctx.now, assistantMessages.window.months),
    conversationsBefore: monthsAgo(ctx.now, assistantConversations.window.months),
    now: ctx.now,
  });
  removed.assistant_messages = assistant.messages;
  removed.assistant_conversations = assistant.conversations;
  // Phase 4 proposals: on the messages' window (the policy table's own row
  // `assistant_action_proposals` states the same 13 months; retention.test pins it).
  removed.assistant_action_proposals = assistant.proposals;
  // Phase B+: transient live figures in answers, replaced after their short window (rows kept).
  removed.assistant_transient_answers_redacted = assistant.transientRedacted;

  const metaRecs = requireRule("meta_recommendations");
  if (metaRecs.window.kind !== "days") {
    throw new Error("meta_recommendations retention must be a day window.");
  }
  removed.meta_recommendations = await purgeSettledMetaRecommendations(
    workspaceId,
    new Date(ctx.now.getTime() - metaRecs.window.days * 24 * 60 * 60 * 1000),
  );

  // The runs that EXPLAIN those reports, on the same window and for the reason
  // the rule states: a conclusion outliving the figures it was computed from is
  // a conclusion with no recoverable basis.
  const optimizerLogs = requireRule("optimizer_logs");
  if (optimizerLogs.window.kind !== "months") {
    throw new Error("optimizer_logs retention must be a month window.");
  }
  removed.optimizer_logs = await purgeOptimizerRunsForWorkspace(
    workspaceId,
    monthsAgo(ctx.now, optimizerLogs.window.months),
  );

  const changeLog = requireRule("campaign_change_logs");
  if (changeLog.window.kind !== "months") {
    throw new Error("campaign_change_logs retention must be a month window.");
  }
  removed.campaign_change_logs = await purgeChangeLogForWorkspace(
    workspaceId,
    monthsAgo(ctx.now, changeLog.window.months),
  );

  // ── Step 5 (store knowledge) ────────────────────────────────────────────
  //
  // THE ONE PRUNE-TO-LATEST RULE, and it is by COUNT rather than by age for the
  // reason §3.5.4 states: "a Workspace that has not been crawled in two years
  // still needs its most recent crawl." An age sweep here would delete exactly
  // the row a dormant business depends on, and `isCompleteActiveCrawl` would
  // then correctly read the dangling pointer as "no store knowledge" — silently
  // un-configuring a working Workspace. `pruneStoreCrawlsForWorkspace` also
  // excludes the ACTIVE row explicitly, because a run of failed recrawls can
  // push it out of the keep window.
  const storeCrawls = requireRule("store_crawls");
  if (storeCrawls.window.kind !== "latest") {
    throw new Error("store_crawls retention must be a keep-count window.");
  }
  removed.store_crawls = await pruneStoreCrawlsForWorkspace(
    workspaceId,
    storeCrawls.window.keep,
  );

  return {
    ok: true,
    detail: {
      removed,
      // Named so the audit row records WHICH windows were enforced on this run,
      // rather than only that a sweep happened. When Step 5 adds collections
      // this list grows and the history shows when.
      sweptCollections: Object.keys(removed),
      trigger: ctx.payload.trigger,
    },
  };
};
