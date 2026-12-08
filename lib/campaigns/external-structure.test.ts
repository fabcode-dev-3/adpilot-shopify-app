import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { listExternalAdGroups, setExternalAdGroupStatus, type ExternalAdGroupPorts } from "../google-ads/external-adgroups";
import { listExternalMetaAdSets, setExternalAdSetStatus, type ExternalAdSetPorts } from "../meta-ads/external-adsets";
import type { MetaCampaignAdSet } from "../meta-ads/api";
import { AUDIT_ACTION_VALUES } from "../domain/vocabulary";

const W = "ws-1";
const U = "user-1";
const C = "111";
const calls = { mutate: [] as { validateOnly: boolean; op: unknown }[], setStatus: [] as string[], audits: [] as { outcome: string; detail?: Record<string, unknown> }[], unlocked: 0 };
const reset = () => {
  calls.mutate.length = 0;
  calls.setStatus.length = 0;
  calls.audits.length = 0;
  calls.unlocked = 0;
};
const fail = (code: string) => ({ ok: false as const, code, message: `fail ${code}.`, classified: { code } });

function googlePorts(over: Record<string, unknown> = {}, groups = [{ id: "5", name: "Brand", status: "ENABLED" }], campaignStatus = "ENABLED"): ExternalAdGroupPorts {
  reset();
  return {
    now: () => new Date("2026-10-01T00:00:00Z"),
    findConnection: async () => ({ customerId: "1234567890" }),
    readCampaign: async () => ({ ok: true, campaign: { status: campaignStatus, budgetResourceName: null, budgetMicros: null, budgetShared: false } }),
    readAdGroups: async () => ({ ok: true, adGroups: groups, truncated: false }),
    mutate: async (_a: unknown, o: { body: { validateOnly: boolean; mutateOperations: unknown[] } }) => {
      calls.mutate.push({ validateOnly: o.body.validateOnly, op: o.body.mutateOperations[0] });
      return { ok: true, value: {} };
    },
    acquireLock: async () => "token",
    releaseLock: async () => {
      calls.unlocked += 1;
    },
    audit: async (e: { outcome: string; detail?: Record<string, unknown> }) => {
      calls.audits.push({ outcome: e.outcome, detail: e.detail });
    },
    ...over,
  } as unknown as ExternalAdGroupPorts;
}

function metaPorts(over: Record<string, unknown> = {}, sets: MetaCampaignAdSet[] = [{ id: "7", name: "Prospecting", status: "ACTIVE", effectiveStatus: "ACTIVE", accountId: "act_9", campaignId: C, targeting: null }]): ExternalAdSetPorts {
  reset();
  return {
    now: () => new Date("2026-10-01T00:00:00Z"),
    findConnection: async () => ({ accessTokenEnc: {}, adAccountId: "9" }),
    readAdSets: async () => ({ ok: true, value: { adSets: sets, truncated: false } }),
    setStatus: async (o: { status: string }) => {
      calls.setStatus.push(o.status);
      return { ok: true, value: { success: true } };
    },
    acquireLock: async () => "token",
    releaseLock: async () => {
      calls.unlocked += 1;
    },
    audit: async (e: { outcome: string; detail?: Record<string, unknown> }) => {
      calls.audits.push({ outcome: e.outcome, detail: e.detail });
    },
    ...over,
  } as unknown as ExternalAdSetPorts;
}

// ── Google ad groups ────────────────────────────────────────────────────────

test("google: pause sends validate-only then the real mutate, one audit row, lock released", async () => {
  const r = await setExternalAdGroupStatus(W, C, "5", "pause", U, googlePorts());
  assert.ok(r.ok);
  assert.deepEqual(calls.mutate.map((m) => m.validateOnly), [true, false]);
  const op = calls.mutate[1]!.op as { adGroupOperation: { update: { resourceName: string; status: string }; updateMask: string } };
  assert.equal(op.adGroupOperation.update.resourceName, "customers/1234567890/adGroups/5");
  assert.equal(op.adGroupOperation.update.status, "PAUSED");
  assert.equal(op.adGroupOperation.updateMask, "status");
  assert.deepEqual(calls.audits.map((a) => a.outcome), ["success"]);
  assert.equal(calls.unlocked, 1);
});

test("google: an id not on this campaign, an already-paused group and a removed campaign send nothing", async () => {
  assert.equal((await setExternalAdGroupStatus(W, C, "999", "pause", U, googlePorts())).ok, false);
  assert.equal((await setExternalAdGroupStatus(W, C, "5", "pause", U, googlePorts({}, [{ id: "5", name: "Brand", status: "PAUSED" }]))).ok, false);
  const removed = await setExternalAdGroupStatus(W, C, "5", "pause", U, googlePorts({ readCampaign: async () => ({ ok: true, campaign: { status: "REMOVED" } }) }));
  assert.equal(removed.ok === false && removed.code, "removed");
  assert.equal(calls.mutate.length, 0);
});

test("google: an unrecognised status and a bad id are refused; enabling under a paused campaign says it still serves nothing", async () => {
  assert.equal((await setExternalAdGroupStatus(W, C, "5", "pause", U, googlePorts({}, [{ id: "5", name: "x", status: "UNSPECIFIED" }]))).ok, false);
  assert.equal((await setExternalAdGroupStatus(W, C, "5; DROP", "pause", U, googlePorts())).ok, false);
  const r = await setExternalAdGroupStatus(W, C, "5", "enable", U, googlePorts({}, [{ id: "5", name: "Brand", status: "PAUSED" }], "PAUSED"));
  assert.ok(r.ok && /still serves nothing/.test(r.message));
});

test("google: a refused validate-only pass never reaches the real mutate and is audited as a failure", async () => {
  let n = 0;
  const r = await setExternalAdGroupStatus(W, C, "5", "pause", U, googlePorts({ mutate: async () => { n += 1; return fail("invalid_request"); } }));
  assert.equal(r.ok, false);
  assert.equal(n, 1);
  assert.deepEqual(calls.audits.map((a) => a.outcome), ["failure"]);
  assert.equal(calls.unlocked, 1);
});

test("google: an unreadable ad-group list is not an empty list; no connection sends nothing", async () => {
  const list = await listExternalAdGroups(W, C, googlePorts({ readAdGroups: async () => ({ ok: false, code: "http", message: "down" }) }));
  assert.equal(list.ok, false);
  if (!list.ok) assert.match(list.message, /not the same as there being none/);
  assert.equal((await setExternalAdGroupStatus(W, C, "5", "pause", U, googlePorts({ findConnection: async () => null }))).ok, false);
  assert.equal(calls.mutate.length, 0);
});

// ── Meta ad sets ────────────────────────────────────────────────────────────

test("meta: pause writes PAUSED once, one audit row, lock released", async () => {
  const r = await setExternalAdSetStatus(W, C, "7", "pause", U, metaPorts());
  assert.ok(r.ok);
  assert.deepEqual(calls.setStatus, ["PAUSED"]);
  assert.deepEqual(calls.audits.map((a) => a.outcome), ["success"]);
  assert.equal(calls.unlocked, 1);
});

test("meta: an ad set on another account or campaign, a deleted one, an already-paused one and an unknown status send nothing", async () => {
  const other = await setExternalAdSetStatus(W, C, "7", "pause", U, metaPorts({}, [{ id: "7", name: "x", status: "ACTIVE", effectiveStatus: null, accountId: "act_555", campaignId: C, targeting: null }]));
  assert.equal(other.ok === false && other.code, "account_mismatch");
  const make = (status: string): MetaCampaignAdSet[] => [{ id: "7", name: "x", status, effectiveStatus: null, accountId: "act_9", campaignId: C, targeting: null }];
  for (const status of ["DELETED", "ARCHIVED", "WEIRD"]) {
    assert.equal((await setExternalAdSetStatus(W, C, "7", "pause", U, metaPorts({}, make(status)))).ok, false);
  }
  assert.equal((await setExternalAdSetStatus(W, C, "7", "pause", U, metaPorts({}, make("PAUSED")))).ok, false);
  assert.equal((await setExternalAdSetStatus(W, C, "8", "pause", U, metaPorts())).ok, false);
  assert.equal(calls.setStatus.length, 0);
});

test("meta: a failed write is audited and reported, the list hides deleted ad sets, and an unreadable list is not an empty one", async () => {
  const r = await setExternalAdSetStatus(W, C, "7", "pause", U, metaPorts({ setStatus: async () => fail("rate_limited") }));
  assert.equal(r.ok, false);
  assert.deepEqual(calls.audits.map((a) => a.outcome), ["failure"]);
  const sets: MetaCampaignAdSet[] = [
    { id: "7", name: "a", status: "ACTIVE", effectiveStatus: null, accountId: "act_9", campaignId: C, targeting: null },
    { id: "8", name: "b", status: "DELETED", effectiveStatus: null, accountId: "act_9", campaignId: C, targeting: null },
  ];
  const list = await listExternalMetaAdSets(W, C, metaPorts({}, sets));
  assert.ok(list.ok && list.adSets.length === 1);
  const bad = await listExternalMetaAdSets(W, C, metaPorts({ readAdSets: async () => fail("http") }));
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.message, /not the same as there being none/);
});

// ── structure ───────────────────────────────────────────────────────────────

test("structure: audit action registered, nothing stored, route needs confirm and is POST-only, UI takes two presses, page mounts it", () => {
  assert.ok((AUDIT_ACTION_VALUES as readonly string[]).includes("campaign.structure_status_changed"));
  for (const f of ["lib/google-ads/external-adgroups.ts", "lib/meta-ads/external-adsets.ts"]) {
    const src = readFileSync(f, "utf8").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(src, /db\/models/);
    assert.doesNotMatch(src, /fetch\(/);
  }
  const route = readFileSync("app/api/campaigns/discover/structure/route.ts", "utf8"); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.equal((route.match(/confirm: z\.literal\(true\)/g) ?? []).length, 1);
  assert.ok(route.indexOf("await requireWorkspace(") < route.indexOf("bodySchema.safeParse")); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.doesNotMatch(route, /export async function GET/);
  const ui = readFileSync("components/campaigns/ExistingCampaignStructure.tsx", "utf8");
  // Loads once when the page opens (guarded against a double run); Show re-reads.
  assert.match(ui, /started.current/);
  assert.match(ui, /ClosedTool/);
  assert.match(ui, /Confirm — /);
  assert.match(ui, /confirm: true/);
  const page = readFileSync("components/campaigns/ExistingCampaignWorkspace.tsx", "utf8");
  assert.match(page, /<ExistingCampaignStructure\s+campaignId/); // Phase 7: no workspaceId prop (S3)
});
