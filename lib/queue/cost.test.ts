import { test } from "node:test";
import assert from "node:assert/strict";

import {
  reserveWorkspaceCost,
  releaseWorkspaceCost,
  MemoryCostLedger,
  estimateCostMicros,
  dayPeriod,
  monthPeriod,
  periodFor,
  ceilingFor,
  configuredCostCeilings,
  parseCeilingUsd,
  DAILY_CEILING_ENV,
  formatUsd,
  MICROS_PER_USD,
  DEFAULT_COST_CEILINGS,
  PROVIDER_UNIT_COST_MICROS,
  COST_PROVIDER_VALUES,
  type CostCeilings,
} from "./cost";

const WS_A = "55555555-5555-4555-8555-555555555551";
const WS_B = "55555555-5555-4555-8555-555555555552";
const NOW = new Date("2026-09-07T12:00:00.000Z");

// ── the price list and the periods ──────────────────────────────────────────

test("every provider has a configured unit cost, and the zeros are deliberate", () => {
  for (const provider of COST_PROVIDER_VALUES) {
    const cost = PROVIDER_UNIT_COST_MICROS[provider];
    assert.ok(Number.isInteger(cost) && cost >= 0, `${provider} has no integer unit cost`);
  }
  // Zero on purpose rather than omitted: these calls cost no money and are
  // still METERED, because the app-level developer-token allowance is the
  // scarce shared resource (register item V1).
  assert.equal(PROVIDER_UNIT_COST_MICROS.google_ads, 0);
  assert.equal(PROVIDER_UNIT_COST_MICROS.merchant_api, 0);
});

test("costs are integers of micros — no floating-point money", () => {
  // A ceiling compared against a drifting float is a ceiling nobody can reason
  // about after a few thousand `$inc`s.
  assert.equal(estimateCostMicros("anthropic", 3), PROVIDER_UNIT_COST_MICROS.anthropic * 3);
  assert.ok(Number.isInteger(estimateCostMicros("anthropic", 1.5)));
  assert.equal(MICROS_PER_USD, 1_000_000);
  assert.equal(formatUsd(5 * MICROS_PER_USD), "$5.00");
});

test("negative units are refused rather than becoming a credit", () => {
  assert.throws(() => estimateCostMicros("anthropic", -1), RangeError);
  assert.throws(() => estimateCostMicros("anthropic", Number.NaN), RangeError);
});

test("periods are UTC, and the two scopes address different rows", () => {
  // Not the Workspace's own timeZone: that value is CACHED FROM GOOGLE, so a
  // ceiling keyed on it could be shifted by reconnecting the account.
  assert.equal(dayPeriod(NOW), "2026-09-07");
  assert.equal(monthPeriod(NOW), "2026-09");
  assert.equal(periodFor("day", NOW), "2026-09-07");
  assert.equal(periodFor("month", NOW), "2026-09");

  // A late-UTC instant that is the next day in some local zone stays on its
  // UTC day, which is the whole point of picking UTC.
  const lateUtc = new Date("2026-09-07T23:30:00.000Z");
  assert.equal(dayPeriod(lateUtc), "2026-09-07");
});

test("the default ceilings are both set — §2.1: never leave one unset", () => {
  // Non-null by construction: the DEFAULTS always carry a number. `null` is
  // reachable only through explicit configuration, which the tests below cover.
  const daily = DEFAULT_COST_CEILINGS.dailyMicros;
  const monthly = DEFAULT_COST_CEILINGS.monthlyMicros;
  assert.equal(typeof daily, "number");
  assert.equal(typeof monthly, "number");
  assert.ok((daily ?? 0) > 0);
  assert.ok((monthly ?? 0) > (daily ?? 0));
  assert.equal(ceilingFor("day", DEFAULT_COST_CEILINGS), daily);
  assert.equal(ceilingFor("month", DEFAULT_COST_CEILINGS), monthly);
});

// ── the ceiling is configurable, and disabling it keeps the metering ────────

test("an unset variable leaves the shipped default in force", () => {
  assert.deepEqual(configuredCostCeilings({}), DEFAULT_COST_CEILINGS);
});

test("a number sets that window's ceiling in USD", () => {
  const ceilings = configuredCostCeilings({ [DAILY_CEILING_ENV]: "250" });
  assert.equal(ceilings.dailyMicros, 250 * MICROS_PER_USD);
  // The other window is untouched.
  assert.equal(ceilings.monthlyMicros, DEFAULT_COST_CEILINGS.monthlyMicros);
});

test("`off` turns a window's ceiling off — null, not zero", () => {
  for (const value of ["off", "none", "unlimited", "disabled", "0", "OFF"]) {
    assert.equal(parseCeilingUsd(value), null, `${value} should disable the ceiling`);
  }
  assert.equal(configuredCostCeilings({ [DAILY_CEILING_ENV]: "off" }).dailyMicros, null);
});

test("a malformed value falls back to the DEFAULT, never to unlimited", () => {
  // The failure mode of a typo must not be an uncapped bill.
  for (const value of ["yes", "five dollars", "-3", "NaN"]) {
    assert.equal(parseCeilingUsd(value), undefined, `${value} should not configure a ceiling`);
  }
  assert.equal(
    configuredCostCeilings({ [DAILY_CEILING_ENV]: "please" }).dailyMicros,
    DEFAULT_COST_CEILINGS.dailyMicros,
  );
});

test("unset and disabled are different answers", () => {
  assert.equal(parseCeilingUsd(undefined), undefined);
  assert.equal(parseCeilingUsd("   "), undefined);
  assert.equal(parseCeilingUsd("off"), null);
});

test("a disabled ceiling does not refuse, and STILL METERS the spend", async () => {
  const ledger = new MemoryCostLedger();
  const ceilings: CostCeilings = { dailyMicros: null, monthlyMicros: null };

  // Far more than the $5 default would ever have allowed.
  for (let i = 0; i < 400; i += 1) {
    const verdict = await reserveWorkspaceCost(ledger, {
      workspaceId: "ws",
      provider: "anthropic",
      ceilings,
    });
    assert.equal(verdict.allowed, true, `call ${i + 1} must not be refused`);
  }

  // The whole point: unblocked, not unmeasured.
  const spent = ledger.total("ws", "day", dayPeriod(new Date()));
  assert.equal(spent, 400 * PROVIDER_UNIT_COST_MICROS.anthropic);
  assert.ok(spent > DEFAULT_COST_CEILINGS.dailyMicros!);
});

test("disabling the DAY ceiling leaves the MONTH ceiling enforcing", async () => {
  const ledger = new MemoryCostLedger();
  const ceilings: CostCeilings = { dailyMicros: null, monthlyMicros: 2 * PROVIDER_UNIT_COST_MICROS.anthropic };

  assert.equal((await reserveWorkspaceCost(ledger, { workspaceId: "ws", provider: "anthropic", ceilings })).allowed, true);
  assert.equal((await reserveWorkspaceCost(ledger, { workspaceId: "ws", provider: "anthropic", ceilings })).allowed, true);
  const third = await reserveWorkspaceCost(ledger, { workspaceId: "ws", provider: "anthropic", ceilings });
  assert.equal(third.allowed, false);
  assert.equal(third.allowed === false && third.scope, "month");
});

// ── the ceiling holds ───────────────────────────────────────────────────────

test("THE DAILY CEILING REFUSES NEW WORK, WITH A STATED REASON", async () => {
  const ledger = new MemoryCostLedger();
  // A small ceiling so the test is fast and the arithmetic is obvious.
  const ceilings: CostCeilings = { dailyMicros: 50_000, monthlyMicros: 10 * MICROS_PER_USD };
  const unit = PROVIDER_UNIT_COST_MICROS.anthropic; // 20_000

  for (let i = 0; i < 2; i += 1) {
    const ok = await reserveWorkspaceCost(ledger, {
      workspaceId: WS_A,
      provider: "anthropic",
      ceilings,
      now: NOW,
    });
    assert.equal(ok.allowed, true, `reservation ${i + 1} should be allowed`);
  }
  assert.equal(ledger.total(WS_A, "day", "2026-09-07"), unit * 2);

  // A third would be 60_000 against a 50_000 ceiling.
  const refused = await reserveWorkspaceCost(ledger, {
    workspaceId: WS_A,
    provider: "anthropic",
    ceilings,
    now: NOW,
  });
  assert.equal(refused.allowed, false);
  assert.equal(refused.allowed === false && refused.scope, "day");

  // §3.6.5: refuse the new work with a CLEAR MESSAGE, never truncate or
  // fabricate, never fail work already in progress. All three, stated.
  const message = refused.allowed === false ? refused.message : "";
  assert.match(message, /daily usage ceiling/i);
  assert.match(message, /no partial result/i);
  assert.match(message, /already in progress is unaffected/i);
  // And it must not present an estimate as a bill.
  assert.match(message, /estimated/i);
  assert.match(message, /not a bill/i);

  // NOTHING WAS SPENT by the refused call.
  assert.equal(ledger.total(WS_A, "day", "2026-09-07"), unit * 2);
});

test("THE MONTHLY CEILING ALSO REFUSES, AND ROLLS BACK THE DAILY RESERVATION", async () => {
  // Two ceilings mean two conditional increments, and the second can fail after
  // the first succeeded — which would charge a Workspace for work that was then
  // refused and, repeated, would exhaust the daily ceiling entirely with
  // refusals.
  const ledger = new MemoryCostLedger();
  const ceilings: CostCeilings = { dailyMicros: 10 * MICROS_PER_USD, monthlyMicros: 30_000 };

  const first = await reserveWorkspaceCost(ledger, {
    workspaceId: WS_A,
    provider: "anthropic",
    ceilings,
    now: NOW,
  });
  assert.equal(first.allowed, true);
  const afterFirst = ledger.total(WS_A, "day", "2026-09-07");

  const refused = await reserveWorkspaceCost(ledger, {
    workspaceId: WS_A,
    provider: "anthropic",
    ceilings,
    now: NOW,
  });
  assert.equal(refused.allowed, false);
  assert.equal(refused.allowed === false && refused.scope, "month");

  assert.equal(
    ledger.total(WS_A, "day", "2026-09-07"),
    afterFirst,
    "the daily reservation was not rolled back after the monthly refusal",
  );
});

// ── TENANCY ─────────────────────────────────────────────────────────────────

test("ONE WORKSPACE AT ITS CEILING DOES NOT AFFECT ANOTHER", async () => {
  const ledger = new MemoryCostLedger();
  const ceilings: CostCeilings = { dailyMicros: 20_000, monthlyMicros: 20_000 };

  await reserveWorkspaceCost(ledger, {
    workspaceId: WS_A,
    provider: "anthropic",
    ceilings,
    now: NOW,
  });
  const aRefused = await reserveWorkspaceCost(ledger, {
    workspaceId: WS_A,
    provider: "anthropic",
    ceilings,
    now: NOW,
  });
  assert.equal(aRefused.allowed, false, "workspace A should be at its ceiling");

  const bAllowed = await reserveWorkspaceCost(ledger, {
    workspaceId: WS_B,
    provider: "anthropic",
    ceilings,
    now: NOW,
  });
  assert.equal(bAllowed.allowed, true, "workspace B must have its own ceiling");
});

test("THE APPLICATION-WIDE ROW IS COUNTED BUT NEVER GATES A WORKSPACE", async () => {
  // Register item V1 requires the total. Gating on it would be a cross-tenant
  // coupling: one Workspace refused because of what others spent.
  const ledger = new MemoryCostLedger();
  const ceilings: CostCeilings = { dailyMicros: MICROS_PER_USD, monthlyMicros: MICROS_PER_USD };

  for (let i = 0; i < 5; i += 1) {
    await reserveWorkspaceCost(ledger, {
      workspaceId: WS_A,
      provider: "s3",
      ceilings,
      now: NOW,
    });
    await reserveWorkspaceCost(ledger, {
      workspaceId: WS_B,
      provider: "s3",
      ceilings,
      now: NOW,
    });
  }

  const appTotal = ledger.total(null, "day", "2026-09-07");
  const perWorkspace = ledger.total(WS_A, "day", "2026-09-07");
  assert.equal(appTotal, perWorkspace * 2, "the app row should carry both workspaces' spend");

  // And it is still not a gate: both can keep spending.
  const stillAllowed = await reserveWorkspaceCost(ledger, {
    workspaceId: WS_A,
    provider: "s3",
    ceilings,
    now: NOW,
  });
  assert.equal(stillAllowed.allowed, true);
});

test("ZERO-COST PROVIDERS ARE STILL COUNTED AS OPERATIONS (register item V1)", async () => {
  const ledger = new MemoryCostLedger();
  for (let i = 0; i < 7; i += 1) {
    const verdict = await reserveWorkspaceCost(ledger, {
      workspaceId: WS_A,
      provider: "google_ads",
      now: NOW,
    });
    assert.equal(verdict.allowed, true);
  }
  assert.equal(ledger.total(WS_A, "day", "2026-09-07"), 0, "google_ads costs no money");
  assert.equal(
    ledger.operations(WS_A, "day", "2026-09-07"),
    7,
    "…and must still be counted per workspace",
  );
  assert.equal(
    ledger.operations(null, "day", "2026-09-07"),
    7,
    "…and in total, which is what V1 needs",
  );
});

// ── work already in progress ────────────────────────────────────────────────

test("`record` MODE NEVER REFUSES — 'never fail a launch already in progress'", async () => {
  const ledger = new MemoryCostLedger();
  const ceilings: CostCeilings = { dailyMicros: 1, monthlyMicros: 1 };

  const refusedAtGate = await reserveWorkspaceCost(ledger, {
    workspaceId: WS_A,
    provider: "anthropic",
    ceilings,
    now: NOW,
    mode: "reserve",
  });
  assert.equal(refusedAtGate.allowed, false, "new work is refused at the gate");

  const recorded = await reserveWorkspaceCost(ledger, {
    workspaceId: WS_A,
    provider: "anthropic",
    ceilings,
    now: NOW,
    mode: "record",
  });
  assert.equal(recorded.allowed, true, "in-progress work must complete");
  // And its cost is still ACCOUNTED FOR, not silently dropped.
  assert.equal(
    ledger.total(WS_A, "day", "2026-09-07"),
    PROVIDER_UNIT_COST_MICROS.anthropic,
  );
});

// ── release ─────────────────────────────────────────────────────────────────

test("a release gives back a reservation for work that did not happen", async () => {
  // The ceiling is checked BEFORE the call, and the call can fail. A network
  // error must not permanently consume a Workspace's budget.
  const ledger = new MemoryCostLedger();
  await reserveWorkspaceCost(ledger, { workspaceId: WS_A, provider: "replicate", now: NOW });
  assert.equal(
    ledger.total(WS_A, "day", "2026-09-07"),
    PROVIDER_UNIT_COST_MICROS.replicate,
  );

  await releaseWorkspaceCost(ledger, { workspaceId: WS_A, provider: "replicate", now: NOW });
  assert.equal(ledger.total(WS_A, "day", "2026-09-07"), 0);
  assert.equal(ledger.total(null, "day", "2026-09-07"), 0, "the app row is released too");
});

test("a release cannot drive a total negative and create spendable credit", async () => {
  const ledger = new MemoryCostLedger();
  await releaseWorkspaceCost(ledger, { workspaceId: WS_A, provider: "replicate", now: NOW });
  await releaseWorkspaceCost(ledger, { workspaceId: WS_A, provider: "replicate", now: NOW });
  assert.equal(ledger.total(WS_A, "day", "2026-09-07"), 0);
});

// ── the ledger is atomic where it matters ───────────────────────────────────

test("CONCURRENT RESERVATIONS CANNOT BOTH SEE ROOM AND BOTH SPEND", async () => {
  // The race that costs actual money. The conditional increment must be one
  // operation — the same reason the OAuth nonce claim is `findOneAndDelete`.
  const ledger = new MemoryCostLedger();
  const unit = PROVIDER_UNIT_COST_MICROS.anthropic;
  const ceilings: CostCeilings = { dailyMicros: unit, monthlyMicros: unit * 100 };

  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      reserveWorkspaceCost(ledger, {
        workspaceId: WS_A,
        provider: "anthropic",
        ceilings,
        now: NOW,
      }),
    ),
  );

  const allowed = results.filter((r) => r.allowed).length;
  assert.equal(allowed, 1, `expected exactly one reservation to fit, got ${allowed}`);
  assert.equal(ledger.total(WS_A, "day", "2026-09-07"), unit);
});

// ─────────────────────────────────────────────────────────────────────────────
// The `.lean()` shape trap, found by the Step-4 live verification.
// ─────────────────────────────────────────────────────────────────────────────

test("operationsOf READS BOTH SHAPES — a Map and the plain object `.lean()` returns", async () => {
  // `operations` is a Mongoose `Map`, so a HYDRATED document hands back a real
  // Map with `.get()`. Every read in the repository uses `.lean()`, which
  // returns the raw BSON document where the field is a PLAIN OBJECT — so
  // `row.operations.get(…)` typechecks and throws at runtime. That is exactly
  // what happened in the live verification.
  const { operationsOf } = await import("../db/repo/usage");

  const fromMap = operationsOf({ operations: new Map([["google_ads", 3]]) } as never);
  assert.equal(fromMap.google_ads, 3);

  const fromLean = operationsOf({ operations: { google_ads: 3 } } as never);
  assert.equal(fromLean.google_ads, 3);

  // Both shapes must agree, which is the whole point.
  assert.deepEqual(fromMap, fromLean);
});

test("operationsOf defaults every provider to 0 and ignores unknown keys", async () => {
  const { operationsOf } = await import("../db/repo/usage");

  const empty = operationsOf(null);
  for (const provider of COST_PROVIDER_VALUES) {
    assert.equal(empty[provider], 0, `${provider} should default to 0`);
  }

  // A key outside the closed set is ignored rather than trusted — the document
  // could carry a field written by an older build.
  const hostile = operationsOf({
    operations: { google_ads: 1, "not-a-provider": 99, __proto__: 5 },
  } as never);
  assert.equal(hostile.google_ads, 1);
  assert.equal((hostile as Record<string, number>)["not-a-provider"], undefined);
  assert.deepEqual(Object.keys(hostile).sort(), [...COST_PROVIDER_VALUES].sort());
});

test("operationsOf refuses a non-numeric or non-finite count", async () => {
  const { operationsOf } = await import("../db/repo/usage");
  const row = operationsOf({
    operations: { google_ads: "7", anthropic: Number.NaN, s3: 4 },
  } as never);
  assert.equal(row.google_ads, 0, "a string count must not be trusted");
  assert.equal(row.anthropic, 0, "NaN must not be trusted");
  assert.equal(row.s3, 4);
});
