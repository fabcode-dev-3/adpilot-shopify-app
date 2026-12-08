import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { MemoryCostLedger, reserveWorkspaceCost } from "../queue/cost";

// ─────────────────────────────────────────────────────────────────────────────
// THE DAILY CEILING NO LONGER STOPS A CLASSIFICATION RUN MID-LOOP.
//
// A run is a loop over batches of forty. The ceiling was landing inside it: a
// 278-keyword set stopped after four batches, leaving 118 keywords with no
// verdict, no ad group and no way to finish — and the batches that DID land had
// already been paid for. Refusing part of an analysis buys the merchant an
// unusable half-classified table.
//
// The spend is still metered per keyword and still written to the ledger. Only
// the gate changed, and only for this one call — every other AI caller is
// untouched, which the scans at the bottom are what actually hold.
// ─────────────────────────────────────────────────────────────────────────────

const ANALYSIS = readFileSync(new URL("./analysis.ts", import.meta.url), "utf8");
const CLIENT = readFileSync(new URL("../ai/anthropic.ts", import.meta.url), "utf8");

/** Source with comments stripped — a scanner must not match its own explanation. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

// ── the behaviour ───────────────────────────────────────────────────────────

test("record mode does NOT refuse once the daily ceiling is passed", async () => {
  const ledger = new MemoryCostLedger();
  const workspaceId = "11111111-1111-4111-8111-111111111111";
  const ceilings = { dailyMicros: 10, monthlyMicros: 1_000_000 };

  // Spend well past the ceiling first, the way batch four of a run would.
  for (let i = 0; i < 40; i += 1) {
    await reserveWorkspaceCost(ledger, {
      workspaceId,
      provider: "anthropic",
      units: 40,
      ceilings,
      mode: "record",
    });
  }

  const verdict = await reserveWorkspaceCost(ledger, {
    workspaceId,
    provider: "anthropic",
    units: 40,
    ceilings,
    mode: "record",
  });

  assert.equal(verdict.allowed, true, "a classification batch must not be refused mid-run");
});

test("the same spend in reserve mode IS still refused — the gate was not deleted", async () => {
  const ledger = new MemoryCostLedger();
  const workspaceId = "22222222-2222-4222-8222-222222222222";
  const ceilings = { dailyMicros: 10, monthlyMicros: 1_000_000 };

  await reserveWorkspaceCost(ledger, {
    workspaceId,
    provider: "anthropic",
    units: 40,
    ceilings,
    mode: "record",
  });

  const gated = await reserveWorkspaceCost(ledger, {
    workspaceId,
    provider: "anthropic",
    units: 40,
    ceilings,
    mode: "reserve",
  });

  assert.equal(gated.allowed, false);
  assert.match(gated.message, /usage ceiling/i);
});

test("the spend is STILL RECORDED — this is not a way to spend unwatched", async () => {
  const ledger = new MemoryCostLedger();
  const workspaceId = "33333333-3333-4333-8333-333333333333";
  const ceilings = { dailyMicros: 10, monthlyMicros: 1_000_000 };

  const before = await reserveWorkspaceCost(ledger, {
    workspaceId,
    provider: "anthropic",
    units: 40,
    ceilings,
    mode: "record",
  });
  const after = await reserveWorkspaceCost(ledger, {
    workspaceId,
    provider: "anthropic",
    units: 40,
    ceilings,
    mode: "record",
  });

  assert.equal(before.allowed, true);
  assert.equal(after.allowed, true);
  assert.ok(
    after.allowed && before.allowed && after.dayTotalMicros > before.dayTotalMicros,
    "the ledger must keep incrementing, so the usage figure stays true",
  );
});

test("record mode is not a default anyone gets by accident", async () => {
  const ledger = new MemoryCostLedger();
  const workspaceId = "44444444-4444-4444-8444-444444444444";
  const ceilings = { dailyMicros: 10, monthlyMicros: 1_000_000 };

  await reserveWorkspaceCost(ledger, { workspaceId, provider: "anthropic", units: 40, ceilings });
  const verdict = await reserveWorkspaceCost(ledger, {
    workspaceId,
    provider: "anthropic",
    units: 40,
    ceilings,
  });

  // No `mode` given → reserve → still gated.
  assert.equal(verdict.allowed, false);
});

// ── the wiring, so the behaviour above is the one that ships ────────────────

test("keyword classification asks for record mode", () => {
  const classify = code(ANALYSIS).split("export async function suggestNegatives")[0];
  assert.match(
    classify,
    /costMode:\s*"record"/,
    "classifyBatch must pass costMode: 'record' or the ceiling still stops a run",
  );
});

test("NOTHING ELSE asks for it — negatives, copy, niche and seeds stay gated", () => {
  const stripped = code(ANALYSIS);
  const occurrences = stripped.match(/costMode:\s*"record"/g) ?? [];
  assert.equal(
    occurrences.length,
    1,
    "exactly one call in this module may bypass the ceiling",
  );

  const negatives = stripped.split("export async function suggestNegatives")[1] ?? "";
  assert.ok(
    !/costMode/.test(negatives),
    "the negatives call must stay gated — it was explicitly out of scope",
  );
});

test("the client still defaults to reserve, so an unaware caller is gated", () => {
  assert.match(
    code(CLIENT),
    /mode:\s*options\.costMode\s*\?\?\s*"reserve"/,
    "the default must be the gate, not the bypass",
  );
});

test("the rate limit is untouched — only the cost ceiling changed", () => {
  const stripped = code(CLIENT);
  assert.match(stripped, /consumeRateLimit\(/);
  assert.match(
    stripped,
    /code:\s*"rate_limited_locally"/,
    "a rate-limited call must still be refused",
  );
});
