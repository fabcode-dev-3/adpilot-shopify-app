import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  changeExternalMetaBudget,
  controlExternalMetaCampaign,
  type ExternalMetaPorts,
} from "../meta-ads/external-controls";
import {
  changeExternalGoogleBudget,
  controlExternalGoogleCampaign,
  type ExternalGooglePorts,
  type LiveGoogleCampaign,
} from "../google-ads/external-controls";

const W = "ws-1";
const U = "user-1";
const calls: string[] = [];
const audits: { action: string; outcome: string }[] = [];

const failure = (code: string) => ({ ok: false as const, code, classified: { code }, message: `fail ${code}.` });

function metaPorts(over: Partial<Record<string, unknown>> = {}): ExternalMetaPorts {
  calls.length = 0;
  audits.length = 0;
  return {
    now: () => new Date("2026-10-01T00:00:00Z"),
    findConnection: async () => ({ accessTokenEnc: {}, adAccountId: "act_111" }),
    readStatus: async () => ({ ok: true, value: { status: "ACTIVE", effectiveStatus: "ACTIVE", accountId: "111" } }),
    setStatus: async (o: { status: string }) => {
      calls.push(`set:${o.status}`);
      return { ok: true, value: { success: true } };
    },
    readAccount: async () => ({ ok: true, value: { currencyCode: "USD" } }),
    readBudget: async () => ({ ok: true, value: { dailyBudgetMinorUnits: 10_000, lifetimeBudgetMinorUnits: null, accountId: "111" } }),
    setBudget: async (o: { minorUnits: number }) => {
      calls.push(`budget:${o.minorUnits}`);
      return { ok: true, value: { success: true } };
    },
    acquireLock: async () => "token",
    releaseLock: async () => {
      calls.push("unlock");
    },
    audit: async (e: { action: string; outcome: string }) => {
      audits.push({ action: e.action, outcome: e.outcome });
    },
    ...over,
  } as unknown as ExternalMetaPorts;
}

test("Meta pause: reads live, then writes PAUSED, then audits once", async () => {
  const r = await controlExternalMetaCampaign(W, "5", "pause", U, metaPorts());
  assert.equal(r.ok && r.changed, true);
  assert.deepEqual(calls, ["set:PAUSED", "unlock"]);
  assert.deepEqual(audits, [{ action: "campaign.paused", outcome: "success" }]);
});

test("Meta: a campaign on a DIFFERENT ad account is refused before any write", async () => {
  const r = await controlExternalMetaCampaign(W, "5", "pause", U, metaPorts({
    readStatus: async () => ({ ok: true, value: { status: "ACTIVE", accountId: "999" } }),
  }));
  assert.equal(r.ok, false);
  assert.ok(!calls.some((c) => c.startsWith("set:")));
  assert.equal(audits.length, 0);
});

test("Meta: removed, unknown and already-in-state never write", async () => {
  for (const status of ["DELETED", "ARCHIVED", "WEIRD"]) {
    const r = await controlExternalMetaCampaign(W, "5", "pause", U, metaPorts({
      readStatus: async () => ({ ok: true, value: { status, accountId: "111" } }),
    }));
    assert.equal(r.ok, false);
    assert.ok(!calls.some((c) => c.startsWith("set:")));
  }
  const already = await controlExternalMetaCampaign(W, "5", "pause", U, metaPorts({
    readStatus: async () => ({ ok: true, value: { status: "PAUSED", accountId: "111" } }),
  }));
  assert.equal(already.ok && already.changed, false);
  assert.ok(!calls.some((c) => c.startsWith("set:")));
});

test("Meta: an unreadable live status sends nothing; a failed write is reported, audited, never success", async () => {
  const unread = await controlExternalMetaCampaign(W, "5", "pause", U, metaPorts({ readStatus: async () => failure("http") }));
  assert.equal(unread.ok, false);
  assert.ok(!calls.some((c) => c.startsWith("set:")));

  const failed = await controlExternalMetaCampaign(W, "5", "resume", U, metaPorts({
    readStatus: async () => ({ ok: true, value: { status: "PAUSED", accountId: "111" } }),
    setStatus: async () => failure("http"),
  }));
  assert.equal(failed.ok, false);
  assert.deepEqual(audits, [{ action: "campaign.resumed", outcome: "failure" }]);
});

test("Meta: the lock is always released, even on refusal", async () => {
  await controlExternalMetaCampaign(W, "5", "pause", U, metaPorts({ readStatus: async () => failure("http") }));
  assert.ok(calls.includes("unlock"));
});

test("Meta budget: in-cap change is written once; the live budget is the baseline", async () => {
  const r = await changeExternalMetaBudget(W, "5", "120", U, metaPorts());
  assert.equal(r.ok && r.changed, true);
  assert.deepEqual(calls.filter((c) => c.startsWith("budget")), ["budget:12000"]);
  assert.deepEqual(audits, [{ action: "campaign.budget_changed", outcome: "success" }]);
});

test("Meta budget: over the ×1.5 cap, ad-set-level, lifetime and invalid amounts never write", async () => {
  const tooBig = await changeExternalMetaBudget(W, "5", "500", U, metaPorts());
  assert.equal(tooBig.ok, false);
  const adSetLevel = await changeExternalMetaBudget(W, "5", "110", U, metaPorts({
    readBudget: async () => ({ ok: true, value: { dailyBudgetMinorUnits: null, lifetimeBudgetMinorUnits: null, accountId: "111" } }),
  }));
  assert.equal(adSetLevel.ok === false && adSetLevel.code, "not_campaign_budget");
  const lifetime = await changeExternalMetaBudget(W, "5", "110", U, metaPorts({
    readBudget: async () => ({ ok: true, value: { dailyBudgetMinorUnits: null, lifetimeBudgetMinorUnits: 50_000, accountId: "111" } }),
  }));
  assert.equal(lifetime.ok, false);
  for (const bad of ["0", "-5", "abc", ""]) {
    assert.equal((await changeExternalMetaBudget(W, "5", bad, U, metaPorts())).ok, false);
  }
  assert.ok(!calls.some((c) => c.startsWith("budget:")));
});

// ── Google ──────────────────────────────────────────────────────────────────

const gCalls: { validateOnly: boolean; op: string }[] = [];

function googlePorts(
  live: LiveGoogleCampaign | null = { status: "ENABLED", budgetResourceName: "customers/1/campaignBudgets/9", budgetMicros: 10_000_000, budgetShared: false },
  over: Partial<Record<string, unknown>> = {},
): ExternalGooglePorts {
  gCalls.length = 0;
  audits.length = 0;
  return {
    now: () => new Date("2026-10-01T00:00:00Z"),
    findConnection: async () => ({ customerId: "1234567890" }),
    readCampaign: async () => ({ ok: true, campaign: live }),
    mutate: async (_o: unknown, input: { body: { validateOnly: boolean; mutateOperations: Record<string, unknown>[] } }) => {
      gCalls.push({ validateOnly: input.body.validateOnly, op: Object.keys(input.body.mutateOperations[0]!)[0]! });
      return { ok: true, value: { resourceNames: [] } };
    },
    acquireLock: async () => "token",
    releaseLock: async () => undefined,
    audit: async (e: { action: string; outcome: string }) => {
      audits.push({ action: e.action, outcome: e.outcome });
    },
    ...over,
  } as unknown as ExternalGooglePorts;
}

test("Google pause: a validate-only pass precedes the real mutate, then one audit row", async () => {
  const r = await controlExternalGoogleCampaign(W, "77", "pause", U, googlePorts());
  assert.equal(r.ok && r.changed, true);
  assert.deepEqual(gCalls, [
    { validateOnly: true, op: "campaignOperation" },
    { validateOnly: false, op: "campaignOperation" },
  ]);
  assert.deepEqual(audits, [{ action: "campaign.paused", outcome: "success" }]);
});

test("Google: if Google refuses the validate-only pass, the real mutate is never sent", async () => {
  let n = 0;
  const r = await controlExternalGoogleCampaign(W, "77", "pause", U, googlePorts(undefined, {
    mutate: async () => {
      n += 1;
      return failure("http");
    },
  }));
  assert.equal(r.ok, false);
  assert.equal(n, 1);
  assert.deepEqual(audits, [{ action: "campaign.paused", outcome: "failure" }]);
});

test("Google: removed, not found and unreadable campaigns send nothing", async () => {
  const removed = await controlExternalGoogleCampaign(W, "77", "resume", U, googlePorts({ status: "REMOVED", budgetResourceName: null, budgetMicros: null, budgetShared: false }));
  assert.equal(removed.ok, false);
  const missing = await controlExternalGoogleCampaign(W, "77", "pause", U, googlePorts(null));
  assert.equal(missing.ok === false && missing.code, "not_found");
  const unread = await controlExternalGoogleCampaign(W, "77", "pause", U, googlePorts(undefined, {
    readCampaign: async () => ({ ok: false, code: "http", message: "nope." }),
  }));
  assert.equal(unread.ok, false);
  assert.equal(gCalls.length, 0);
});

test("Google budget: a SHARED budget is refused, the cap applies, the in-cap change sends the budget resource", async () => {
  const shared = await changeExternalGoogleBudget(W, "77", "12", U, googlePorts({ status: "ENABLED", budgetResourceName: "customers/1/campaignBudgets/9", budgetMicros: 10_000_000, budgetShared: true }));
  assert.equal(shared.ok === false && shared.code, "shared_budget");
  const big = await changeExternalGoogleBudget(W, "77", "50", U, googlePorts());
  assert.equal(big.ok === false && big.code, "step_too_large");
  assert.equal(gCalls.length, 0);

  const ok = await changeExternalGoogleBudget(W, "77", "12.5", U, googlePorts());
  assert.equal(ok.ok && ok.dailyBudgetMicros, 12_500_000);
  assert.deepEqual(gCalls.map((c) => c.op), ["campaignBudgetOperation", "campaignBudgetOperation"]);
});

test("Google budget: invalid amounts never reach Google", async () => {
  for (const bad of ["0", "-1", "abc", ""]) {
    assert.equal((await changeExternalGoogleBudget(W, "77", bad, U, googlePorts())).ok, false);
  }
  assert.equal(gCalls.length, 0);
});

// ── structure ───────────────────────────────────────────────────────────────

test("the control route needs confirm:true, authorizes first, and has no GET", () => {
  const src = readFileSync("app/api/campaigns/discover/control/route.ts", "utf8"); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.match(src, /confirm: z\.literal\(true\)/);
  assert.ok(src.indexOf("await requireWorkspace(") < src.indexOf("bodySchema.safeParse")); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.doesNotMatch(src, /export async function GET/);
});

test("nothing is stored: neither control module writes campaign data to our database", () => {
  for (const f of ["lib/meta-ads/external-controls.ts", "lib/google-ads/external-controls.ts"]) {
    const src = readFileSync(f, "utf8").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(src, /\b(setMetaCampaignLocalStatus|setLocalStatus|recordMetaChange|recordChange|recordConfirmedMetaBudget)\b/);
    assert.match(src, /appendAuditLog/);
  }
});

test("the controls UI uses a two-press confirm and updates a row only from the server's reply", () => {
  const src = readFileSync("components/campaigns/ExistingCampaignControls.tsx", "utf8");
  assert.doesNotMatch(src, /useEffect/);
  assert.match(src, /Confirm — /);
  assert.match(src, /confirm: true/);
  // onApplied runs only after a successful, parsed reply.
  assert.ok(src.indexOf("body?.ok") < src.indexOf("onApplied("));
});
