import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  addExternalNegatives,
  listExternalNegatives,
  removeExternalNegatives,
  type ExternalNegativesPorts,
  type ExistingNegative,
} from "./external-negatives";
import { AUDIT_ACTION_VALUES } from "../domain/vocabulary";

const W = "ws-1";
const U = "user-1";
const CAMPAIGN = "555";

const calls: { validateOnly: boolean; ops: Record<string, unknown>[] }[] = [];
const audits: { action: string; outcome: string; detail?: Record<string, unknown> }[] = [];
let unlocked = 0;

const failure = (code: string) => ({ ok: false as const, code, message: `fail ${code}.`, classified: { code } });

function ports(over: Partial<Record<string, unknown>> = {}, existing: ExistingNegative[] = [], positives: string[] = ["running shoes", "trail shoes"]): ExternalNegativesPorts {
  calls.length = 0;
  audits.length = 0;
  unlocked = 0;
  return {
    now: () => new Date("2026-10-01T00:00:00Z"),
    findConnection: async () => ({ customerId: "1234567890" }),
    readCampaign: async () => ({ ok: true, campaign: { status: "ENABLED", budgetResourceName: null, budgetMicros: null, budgetShared: false } }),
    readNegatives: async () => ({ ok: true, negatives: existing, truncated: false }),
    readPositives: async () => ({ ok: true, keywords: positives, complete: true }),
    mutate: async (_o: unknown, input: { body: { validateOnly: boolean; mutateOperations: Record<string, unknown>[] } }) => {
      calls.push({ validateOnly: input.body.validateOnly, ops: input.body.mutateOperations });
      return { ok: true, value: { resourceNames: [] } };
    },
    acquireLock: async () => "token",
    releaseLock: async () => {
      unlocked += 1;
    },
    audit: async (e: { action: string; outcome: string; detail?: Record<string, unknown> }) => {
      audits.push({ action: e.action, outcome: e.outcome, detail: e.detail });
    },
    ...over,
  } as unknown as ExternalNegativesPorts;
}

// ── list ────────────────────────────────────────────────────────────────────

test("list returns the live negatives; an unreadable list is an error, never 'none'", async () => {
  const ok = await listExternalNegatives(W, CAMPAIGN, ports({}, [{ criterionId: "1", text: "free", matchType: "broad" }]));
  assert.ok(ok.ok && ok.negatives.length === 1);

  const bad = await listExternalNegatives(W, CAMPAIGN, ports({ readNegatives: async () => failure("http") }));
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.message, /not the same as there being none/);
});

// ── add ─────────────────────────────────────────────────────────────────────

test("add: validate-only first, then ONE atomic real mutate with the right criterion shape, then one audit row", async () => {
  const r = await addExternalNegatives(W, CAMPAIGN, [{ text: "free", matchType: "phrase" }, { text: "cheap", matchType: "exact" }], U, ports());
  assert.ok(r.ok && r.added === 2);
  assert.deepEqual(calls.map((c) => c.validateOnly), [true, false]);
  const op = (calls[1]!.ops[0] as { campaignCriterionOperation: { create: Record<string, unknown> } }).campaignCriterionOperation.create;
  assert.equal(op.campaign, "customers/1234567890/campaigns/555");
  assert.equal(op.negative, true);
  assert.deepEqual(op.keyword, { text: "free", matchType: "PHRASE" });
  assert.equal(calls[1]!.ops.length, 2);
  assert.deepEqual(audits.map((a) => [a.action, a.outcome]), [["campaign.negatives_changed", "success"]]);
  assert.equal(unlocked, 1);
});

test("add: a negative that would switch off the campaign's OWN keyword is refused — and so is the whole request", async () => {
  const r = await addExternalNegatives(
    W, CAMPAIGN,
    [{ text: "cheap", matchType: "phrase" }, { text: "running shoes", matchType: "phrase" }],
    U, ports(),
  );
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.code, "refused");
    assert.equal(r.rejected?.length, 1);
    assert.equal(r.rejected?.[0]!.rejection, "matches_own_keyword");
    assert.ok(r.rejected?.[0]!.examples.includes("running shoes"));
  }
  assert.equal(calls.length, 0, "no partial subset is sent");
  assert.equal(audits.length, 0);
});

test("add: a duplicate of an existing negative is refused", async () => {
  const r = await addExternalNegatives(W, CAMPAIGN, [{ text: "free", matchType: "broad" }], U,
    ports({}, [{ criterionId: "1", text: "free", matchType: "broad" }]));
  assert.equal(r.ok, false);
  assert.equal(calls.length, 0);
});

test("add: if the campaign's own keywords cannot be read in full, NOTHING is added ('could not check' is not 'safe')", async () => {
  const failed = await addExternalNegatives(W, CAMPAIGN, [{ text: "free", matchType: "phrase" }], U,
    ports({ readPositives: async () => failure("http") }));
  assert.equal(failed.ok, false);
  const incomplete = await addExternalNegatives(W, CAMPAIGN, [{ text: "free", matchType: "phrase" }], U,
    ports({ readPositives: async () => ({ ok: true, keywords: [], complete: false }) }));
  assert.equal(incomplete.ok, false);
  const existingFailed = await addExternalNegatives(W, CAMPAIGN, [{ text: "free", matchType: "phrase" }], U,
    ports({ readNegatives: async () => failure("http") }));
  assert.equal(existingFailed.ok, false);
  assert.equal(calls.length, 0);
});

test("add: the per-campaign ceiling, the per-request cap and invalid input never reach Google", async () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ criterionId: String(i + 1), text: `neg${i}`, matchType: "phrase" as const }));
  const full = await addExternalNegatives(W, CAMPAIGN, [{ text: "free", matchType: "phrase" }], U, ports({}, many));
  assert.equal(full.ok === false && full.code, "at_ceiling");

  const tooMany = await addExternalNegatives(W, CAMPAIGN, Array.from({ length: 21 }, (_, i) => ({ text: `n${i}`, matchType: "phrase" as const })), U, ports());
  assert.equal(tooMany.ok === false && tooMany.code, "too_many");

  const empty = await addExternalNegatives(W, CAMPAIGN, [], U, ports());
  assert.equal(empty.ok === false && empty.code, "empty");

  const badType = await addExternalNegatives(W, CAMPAIGN, [{ text: "x", matchType: "weird" as never }], U, ports());
  assert.equal(badType.ok === false && badType.code, "bad_match_type");
  assert.equal(calls.length, 0);
});

test("add: if Google refuses the validate-only pass the real mutate is never sent, and a failure is audited", async () => {
  let n = 0;
  const r = await addExternalNegatives(W, CAMPAIGN, [{ text: "free", matchType: "phrase" }], U, ports({
    mutate: async () => {
      n += 1;
      return failure("http");
    },
  }));
  assert.equal(r.ok, false);
  assert.equal(n, 1);
  assert.deepEqual(audits.map((a) => a.outcome), ["failure"]);
});

test("add and remove: a removed or missing campaign, or an unreadable one, sends nothing", async () => {
  for (const readCampaign of [
    async () => ({ ok: true, campaign: { status: "REMOVED", budgetResourceName: null, budgetMicros: null, budgetShared: false } }),
    async () => ({ ok: true, campaign: null }),
    async () => ({ ok: false, code: "http", message: "no." }),
  ]) {
    const a = await addExternalNegatives(W, CAMPAIGN, [{ text: "free", matchType: "phrase" }], U, ports({ readCampaign }));
    const r = await removeExternalNegatives(W, CAMPAIGN, ["9"], U, ports({ readCampaign }));
    assert.equal(a.ok, false);
    assert.equal(r.ok, false);
  }
  assert.equal(calls.length, 0);
});

// ── remove ──────────────────────────────────────────────────────────────────

test("remove: only an id the live read of THIS campaign returned; the resource name carries the campaign", async () => {
  const live = [{ criterionId: "11", text: "free", matchType: "phrase" as const }, { criterionId: "12", text: "cheap", matchType: "broad" as const }];
  const ok = await removeExternalNegatives(W, CAMPAIGN, ["11", "12"], U, ports({}, live));
  assert.ok(ok.ok && ok.removed === 2);
  assert.deepEqual(calls.map((c) => c.validateOnly), [true, false]);
  assert.deepEqual(
    calls[1]!.ops.map((o) => (o as { campaignCriterionOperation: { remove: string } }).campaignCriterionOperation.remove),
    ["customers/1234567890/campaignCriteria/555~11", "customers/1234567890/campaignCriteria/555~12"],
  );
  assert.deepEqual(audits[0]!.detail?.keywords, ["free", "cheap"]);

  const foreign = await removeExternalNegatives(W, CAMPAIGN, ["99"], U, ports({}, live));
  assert.equal(foreign.ok === false && foreign.code, "not_found");
  assert.equal(calls.length, 0);
});

test("remove: malformed, empty and oversized id lists are refused before any read", async () => {
  for (const ids of [[], ["abc"], ["1; DROP"], Array.from({ length: 21 }, (_, i) => String(i + 1))]) {
    const r = await removeExternalNegatives(W, CAMPAIGN, ids, U, ports());
    assert.equal(r.ok, false);
  }
  assert.equal(calls.length, 0);
});

test("the lock is released after every outcome", async () => {
  await addExternalNegatives(W, CAMPAIGN, [{ text: "running shoes", matchType: "phrase" }], U, ports());
  assert.equal(unlocked, 1);
  await removeExternalNegatives(W, CAMPAIGN, ["1"], U, ports());
  assert.equal(unlocked, 1);
});

// ── structure ───────────────────────────────────────────────────────────────

test("the audit action exists in the vocabulary, and nothing is stored beyond the audit row", () => {
  assert.ok((AUDIT_ACTION_VALUES as readonly string[]).includes("campaign.negatives_changed"));
  const src = readFileSync("lib/google-ads/external-negatives.ts", "utf8").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(src, /db\/models/);
  assert.doesNotMatch(src, /db\/repo\/(campaigns|reports|campaign-structure|campaign-build|pipelines)/);
  assert.match(src, /filterSelfBlocking/);
});

test("the route needs confirm:true for add and remove, authorizes first, refuses Meta, and is POST-only", () => {
  const src = readFileSync("app/api/campaigns/discover/negatives/route.ts", "utf8"); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.equal((src.match(/confirm: z\.literal\(true\)/g) ?? []).length, 2);
  assert.ok(src.indexOf("await requireWorkspace(") < src.indexOf("bodySchema.safeParse")); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.match(src, /only available for Google Ads/);
  assert.doesNotMatch(src, /export async function GET/);
});

test("the UI takes two presses, fetches on a click, and re-reads the list after a change", () => {
  const src = readFileSync("components/campaigns/ExistingCampaignNegatives.tsx", "utf8");
  // Loads once when the page opens (guarded against a double run); Show re-reads.
  assert.match(src, /started.current/);
  assert.match(src, /ClosedTool/);
  assert.match(src, /Confirm — add/);
  assert.match(src, /Confirm — remove/);
  assert.match(src, /confirm: true/);
  // After a successful change the list is a fresh read, never a local guess.
  assert.match(src, /reply\.message \?\? "Added\."[\s\S]*?await load\(\)/);
  assert.match(src, /reply\.message \?\? "Removed\."[\s\S]*?await load\(\)/);
  const panel = readFileSync("components/campaigns/ExistingCampaignWorkspace.tsx", "utf8");
  assert.match(panel, /<ExistingCampaignNegatives\s+campaignId/); // Phase 7: no workspaceId prop (S3)
});
