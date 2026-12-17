import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  RETENTION_POLICY,
  executableRules,
  planRetentionSweep,
  findRule,
  monthsAgo,
  daysAgo,
} from "./retention";

const NOW = new Date("2026-09-07T12:00:00.000Z");
const REPO_ROOT = join(import.meta.dirname, "..", "..");

// ─────────────────────────────────────────────────────────────────────────────
// THE SPEC'S NUMBERS, ASSERTED. A table in a markdown file is not a mechanism.
// ─────────────────────────────────────────────────────────────────────────────

test("EVERY §3.5.4 WINDOW IS EXACTLY THE NUMBER THE SPEC STATES", () => {
  // Written out literally rather than looped, so this test is readable as the
  // spec's own table and a changed number is visible in the diff.
  const expected: [string, string, number][] = [
    ["campaign_reports", "months", 13],
    ["optimizer_logs", "months", 13],
    ["optimizer_decision_logs", "months", 13],
    ["campaign_recommendations", "days", 90],
    ["campaign_change_logs", "months", 24],
    ["audit_logs", "months", 24],
    ["store_crawls", "latest", 3],
    ["oauth_flow_states", "minutes", 10],
    // Phase 4 (AutoAds AI for Shopify): the SaaS D11 7-day soft-delete row became the S5
    // uninstall backstop — 25 days, inside Shopify's 30-day erasure limit.
    ["workspaces (uninstalled)", "days", 25],
  ];

  for (const [collection, kind, value] of expected) {
    const rule = findRule(collection);
    assert.ok(rule, `no retention rule for "${collection}"`);
    assert.equal(rule.window.kind, kind, `${collection} window kind`);
    const actual =
      rule.window.kind === "months"
        ? rule.window.months
        : rule.window.kind === "days"
          ? rule.window.days
          : rule.window.kind === "minutes"
            ? rule.window.minutes
            : rule.window.kind === "latest"
              ? rule.window.keep
              : -1;
    assert.equal(actual, value, `${collection} should be ${value} ${kind}`);
  }
});

test("the feed snapshot is 'until the next fetch', not an age window", () => {
  const rule = findRule("pipelines.shoppingFeedSnapshot");
  assert.ok(rule);
  assert.equal(rule.window.kind, "event");
  assert.equal(rule.mechanism, "overwrite_on_fetch");
});

test("RAW SEARCH TERMS ARE RETAINED FOR NOTHING, AS A CHECKED ABSENCE", () => {
  // Decision D8, blocked on register item V4. The row exists precisely so that
  // "we don't store those" is asserted rather than assumed — the strongest
  // retention mechanism there is, and the easiest to lose by accident.
  const rule = findRule("raw search terms");
  assert.ok(rule, "the never-written rule must be registered");
  assert.equal(rule.mechanism, "never_written");
  assert.equal(rule.present, false);
});

test("NO RULE HAS AN UNSET WINDOW — §2.1: 'do not leave one unset'", () => {
  for (const rule of RETENTION_POLICY) {
    assert.ok(rule.window, `${rule.collection} has no window`);
    assert.ok(rule.mechanism, `${rule.collection} has no mechanism`);
    assert.ok(rule.reason.length > 20, `${rule.collection}'s reason is not stated`);
    assert.ok(rule.source, `${rule.collection} does not say where its number comes from`);

    if (rule.window.kind === "months") assert.ok(rule.window.months > 0);
    if (rule.window.kind === "days") assert.ok(rule.window.days > 0);
    if (rule.window.kind === "minutes") assert.ok(rule.window.minutes > 0);
    if (rule.window.kind === "latest") assert.ok(rule.window.keep > 0);
    if (rule.window.kind === "event") assert.ok(rule.window.description.length > 5);
  }
});

test("no two rules cover the same collection", () => {
  const seen = new Set<string>();
  for (const rule of RETENTION_POLICY) {
    assert.equal(seen.has(rule.collection), false, `"${rule.collection}" is registered twice`);
    seen.add(rule.collection);
  }
});

test("a rule that is NOT from the spec says so", () => {
  // `job_runs` and `workspace_usage` are this project's own operational data.
  // They must never be mistakable for a §3.5.4 policy row.
  for (const collection of ["job_runs", "workspace_usage"]) {
    const rule = findRule(collection);
    assert.ok(rule);
    assert.equal(rule.source, "step-4", `${collection} must be marked as a Step-4 row`);
    assert.match(rule.reason, /not a §3\.5\.4 row|our own/i);
  }
});

test("AI ASSISTANT: conversations and messages are 13 months, swept per workspace — the reports' window", () => {
  const reports = findRule("campaign_reports");
  for (const collection of ["assistant_conversations", "assistant_messages", "assistant_action_proposals"]) {
    const rule = findRule(collection);
    assert.ok(rule, `no retention rule for "${collection}"`);
    assert.deepEqual(rule.window, { kind: "months", months: 13 });
    assert.deepEqual(rule.window, reports?.window, `${collection} must match the existing 13-month policy`);
    assert.equal(rule.mechanism, "age_sweep");
    assert.equal(rule.present, true);
    assert.equal(rule.workspaceScoped, true, "a tenant's sweep must never reach another tenant's conversations");
    assert.ok(executableRules().some((r) => r.collection === collection), `${collection} is not executable`);
    assert.match(rule.reason, /not a §3\.5\.4 row/i);
  }
});

test("AI ASSISTANT: the sweep asks the POLICY TABLE for both cutoffs, and deletion stays immediate", () => {
  const handler = readFileSync(join(REPO_ROOT, "lib/queue/handlers/retention-sweep.ts"), "utf8");
  assert.match(handler, /requireRule\("assistant_conversations"\)/);
  assert.match(handler, /requireRule\("assistant_messages"\)/);
  assert.match(handler, /purgeAssistantDataForWorkspace\(workspaceId,/);
  // Workspace deletion is NOT age-gated: the cascade still removes everything at once.
  const cascade = readFileSync(join(REPO_ROOT, "lib/db/cascade.ts"), "utf8");
  assert.match(cascade, /deleteAssistantDataForWorkspace\(workspaceId\)/);
});

// ── honesty about what is enforced today ────────────────────────────────────

test("A COLLECTION THAT DOES NOT EXIST IS NOT SWEPT — no fabricated all-clear", () => {
  // Sweeping a nonexistent collection would report "0 removed", which reads as
  // "checked and clean". That is the same class of error as reading a failed
  // API call as "this account has no conversions".
  const notPresent = RETENTION_POLICY.filter((rule) => !rule.present).map((r) => r.collection);
  const executable = executableRules().map((r) => r.collection);

  for (const collection of notPresent) {
    assert.equal(
      executable.includes(collection),
      false,
      `"${collection}" does not exist yet but is in the executable set`,
    );
  }

  // The collections Step 5 has NOT yet built stay registered and NOT
  // executable — so the numbers are recorded before the schema, which is the
  // order §2.1 asks for. `campaign_reports` and `campaign_change_logs` flipped
  // to `present: true` in Step 5 and are asserted as swept by the test below.
  // `store_crawls` flipped to `present: true` in Step 5 (store knowledge),
  // alongside the prune that executes it — asserted by the test below.
  // `optimizer_logs` flipped to `present: true` with the Stats optimizer,
  // alongside `purgeOptimizerRunsForWorkspace` — also asserted below.
  for (const collection of [
    "optimizer_decision_logs",
    "campaign_recommendations",
  ]) {
    const rule = findRule(collection);
    assert.ok(rule, `${collection} must be registered now`);
    assert.equal(rule.present, false, `${collection} does not exist yet`);
  }
});

test("EVERY `present` AGE-SWEEP RULE HAS AN EXECUTABLE SWEEP TODAY", () => {
  // The property that makes this table load-bearing rather than decorative: a
  // Step-5 collection that ships without a sweep fails this test rather than
  // being discovered thirteen months later when nothing has ever been pruned.
  //
  // The sweeps live in the retention handler and the cron route, so this is a
  // source scan — the only way to assert "somewhere calls a purge for this".
  const sources = [
    readFileSync(join(REPO_ROOT, "lib/queue/handlers/retention-sweep.ts"), "utf8"),
    readFileSync(join(REPO_ROOT, "app/api/cron/retention/route.ts"), "utf8"),
    readFileSync(join(REPO_ROOT, "lib/db/repo/job-runs.ts"), "utf8"),
    readFileSync(join(REPO_ROOT, "lib/db/repo/usage.ts"), "utf8"),
    readFileSync(join(REPO_ROOT, "lib/db/repo/audit.ts"), "utf8"),
    readFileSync(join(REPO_ROOT, "lib/db/repo/oauth-flows.ts"), "utf8"),
    readFileSync(join(REPO_ROOT, "lib/db/repo/reports.ts"), "utf8"),
    readFileSync(join(REPO_ROOT, "lib/db/repo/campaigns.ts"), "utf8"),
    readFileSync(join(REPO_ROOT, "lib/db/repo/store.ts"), "utf8"),
    readFileSync(join(REPO_ROOT, "lib/db/repo/optimizer.ts"), "utf8"),
    readFileSync(join(REPO_ROOT, "lib/db/repo/meta-insights.ts"), "utf8"),
    readFileSync(join(REPO_ROOT, "lib/db/repo/meta-recommendations.ts"), "utf8"),
    readFileSync(join(REPO_ROOT, "lib/db/repo/assistant.ts"), "utf8"),
  ].join("\n");

  const expectSwept: Record<string, RegExp> = {
    job_runs: /purgeJobRunsForWorkspace/,
    workspace_usage: /purgeUsageForWorkspace|purgeApplicationUsage/,
    audit_logs: /purgeAuditLogsBefore/,
    // oauth_flow_states (Phase 6, S7): TTL index + the cron's backstop purge.
    oauth_flow_states: /purgeExpiredOAuthFlows/,
    // password_reset_tokens: not ported (S13).
    // Step 5.
    campaign_reports: /purgeReportsForWorkspace/,
    campaign_change_logs: /purgeChangeLogForWorkspace/,
    // The Stats optimizer's run history, on the same 13-month window as the
    // reports it explains.
    optimizer_logs: /purgeOptimizerRunsForWorkspace/,
    // Meta Stats: the 13-month sweep of saved insights.
    meta_insights: /purgeMetaInsightsForWorkspace/,
    meta_recommendations: /purgeSettledMetaRecommendations/,
    // AI assistant: one purge, each collection on its own rule's cutoff.
    assistant_conversations: /purgeAssistantDataForWorkspace/,
    assistant_messages: /purgeAssistantDataForWorkspace/,
    assistant_action_proposals: /AssistantActionProposal\.deleteMany\(\{ workspaceId, createdAt/,
    // Step 5. NOT a purge-by-age: the window is a keep-count, so the sweep is a
    // prune that resolves the survivors AND the active pointer before deleting.
    store_crawls: /pruneStoreCrawlsForWorkspace/,
    // Not a purge: the 25-day backstop is enforced by ENUMERATING uninstalled
    // shops and fanning out `shop.redact` jobs, because the work is a full
    // erasure per shop and not a delete-by-age. Named here so it is covered by
    // the same completeness check rather than exempted from it.
    "workspaces (uninstalled)": /listUninstalledBefore/,
  };

  for (const rule of executableRules()) {
    const pattern = expectSwept[rule.collection];
    assert.ok(
      pattern,
      `"${rule.collection}" is an executable rule with no expected sweep named in this test`,
    );
    assert.match(sources, pattern, `"${rule.collection}" has no sweep implementation`);
  }

  // The 25-day erasure backstop is enforced by the cron's fan-out, not a purge.
  assert.match(sources, /listUninstalledBefore/, "the 25-day erasure backstop enumeration is missing");
  assert.match(sources, /"shop\.redact"/, "the backstop does not enqueue shop.redact");
});

// ── the arithmetic ──────────────────────────────────────────────────────────

test("cutoffs are in the past, ordered by window length", () => {
  const plan = planRetentionSweep(NOW);
  assert.ok(plan.length > 0);

  for (const entry of plan) {
    if (entry.cutoff) {
      assert.ok(entry.cutoff.getTime() < NOW.getTime(), `${entry.collection} cutoff is not past`);
    }
  }

  const auditCutoff = plan.find((e) => e.collection === "audit_logs")?.cutoff;
  const jobRunsCutoff = plan.find((e) => e.collection === "job_runs")?.cutoff;
  assert.ok(auditCutoff && jobRunsCutoff);
  assert.ok(
    auditCutoff.getTime() < jobRunsCutoff.getTime(),
    "a 24-month cutoff must be older than a 30-day one",
  );
});

test("13 months back lands in the previous year — the year-on-year window (D2)", () => {
  // D2's stated purpose: "covers year-on-year comparison and nothing beyond
  // it." A 13-month cutoff must therefore be more than 12 months back.
  const cutoff = monthsAgo(NOW, 13);
  assert.equal(cutoff.getUTCFullYear(), 2025);
  assert.equal(cutoff.getUTCMonth(), 7, "August 2025");

  const twelve = monthsAgo(NOW, 12);
  assert.ok(cutoff.getTime() < twelve.getTime(), "13 months must be older than 12");
});

test("day arithmetic is exact", () => {
  assert.equal(daysAgo(NOW, 7).toISOString(), "2026-08-31T12:00:00.000Z");
  assert.equal(daysAgo(NOW, 90).toISOString(), "2026-06-09T12:00:00.000Z");
  assert.equal(daysAgo(NOW, 30).toISOString(), "2026-08-08T12:00:00.000Z");
});

test("a prune-to-latest rule carries a keep count and no cutoff", () => {
  const rule = findRule("store_crawls");
  assert.ok(rule);
  assert.equal(rule.mechanism, "prune_to_latest");
  assert.equal(rule.window.kind === "latest" && rule.window.keep, 3);
});

test("findRule returns undefined for an unknown collection rather than guessing", () => {
  assert.equal(findRule("collection_that_does_not_exist"), undefined);
});
