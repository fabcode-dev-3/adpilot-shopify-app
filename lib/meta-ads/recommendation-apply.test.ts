import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { applyMetaRecommendation, isActionableRecommendation, proposalAmount, type ApplyPorts } from "./recommendation-apply";
import type { BudgetResult } from "./budget-controls";

// ─────────────────────────────────────────────────────────────────────────────
// APPLYING A RECOMMENDATION — only through the real Phase 3B budget path, and
// `applied` only after it succeeded.
// ─────────────────────────────────────────────────────────────────────────────

const BUDGET_REC = {
  _id: "rec-1",
  status: "pending",
  type: "budget_change",
  rule: "scale_up",
  currencyCode: "INR",
  proposedChange: { kind: "daily_budget", fromMicros: 200_000_000, toMicros: 230_000_000, factor: 1.15 },
};
const CAMPAIGN = { _id: "camp-1", currencyCode: "INR", budgetDailyMinorUnits: 20000 };

function harness(opts: { rec?: Record<string, unknown> | null; claimFails?: boolean; budget?: BudgetResult; savedMinor?: number } = {}) {
  const log: string[] = [];
  const settled: Record<string, unknown>[] = [];
  const rec = opts.rec === undefined ? BUDGET_REC : opts.rec;
  const ports: ApplyPorts = {
    now: () => new Date("2026-09-24T10:00:00Z"),
    findRecommendation: async (ws, campaignId, id) =>
      ws === "ws-a" && campaignId === "camp-1" && id === "rec-1" ? (rec as never) : null,
    findCampaign: async () => ({ ...CAMPAIGN, budgetDailyMinorUnits: opts.savedMinor ?? 20000 }) as never,
    claim: async () => {
      log.push("claim");
      return opts.claimFails ? null : ({ ...rec, status: "applying" } as never);
    },
    settle: async (_ws, input) => {
      log.push(`settle:${input.outcome}`);
      settled.push(input as unknown as Record<string, unknown>);
      return { status: input.outcome } as never;
    },
    changeBudget: async (_ws, _id, amount, _u, recommendationId) => {
      log.push(`budget:${amount}:${recommendationId}`);
      return (
        opts.budget ?? {
          ok: true,
          changed: true,
          fromMinorUnits: 20000,
          toMinorUnits: 23000,
          currencyCode: "INR",
          message: "Daily budget changed on Meta from 200.00 INR to 230.00 INR.",
        }
      );
    },
  };
  return { ports, log, settled };
}

test("SUCCESS: claim → the REAL budget path → only then `applied`, with the action's own result", () => {
  return (async () => {
    const { ports, log, settled } = harness();
    const result = await applyMetaRecommendation("ws-a", "camp-1", "rec-1", "u1", ports);
    assert.equal(result.ok && result.status, "applied");
    assert.deepEqual(log, ["claim", "budget:230.00:rec-1", "settle:applied"]);
    assert.equal((settled[0].result as Record<string, unknown>).toMinorUnits, 23000);
  })();
});

test("META FAILURE: the recommendation becomes `failed` with Meta's reason — never `applied`", () => {
  return (async () => {
    const { ports, log, settled } = harness({
      budget: { ok: false, code: "permission_denied", message: "Meta refused. The budget was not changed.", httpStatus: 502 },
    });
    const result = await applyMetaRecommendation("ws-a", "camp-1", "rec-1", "u1", ports);
    assert.equal(result.ok, false);
    assert.deepEqual(log, ["claim", "budget:230.00:rec-1", "settle:failed"]);
    assert.deepEqual(settled[0].error, { code: "permission_denied", message: "Meta refused. The budget was not changed." });
  })();
});

test("DRIFT from the budget path (live ≠ saved) is a failure; a held lock is NOT — it goes back to pending", () => {
  return (async () => {
    const drift = harness({ budget: { ok: false, code: "budget_drift", message: "changed in Ads Manager", httpStatus: 409 } });
    await applyMetaRecommendation("ws-a", "camp-1", "rec-1", "u1", drift.ports);
    assert.deepEqual(drift.log.at(-1), "settle:failed");
    const locked = harness({ budget: { ok: false, code: "action_in_progress", message: "busy", httpStatus: 409 } });
    const r = await applyMetaRecommendation("ws-a", "camp-1", "rec-1", "u1", locked.ports);
    assert.equal(!r.ok && r.status, "pending");
    assert.deepEqual(locked.log.at(-1), "settle:pending");
  })();
});

test("EXPECTED VALUE: a budget changed since the recommendation was made → failed, the action never runs", () => {
  return (async () => {
    const { ports, log } = harness({ savedMinor: 25000 });
    const result = await applyMetaRecommendation("ws-a", "camp-1", "rec-1", "u1", ports);
    assert.equal(!result.ok && result.code, "recommendation_out_of_date");
    assert.ok(!log.some((l) => l.startsWith("budget:")));
    assert.deepEqual(log, ["claim", "settle:failed"]);
  })();
});

test("CONCURRENT / ALREADY DECIDED: a failed claim is a 409 and nothing runs", () => {
  return (async () => {
    for (const status of ["pending", "applied", "dismissed", "applying"]) {
      const { ports, log } = harness({ claimFails: true, rec: { ...BUDGET_REC, status } });
      const result = await applyMetaRecommendation("ws-a", "camp-1", "rec-1", "u1", ports);
      assert.equal(!result.ok && result.httpStatus, 409, status);
      assert.deepEqual(log, ["claim"], status);
    }
  })();
});

test("WORKSPACE ISOLATION: another workspace's recommendation is not found, and nothing is claimed", () => {
  return (async () => {
    const { ports, log } = harness();
    const result = await applyMetaRecommendation("ws-b", "camp-1", "rec-1", "u1", ports);
    assert.equal(!result.ok && result.httpStatus, 404);
    assert.deepEqual(log, []);
  })();
});

test("NON-ACTIONABLE TYPES stay advisory: refused, never claimed, never marked applied", () => {
  return (async () => {
    for (const type of ["copy_update", "audience_review", "conversion_health"]) {
      const { ports, log } = harness({ rec: { ...BUDGET_REC, type, proposedChange: null } });
      const result = await applyMetaRecommendation("ws-a", "camp-1", "rec-1", "u1", ports);
      assert.equal(!result.ok && result.code, "not_actionable", type);
      assert.deepEqual(log, [], type);
    }
    assert.equal(isActionableRecommendation({ type: "budget_change", proposedChange: null } as never), false);
  })();
});

test("the proposal is converted to whole minor units by the currency's exponent", () => {
  assert.equal(proposalAmount(230_000_000, "INR"), "230.00");
  assert.equal(proposalAmount(199_329_500, "INR"), "199.33");
  assert.equal(proposalAmount(1_725_000_000, "JPY"), "1725");
});

// ── the wiring ─────────────────────────────────────────────────────────────

const read = (rel: string) => readFileSync(join(import.meta.dirname, "..", "..", rel), "utf8");

test("NO DUPLICATED BUDGET LOGIC: apply calls the Phase 3B path and never writes Meta itself", () => {
  const code = read("lib/meta-ads/recommendation-apply.ts");
  assert.match(code, /changeMetaCampaignBudget\(/);
  assert.doesNotMatch(code, /setMetaAdSetDailyBudget|readMetaAdSetBudget|callMetaGraph|META_MAX_BUDGET_STEP_RATIO/);
});

test("THE ROUTE: apply goes through applyMetaRecommendation; approving a budget recommendation is refused", () => {
  // Phase 8: re-pointed to app/api/meta-campaigns/… (S3).
  const route = read("app/api/meta-campaigns/[campaignId]/recommendations/[recommendationId]/route.ts");
  assert.match(route, /applyMetaRecommendation\(workspace\._id, campaign\._id, recommendationId, userId\)/);
  assert.match(route, /isActionableRecommendation\(existing\)/);
  assert.match(route, /Use Apply, or Dismiss it/);
});
