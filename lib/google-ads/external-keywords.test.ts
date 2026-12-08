import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  addExternalKeywords,
  changeExternalKeywords,
  listExternalKeywords,
  type ExistingKeyword,
  type ExternalKeywordsPorts,
} from "./external-keywords";
import { AUDIT_ACTION_VALUES } from "../domain/vocabulary";

const W = "ws-1";
const U = "user-1";
const C = "555";

const KW: ExistingKeyword[] = [
  { criterionId: "11", adGroupId: "7", adGroupName: "Shoes", text: "running shoes", matchType: "phrase", status: "ENABLED" },
  { criterionId: "12", adGroupId: "7", adGroupName: "Shoes", text: "trail shoes", matchType: "exact", status: "PAUSED" },
];

const calls: { validateOnly: boolean; ops: Record<string, unknown>[] }[] = [];
const audits: { action: string; outcome: string; detail?: Record<string, unknown> }[] = [];
let unlocked = 0;
const failure = (code: string) => ({ ok: false as const, code, message: `fail ${code}.`, classified: { code } });

function ports(over: Partial<Record<string, unknown>> = {}, keywords = KW, negatives: { criterionId: string; text: string; matchType: string }[] = []): ExternalKeywordsPorts {
  calls.length = 0;
  audits.length = 0;
  unlocked = 0;
  return {
    now: () => new Date("2026-10-01T00:00:00Z"),
    findConnection: async () => ({ customerId: "1234567890" }),
    readCampaign: async () => ({ ok: true, campaign: { status: "ENABLED", budgetResourceName: null, budgetMicros: null, budgetShared: false } }),
    readKeywords: async () => ({ ok: true, keywords, truncated: false }),
    readNegatives: async () => ({ ok: true, negatives, truncated: false }),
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
  } as unknown as ExternalKeywordsPorts;
}

test("list: live keywords; an unreadable list is an error, never 'none'", async () => {
  const ok = await listExternalKeywords(W, C, ports());
  assert.ok(ok.ok && ok.keywords.length === 2);
  const bad = await listExternalKeywords(W, C, ports({ readKeywords: async () => failure("http") }));
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.message, /not the same as there being none/);
});

test("pause: validate-only then one atomic mutate; the ad group comes from the LIVE read; one audit row", async () => {
  const r = await changeExternalKeywords(W, C, "pause", ["11"], U, ports());
  assert.ok(r.ok && r.changed === 1);
  assert.deepEqual(calls.map((c) => c.validateOnly), [true, false]);
  const op = calls[1]!.ops[0] as { adGroupCriterionOperation: { update: Record<string, unknown>; updateMask: string } };
  assert.equal(op.adGroupCriterionOperation.update.resourceName, "customers/1234567890/adGroupCriteria/7~11");
  assert.equal(op.adGroupCriterionOperation.update.status, "PAUSED");
  assert.equal(op.adGroupCriterionOperation.updateMask, "status");
  assert.deepEqual(audits.map((a) => [a.action, a.outcome]), [["campaign.keywords_changed", "success"]]);
  assert.equal(unlocked, 1);
});

test("enable and remove use the right operation shapes", async () => {
  await changeExternalKeywords(W, C, "enable", ["12"], U, ports());
  const en = calls[1]!.ops[0] as { adGroupCriterionOperation: { update: { status: string } } };
  assert.equal(en.adGroupCriterionOperation.update.status, "ENABLED");
  await changeExternalKeywords(W, C, "remove", ["11", "12"], U, ports());
  assert.deepEqual(
    calls[1]!.ops.map((o) => (o as { adGroupCriterionOperation: { remove: string } }).adGroupCriterionOperation.remove),
    ["customers/1234567890/adGroupCriteria/7~11", "customers/1234567890/adGroupCriteria/7~12"],
  );
});

test("a keyword not on THIS campaign, malformed ids and an already-applied status send nothing", async () => {
  const foreign = await changeExternalKeywords(W, C, "pause", ["99"], U, ports());
  assert.equal(foreign.ok === false && foreign.code, "not_found");
  const same = await changeExternalKeywords(W, C, "pause", ["12"], U, ports());
  assert.equal(same.ok === false && same.code, "no_change");
  for (const ids of [[], ["abc"], Array.from({ length: 21 }, (_, i) => String(i + 1))]) {
    assert.equal((await changeExternalKeywords(W, C, "pause", ids, U, ports())).ok, false);
  }
  assert.equal(calls.length, 0);
});

test("add: creates ENABLED keywords in an ad group the live read returned", async () => {
  const r = await addExternalKeywords(W, C, [{ adGroupId: "7", text: "  waterproof shoes ", matchType: "exact" }], U, ports());
  assert.ok(r.ok && r.added === 1);
  assert.deepEqual(calls.map((c) => c.validateOnly), [true, false]);
  const create = (calls[1]!.ops[0] as { adGroupCriterionOperation: { create: Record<string, unknown> } }).adGroupCriterionOperation.create;
  assert.equal(create.adGroup, "customers/1234567890/adGroups/7");
  assert.equal(create.status, "ENABLED");
  assert.deepEqual(create.keyword, { text: "waterproof shoes", matchType: "EXACT" });
});

test("add: duplicates, an unknown ad group, symbols and a clashing negative are refused — and so is the whole request", async () => {
  const r = await addExternalKeywords(
    W, C,
    [
      { adGroupId: "7", text: "new thing", matchType: "phrase" },
      { adGroupId: "7", text: "Running  Shoes", matchType: "phrase" },
      { adGroupId: "8", text: "other", matchType: "phrase" },
      { adGroupId: "7", text: "bad!", matchType: "phrase" },
      { adGroupId: "7", text: "free", matchType: "phrase" },
    ],
    U,
    ports({}, KW, [{ criterionId: "1", text: "free", matchType: "phrase" }]),
  );
  assert.equal(r.ok, false);
  if (!r.ok) assert.deepEqual(r.rejected?.map((x) => x.reason), ["duplicate", "unknown_ad_group", "invalid", "blocked_by_negative"]);
  assert.equal(calls.length, 0, "no partial subset is sent");
});

test("add: unreadable keywords or negatives, or truncated reads, add nothing", async () => {
  const item = [{ adGroupId: "7", text: "new", matchType: "phrase" as const }];
  for (const over of [
    { readKeywords: async () => failure("http") },
    { readNegatives: async () => failure("http") },
    { readKeywords: async () => ({ ok: true, keywords: KW, truncated: true }) },
  ]) {
    assert.equal((await addExternalKeywords(W, C, item, U, ports(over))).ok, false);
  }
  assert.equal(calls.length, 0);
});

test("a failed validate-only pass never reaches the real mutate, and is audited", async () => {
  let n = 0;
  const r = await changeExternalKeywords(W, C, "remove", ["11"], U, ports({ mutate: async () => { n += 1; return failure("http"); } }));
  assert.equal(r.ok, false);
  assert.equal(n, 1);
  assert.deepEqual(audits.map((a) => a.outcome), ["failure"]);
  assert.equal(unlocked, 1);
});

test("a removed, missing or unreadable campaign sends nothing", async () => {
  for (const readCampaign of [
    async () => ({ ok: true, campaign: { status: "REMOVED", budgetResourceName: null, budgetMicros: null, budgetShared: false } }),
    async () => ({ ok: true, campaign: null }),
    async () => ({ ok: false, code: "http", message: "no." }),
  ]) {
    assert.equal((await changeExternalKeywords(W, C, "pause", ["11"], U, ports({ readCampaign }))).ok, false);
    assert.equal((await addExternalKeywords(W, C, [{ adGroupId: "7", text: "x", matchType: "phrase" }], U, ports({ readCampaign }))).ok, false);
  }
  assert.equal(calls.length, 0);
});

test("structure: audit action registered, nothing stored, route needs confirm and refuses Meta", () => {
  assert.ok((AUDIT_ACTION_VALUES as readonly string[]).includes("campaign.keywords_changed"));
  const src = readFileSync("lib/google-ads/external-keywords.ts", "utf8").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(src, /db\/models/);
  assert.doesNotMatch(src, /db\/repo\/(campaigns|reports|campaign-structure|campaign-build|pipelines)/);
  const route = readFileSync("app/api/campaigns/discover/keywords/route.ts", "utf8"); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.equal((route.match(/confirm: z\.literal\(true\)/g) ?? []).length, 2);
  assert.ok(route.indexOf("await requireWorkspace(") < route.indexOf("bodySchema.safeParse")); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.match(route, /only available for Google Ads/);
  assert.doesNotMatch(route, /export async function GET/);
});

test("the UI takes two presses, fetches on a click, warns before a permanent remove, and re-reads after a change", () => {
  const src = readFileSync("components/campaigns/ExistingCampaignKeywords.tsx", "utf8");
  // Loads once when the page opens (guarded against a double run); Show re-reads.
  assert.match(src, /started.current/);
  assert.match(src, /ClosedTool/);
  assert.match(src, /Confirm — pause/);
  assert.match(src, /Confirm — remove permanently/);
  assert.match(src, /Removing is permanent/);
  assert.match(src, /confirm: true/);
  assert.match(src, /setNotice\(\{ tone: "success"[\s\S]*?await load\(\)/);
  const panel = readFileSync("components/campaigns/ExistingCampaignWorkspace.tsx", "utf8");
  assert.match(panel, /<ExistingCampaignKeywords\s+campaignId/); // Phase 7: no workspaceId prop (S3)
});
