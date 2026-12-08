import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { listExternalAds, updateExternalAdCopy, type ExistingAd, type ExternalAdsPorts } from "./external-ads";
import { AUDIT_ACTION_VALUES } from "../domain/vocabulary";

const W = "ws-1";
const U = "user-1";
const C = "555";

const H = ["Running shoes", "Trail shoes", "Free returns"];
const D = ["Shop our range of running shoes today", "Comfortable shoes for every distance"];
const AD: ExistingAd = { adId: "900", adGroupId: "7", adGroupName: "Shoes", status: "ENABLED", headlines: H, descriptions: D, hasPins: false };

const calls: { validateOnly: boolean; ops: Record<string, unknown>[] }[] = [];
const audits: { action: string; outcome: string; detail?: Record<string, unknown> }[] = [];
let unlocked = 0;
const failure = (code: string) => ({ ok: false as const, code, message: `fail ${code}.`, classified: { code } });

function ports(over: Partial<Record<string, unknown>> = {}, ads: ExistingAd[] = [AD]): ExternalAdsPorts {
  calls.length = 0;
  audits.length = 0;
  unlocked = 0;
  return {
    now: () => new Date("2026-10-01T00:00:00Z"),
    findConnection: async () => ({ customerId: "1234567890" }),
    readCampaign: async () => ({ ok: true, campaign: { status: "ENABLED", budgetResourceName: null, budgetMicros: null, budgetShared: false } }),
    readAds: async () => ({ ok: true, ads, truncated: false }),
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
  } as unknown as ExternalAdsPorts;
}

const NEW_H = ["Running shoes UK", "Trail shoes", "Free returns"];

test("list: live RSAs; an unreadable list is an error, never 'none'", async () => {
  const ok = await listExternalAds(W, C, ports());
  assert.ok(ok.ok && ok.ads.length === 1);
  const bad = await listExternalAds(W, C, ports({ readAds: async () => failure("http") }));
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.message, /not the same as there being none/);
});

test("update: validate-only then one mutate with the right ad update shape, and an audit row holding before and after", async () => {
  const r = await updateExternalAdCopy(W, C, "900", { headlines: NEW_H, descriptions: D }, U, ports());
  assert.ok(r.ok);
  assert.deepEqual(calls.map((c) => c.validateOnly), [true, false]);
  const op = (calls[1]!.ops[0] as { adOperation: { update: Record<string, unknown>; updateMask: string } }).adOperation;
  assert.equal(op.update.resourceName, "customers/1234567890/ads/900");
  assert.equal(op.updateMask, "responsive_search_ad.headlines,responsive_search_ad.descriptions");
  assert.deepEqual((op.update.responsiveSearchAd as { headlines: unknown[] }).headlines[0], { text: "Running shoes UK" });
  assert.deepEqual(audits.map((a) => [a.action, a.outcome]), [["campaign.ad_copy_changed", "success"]]);
  assert.deepEqual((audits[0]!.detail?.before as { headlines: string[] }).headlines, H);
  assert.deepEqual((audits[0]!.detail?.after as { headlines: string[] }).headlines, NEW_H);
  assert.equal(unlocked, 1);
});

test("the merchant's words are validated, never fixed: every problem is returned and nothing is sent", async () => {
  const r = await updateExternalAdCopy(W, C, "900", { headlines: ["x".repeat(31), "Dup", "dup"], descriptions: ["one"] }, U, ports());
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.code, "invalid_copy");
    assert.ok((r.problems?.length ?? 0) >= 3);
  }
  assert.equal(calls.length, 0);
});

test("an ad with pinned assets is refused rather than having its pins moved", async () => {
  const r = await updateExternalAdCopy(W, C, "900", { headlines: NEW_H, descriptions: D }, U, ports({}, [{ ...AD, hasPins: true }]));
  assert.equal(r.ok === false && r.code, "pinned");
  assert.equal(calls.length, 0);
});

test("unchanged text (judged against the LIVE ad, whitespace aside) sends nothing", async () => {
  const r = await updateExternalAdCopy(W, C, "900", { headlines: H.map((h) => `  ${h} `), descriptions: D }, U, ports());
  assert.equal(r.ok === false && r.code, "no_change");
  assert.equal(calls.length, 0);
});

test("an ad not on THIS campaign, or a malformed id, sends nothing", async () => {
  assert.equal((await updateExternalAdCopy(W, C, "123", { headlines: NEW_H, descriptions: D }, U, ports())).ok, false);
  assert.equal((await updateExternalAdCopy(W, C, "abc", { headlines: NEW_H, descriptions: D }, U, ports())).ok, false);
  assert.equal(calls.length, 0);
});

test("a failed validate-only pass never reaches the real mutate, is audited, and releases the lock", async () => {
  let n = 0;
  const r = await updateExternalAdCopy(W, C, "900", { headlines: NEW_H, descriptions: D }, U, ports({ mutate: async () => { n += 1; return failure("http"); } }));
  assert.equal(r.ok, false);
  assert.equal(n, 1);
  assert.deepEqual(audits.map((a) => a.outcome), ["failure"]);
  assert.equal(unlocked, 1);
});

test("a removed, missing or unreadable campaign, or an unreadable ad list, sends nothing", async () => {
  for (const over of [
    { readCampaign: async () => ({ ok: true, campaign: { status: "REMOVED", budgetResourceName: null, budgetMicros: null, budgetShared: false } }) },
    { readCampaign: async () => ({ ok: true, campaign: null }) },
    { readCampaign: async () => ({ ok: false, code: "http", message: "no." }) },
    { readAds: async () => failure("http") },
  ]) {
    assert.equal((await updateExternalAdCopy(W, C, "900", { headlines: NEW_H, descriptions: D }, U, ports(over))).ok, false);
  }
  assert.equal(calls.length, 0);
});

test("structure: audit action registered, nothing stored, route needs confirm and refuses Meta, UI shows old and new before the second press", () => {
  assert.ok((AUDIT_ACTION_VALUES as readonly string[]).includes("campaign.ad_copy_changed"));
  const src = readFileSync("lib/google-ads/external-ads.ts", "utf8").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(src, /db\/models/);
  assert.doesNotMatch(src, /db\/repo\/(campaigns|reports|campaign-structure|campaign-build|pipelines)/);
  assert.match(src, /validateRsaAssets/);
  const route = readFileSync("app/api/campaigns/discover/ads/route.ts", "utf8"); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.equal((route.match(/confirm: z\.literal\(true\)/g) ?? []).length, 1);
  assert.ok(route.indexOf("await requireWorkspace(") < route.indexOf("bodySchema.safeParse")); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.match(route, /only available for Google Ads/);
  assert.doesNotMatch(route, /export async function GET/);
  const ui = readFileSync("components/campaigns/ExistingCampaignAdCopy.tsx", "utf8");
  // Loads once when the page opens (guarded against a double run); Show re-reads.
  assert.match(ui, /started.current/);
  assert.match(ui, /ClosedTool/);
  assert.match(ui, /Review change/);
  assert.match(ui, /Confirm — update ad/);
  assert.match(ui, /confirm: true/);
  assert.match(ui, /never restore/i);
  const panel = readFileSync("components/campaigns/ExistingCampaignWorkspace.tsx", "utf8");
  assert.match(panel, /<ExistingCampaignAdCopy\s+campaignId/); // Phase 7: no workspaceId prop (S3)
});
