import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { changeMetaCampaignBudget, parseBudgetAmount, type BudgetPorts } from "./budget-controls";

// ─────────────────────────────────────────────────────────────────────────────
// MANUAL META BUDGET CHANGES — live read, drift, cap, D48 conversion, Meta first.
// ─────────────────────────────────────────────────────────────────────────────

const CAMPAIGN = { _id: "camp-1", metaPipelineId: "mp-1", metaCampaignId: "100", currencyCode: "INR" };
const AD_SET = { _id: "as-1", metaAdSetId: "200", budgetDailyMinorUnits: 20000 };

interface Opts {
  liveMinor?: number | null;
  liveAccount?: string;
  liveCampaign?: string;
  accountCurrency?: string;
  readFails?: boolean;
  writeFails?: boolean;
  locked?: boolean;
  currency?: string;
}

function harness(opts: Opts = {}) {
  const log: string[] = [];
  const changes: Record<string, unknown>[] = [];
  const fail = (code: string) => ({
    ok: false as const,
    code: "http" as const,
    message: "Meta refused.",
    classified: { code: code as "permission_denied", message: "Meta refused.", requiresReconnect: false, retryable: false },
  });
  const campaign = { ...CAMPAIGN, currencyCode: opts.currency ?? "INR" };
  const ports: BudgetPorts = {
    now: () => new Date("2026-09-24T10:00:00Z"),
    findCampaign: async (ws, id) => (ws === "ws-a" && id === "camp-1" ? (campaign as never) : null),
    findConnection: async () => ({ accessTokenEnc: { v: 1 }, adAccountId: "act_1703782414102306" }) as never,
    findPipeline: async () => ({ stage: "launched" }) as never,
    findAdSet: async () => AD_SET as never,
    readAccount: async () => {
      log.push("meta:account");
      return { ok: true, value: { id: "act_1", accountId: "1", name: null, currencyCode: opts.accountCurrency ?? campaign.currencyCode, timeZone: "Asia/Kolkata", status: 1, disableReason: 0, business: null } };
    },
    readBudget: async () => {
      log.push("meta:read-budget");
      if (opts.readFails) return fail("network");
      return {
        ok: true,
        value: {
          dailyBudgetMinorUnits: opts.liveMinor === undefined ? 20000 : opts.liveMinor,
          accountId: opts.liveAccount ?? "1703782414102306",
          campaignId: opts.liveCampaign ?? "100",
        },
      };
    },
    setBudget: async ({ metaAdSetId, minorUnits }) => {
      log.push(`meta:set:${metaAdSetId}:${minorUnits}`);
      return opts.writeFails ? fail("permission_denied") : { ok: true, value: { success: true } };
    },
    recordBudget: async (_ws, input) => {
      log.push(`local:budget:${input.minorUnits}`);
    },
    recordChange: async (_ws, entry) => {
      changes.push(entry as unknown as Record<string, unknown>);
    },
    acquireLock: async (_ws, _id, action) => {
      log.push(`lock:${action}`);
      return opts.locked ? null : "t1";
    },
    releaseLock: async () => {
      log.push("unlock");
    },
  };
  return { ports, log, changes };
}

// ── conversion ─────────────────────────────────────────────────────────────

test("CURRENCY-AWARE CONVERSION (D48): INR ×100, JPY ×1, KWD ×1000 — never rounded", () => {
  assert.deepEqual(parseBudgetAmount("250.50", "INR"), { ok: true, minorUnits: 25050 });
  assert.deepEqual(parseBudgetAmount("1500", "JPY"), { ok: true, minorUnits: 1500 });
  assert.deepEqual(parseBudgetAmount("12.345", "KWD"), { ok: true, minorUnits: 12345 });
  assert.equal(parseBudgetAmount("10.5", "JPY").ok, false, "a fractional yen is refused, not rounded");
  assert.equal(parseBudgetAmount("10.555", "INR").ok, false);
});

test("INVALID or NON-POSITIVE values are refused before anything else", () => {
  for (const bad of ["0", "-5", "", "abc", "1,000", "0.00"]) {
    assert.equal(parseBudgetAmount(bad, "INR").ok, false, bad);
  }
  assert.equal(parseBudgetAmount("0.50", "INR").ok, false, "below the sanity floor");
  assert.equal(parseBudgetAmount("100", "XXX").ok, false, "an unknown currency is not guessed");
  return (async () => {
    const { ports, log } = harness();
    const result = await changeMetaCampaignBudget("ws-a", "camp-1", "-1", "u1", ports);
    assert.equal(!result.ok && result.httpStatus, 400);
    assert.deepEqual(log, [], "no lock, no Meta call");
  })();
});

// ── the live read, drift, cap ─────────────────────────────────────────────

test("META FIRST: live read → cap/drift → Meta write → ONLY THEN local budget + change log", () => {
  return (async () => {
    const { ports, log, changes } = harness();
    const result = await changeMetaCampaignBudget("ws-a", "camp-1", "250", "u1", ports);
    assert.equal(result.ok && result.changed, true);
    assert.deepEqual(log, ["lock:budget", "meta:account", "meta:read-budget", "meta:set:200:25000", "local:budget:25000", "unlock"]);
    assert.deepEqual(
      changes.map((c) => [c.kind, c.outcome, c.metaResourceId]),
      [["budget_updated", "applied", "200"]],
    );
    assert.deepEqual((changes[0].detail as Record<string, unknown>).fromMinorUnits, 20000);
  })();
});

test("DRIFT: a live budget changed elsewhere is refused with both figures — nothing written", () => {
  return (async () => {
    const { ports, log } = harness({ liveMinor: 30000 });
    const result = await changeMetaCampaignBudget("ws-a", "camp-1", "250", "u1", ports);
    assert.equal(!result.ok && result.code, "budget_drift");
    assert.match(!result.ok ? result.message : "", /300\.00 INR.*200\.00 INR.*Ads Manager/);
    assert.ok(!log.some((l) => l.startsWith("meta:set") || l.startsWith("local:")));
    // Within the 2% tolerance is not drift.
    const close = harness({ liveMinor: 20300 });
    assert.equal((await changeMetaCampaignBudget("ws-a", "camp-1", "250", "u1", close.ports)).ok, true);
  })();
});

test("CAP: more than ×1.5 either way is refused, with the allowed range", () => {
  return (async () => {
    const up = harness();
    const r1 = await changeMetaCampaignBudget("ws-a", "camp-1", "301", "u1", up.ports);
    assert.equal(!r1.ok && r1.code, "step_too_large");
    assert.match(!r1.ok ? r1.message : "", /133\.34 INR and 300\.00 INR/);
    const down = harness();
    assert.equal((await changeMetaCampaignBudget("ws-a", "camp-1", "133", "u1", down.ports)).ok, false);
    assert.equal((await changeMetaCampaignBudget("ws-a", "camp-1", "300", "u1", harness().ports)).ok, true, "exactly ×1.5 is allowed");
    assert.ok(!up.log.some((l) => l.startsWith("meta:set")));
  })();
});

test("an unreadable live budget, or a lifetime budget, changes nothing", () => {
  return (async () => {
    const unreadable = harness({ readFails: true });
    assert.equal((await changeMetaCampaignBudget("ws-a", "camp-1", "250", "u1", unreadable.ports)).ok, false);
    assert.ok(!unreadable.log.some((l) => l.startsWith("meta:set")));
    const lifetime = harness({ liveMinor: null });
    const r = await changeMetaCampaignBudget("ws-a", "camp-1", "250", "u1", lifetime.ports);
    assert.equal(!r.ok && r.code, "not_daily_budget");
  })();
});

test("FAILURE ROLLBACK: a failed Meta write never changes the local budget; a failed change log is written", () => {
  return (async () => {
    const { ports, log, changes } = harness({ writeFails: true });
    const result = await changeMetaCampaignBudget("ws-a", "camp-1", "250", "u1", ports);
    assert.equal(result.ok, false);
    assert.ok(!log.some((l) => l.startsWith("local:")));
    assert.deepEqual(changes.map((c) => [c.kind, c.outcome, c.errorCode]), [["budget_updated", "failed", "permission_denied"]]);
    assert.ok(log.includes("unlock"));
  })();
});

test("the same budget is a no-op: nothing written to Meta or locally", () => {
  return (async () => {
    const { ports, log, changes } = harness();
    const result = await changeMetaCampaignBudget("ws-a", "camp-1", "200.00", "u1", ports);
    assert.equal(result.ok && result.changed, false);
    assert.ok(!log.some((l) => l.startsWith("meta:set") || l.startsWith("local:")));
    assert.deepEqual(changes, []);
  })();
});

// ── locking and isolation ─────────────────────────────────────────────────

test("LOCKING: the shared per-campaign lock refuses a concurrent change before any Meta call", () => {
  return (async () => {
    const { ports, log } = harness({ locked: true });
    const result = await changeMetaCampaignBudget("ws-a", "camp-1", "250", "u1", ports);
    assert.equal(!result.ok && result.code, "action_in_progress");
    assert.deepEqual(log, ["lock:budget"]);
    // The same lock pause/resume take — so a budget change and a pause cannot interleave.
    const controls = readFileSync(join(import.meta.dirname, "campaign-controls.ts"), "utf8");
    assert.match(controls, /acquireMetaActionLock/);
    assert.match(readFileSync(join(import.meta.dirname, "budget-controls.ts"), "utf8"), /acquireMetaActionLock/);
  })();
});

test("ISOLATION: another workspace's campaign, another ad account, another campaign's ad set, a changed currency", () => {
  return (async () => {
    const other = harness();
    assert.equal((await changeMetaCampaignBudget("ws-b", "camp-1", "250", "u1", other.ports)).ok, false);
    assert.deepEqual(other.log, []);
    for (const [opts, code] of [
      [{ liveAccount: "999" }, "account_mismatch"],
      [{ liveCampaign: "555" }, "campaign_mismatch"],
      [{ accountCurrency: "USD" }, "currency_mismatch"],
    ] as const) {
      const h = harness(opts);
      const r = await changeMetaCampaignBudget("ws-a", "camp-1", "250", "u1", h.ports);
      assert.equal(!r.ok && r.code, code);
      assert.ok(!h.log.some((l) => l.startsWith("meta:set")), code);
    }
  })();
});

test("the budget route authorizes first; no recommendation, optimizer or status change is reachable from it", () => {
  // Phase 8: re-pointed to app/api/meta-campaigns/… (S3); session + workspace is one
  // `requireWorkspace(request)`, which must come before the body is parsed and the budget changed.
  const route = readFileSync(join(import.meta.dirname, "..", "..", "app/api/meta-campaigns/[campaignId]/budget/route.ts"), "utf8");
  const authAt = route.indexOf("await requireWorkspace(request)");
  assert.ok(authAt > 0);
  assert.ok(authAt < route.indexOf("request.json("));
  assert.ok(authAt < route.indexOf("changeMetaCampaignBudget("));
  const code = readFileSync(join(import.meta.dirname, "budget-controls.ts"), "utf8");
  assert.doesNotMatch(code, /setMetaObjectStatus|meta-recommendations|targeting|creative/);
});
