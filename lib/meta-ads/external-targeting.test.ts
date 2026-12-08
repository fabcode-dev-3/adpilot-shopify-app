import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  listExternalAdSets,
  mergeTargeting,
  summariseAdSet,
  updateExternalAdSetTargeting,
  type ExternalTargetingPorts,
} from "./external-targeting";
import type { MetaCampaignAdSet } from "./api";
import { AUDIT_ACTION_VALUES } from "../domain/vocabulary";

const W = "ws-1";
const U = "user-1";
const C = "111";
const S = "222";

const LIVE_TARGETING = {
  age_min: 25,
  age_max: 45,
  genders: [1],
  geo_locations: { countries: ["GB", "IE"], location_types: ["home", "recent"] },
  interests: [{ id: "6003", name: "Running" }],
  custom_audiences: [{ id: "999" }],
  excluded_custom_audiences: [{ id: "888" }],
  age_range: [25, 45],
  targeting_automation: { advantage_audience: 0 },
};

const adSet = (over: Partial<MetaCampaignAdSet> = {}): MetaCampaignAdSet => ({
  id: S,
  name: "Prospecting",
  status: "ACTIVE",
  effectiveStatus: "ACTIVE",
  accountId: "act_1703782414102306",
  campaignId: C,
  targeting: structuredClone(LIVE_TARGETING),
  ...over,
});

const writes: { validateOnly: boolean; targeting: Record<string, unknown> }[] = [];
const audits: { action: string; outcome: string; detail?: Record<string, unknown> }[] = [];
let unlocked = 0;
const failure = (code: string) => ({ ok: false as const, code, message: `fail ${code}.`, classified: { code } });

function ports(over: Partial<Record<string, unknown>> = {}, sets: MetaCampaignAdSet[] = [adSet()]): ExternalTargetingPorts {
  writes.length = 0;
  audits.length = 0;
  unlocked = 0;
  return {
    now: () => new Date("2026-10-01T00:00:00Z"),
    findConnection: async () => ({ accessTokenEnc: {}, adAccountId: "1703782414102306" }),
    readAdSets: async () => ({ ok: true, value: { adSets: sets, truncated: false } }),
    setTargeting: async (o: { validateOnly?: boolean; targeting: Record<string, unknown> }) => {
      writes.push({ validateOnly: Boolean(o.validateOnly), targeting: o.targeting });
      return { ok: true, value: { success: true } };
    },
    acquireLock: async () => "token",
    releaseLock: async () => {
      unlocked += 1;
    },
    audit: async (e: { action: string; outcome: string; detail?: Record<string, unknown> }) => {
      audits.push({ action: e.action, outcome: e.outcome, detail: e.detail });
    },
    ...over,
  } as unknown as ExternalTargetingPorts;
}

test("summary: age, gender, plain countries are editable; interests and audiences are listed as carried through", () => {
  const s = summariseAdSet(adSet())!;
  assert.equal(s.ageMin, 25);
  assert.equal(s.gender, "male");
  assert.deepEqual(s.countries, ["GB", "IE"]);
  assert.equal(s.geoEditable, true);
  assert.deepEqual(s.alsoTargeted.sort(), ["custom_audiences", "excluded_custom_audiences", "interests"]);
});

test("geography with cities or regions is read-only, with the reason; unreadable targeting is not offered", () => {
  const withCities = summariseAdSet(adSet({ targeting: { ...LIVE_TARGETING, geo_locations: { countries: ["GB"], cities: [{ key: "1" }] } } }))!;
  assert.equal(withCities.geoEditable, false);
  assert.match(withCities.geoNote ?? "", /cities/);
  assert.equal(summariseAdSet(adSet({ targeting: null })), null);
});

test("MERGE: only the changed keys move; every other key is carried through untouched, and the stale age_range echo is dropped", () => {
  const next = mergeTargeting(LIVE_TARGETING, { ageMax: 55, gender: "all", countries: ["US"] });
  assert.equal(next.age_min, 25);
  assert.equal(next.age_max, 55);
  assert.equal("genders" in next, false);
  assert.equal("age_range" in next, false);
  assert.deepEqual((next.geo_locations as { countries: string[]; location_types: string[] }).countries, ["US"]);
  assert.deepEqual((next.geo_locations as { location_types: string[] }).location_types, ["home", "recent"]);
  for (const k of ["interests", "custom_audiences", "excluded_custom_audiences", "targeting_automation"]) {
    assert.deepEqual(next[k], (LIVE_TARGETING as Record<string, unknown>)[k]);
  }
  assert.deepEqual(LIVE_TARGETING.age_min, 25, "the live object is not mutated");
});

test("update: validate-only first, then the write; both carry the FULL merged targeting; one audit row with before and after", async () => {
  const r = await updateExternalAdSetTargeting(W, C, S, { ageMax: 55 }, U, ports());
  assert.ok(r.ok);
  assert.deepEqual(writes.map((w) => w.validateOnly), [true, false]);
  for (const w of writes) {
    assert.equal(w.targeting.age_max, 55);
    assert.deepEqual(w.targeting.interests, LIVE_TARGETING.interests);
    assert.deepEqual(w.targeting.custom_audiences, LIVE_TARGETING.custom_audiences);
  }
  assert.deepEqual(audits.map((a) => [a.action, a.outcome]), [["campaign.targeting_changed", "success"]]);
  assert.match(String(audits[0]!.detail?.before), /Ages 25–45/);
  assert.match(String(audits[0]!.detail?.after), /Ages 25–55/);
  assert.equal(unlocked, 1);
});

test("a country change on an ad set that also targets cities is refused — rewriting would drop them", async () => {
  const set = adSet({ targeting: { ...LIVE_TARGETING, geo_locations: { countries: ["GB"], cities: [{ key: "1" }] } } });
  const r = await updateExternalAdSetTargeting(W, C, S, { countries: ["US"] }, U, ports({}, [set]));
  assert.equal(r.ok === false && r.code, "geo_locked");
  assert.equal(writes.length, 0);
});

test("the under-18 floor applies only when the merchant CHANGES the youngest age; an existing 13+ ad set can still have another field edited", async () => {
  const young = adSet({ targeting: { ...LIVE_TARGETING, age_min: 13, age_range: undefined } });
  const blocked = await updateExternalAdSetTargeting(W, C, S, { ageMin: 16 }, U, ports({}, [young]));
  assert.equal(blocked.ok === false && blocked.code, "age_floor");
  assert.equal(writes.length, 0);
  const ok = await updateExternalAdSetTargeting(W, C, S, { ageMax: 50 }, U, ports({}, [young]));
  assert.ok(ok.ok);
  assert.equal(writes[1]!.targeting.age_min, 13);
});

test("bad ages, an inverted range, gender and country codes are refused before any read", async () => {
  for (const change of [{ ageMax: 66 }, { ageMin: 50, ageMax: 40 }, { ageMin: 30.5 }, { gender: "x" as never }, { countries: ["GBR"] }, { countries: [] }, {}]) {
    assert.equal((await updateExternalAdSetTargeting(W, C, S, change, U, ports())).ok, false);
  }
  assert.equal(writes.length, 0);
});

test("unchanged targeting sends nothing; an ad set not on THIS campaign or account sends nothing", async () => {
  assert.equal((await updateExternalAdSetTargeting(W, C, S, { ageMin: 25, ageMax: 45, gender: "male", countries: ["ie", "gb"] }, U, ports())).ok === false, true);
  assert.equal((await updateExternalAdSetTargeting(W, C, "999", { ageMax: 50 }, U, ports())).ok, false);
  const otherAccount = await updateExternalAdSetTargeting(W, C, S, { ageMax: 50 }, U, ports({}, [adSet({ accountId: "act_555" })]));
  assert.equal(otherAccount.ok === false && otherAccount.code, "account_mismatch");
  const otherCampaign = await updateExternalAdSetTargeting(W, C, S, { ageMax: 50 }, U, ports({}, [adSet({ campaignId: "777" })]));
  assert.equal(otherCampaign.ok, false);
  assert.equal(writes.length, 0);
});

test("a deleted or archived ad set, an unreadable ad-set list, and no connection send nothing", async () => {
  assert.equal((await updateExternalAdSetTargeting(W, C, S, { ageMax: 50 }, U, ports({}, [adSet({ status: "ARCHIVED" })]))).ok, false);
  assert.equal((await updateExternalAdSetTargeting(W, C, S, { ageMax: 50 }, U, ports({ readAdSets: async () => failure("http") }))).ok, false);
  assert.equal((await updateExternalAdSetTargeting(W, C, S, { ageMax: 50 }, U, ports({ findConnection: async () => null }))).ok, false);
  const list = await listExternalAdSets(W, C, ports({ readAdSets: async () => failure("http") }));
  assert.equal(list.ok, false);
  if (!list.ok) assert.match(list.message, /not the same as there being none/);
  assert.equal(writes.length, 0);
});

test("a refused validate-only pass never reaches the real write, is audited, and releases the lock", async () => {
  let n = 0;
  const r = await updateExternalAdSetTargeting(W, C, S, { ageMax: 50 }, U, ports({ setTargeting: async () => { n += 1; return failure("invalid_request"); } }));
  assert.equal(r.ok, false);
  assert.equal(n, 1);
  assert.deepEqual(audits.map((a) => a.outcome), ["failure"]);
  assert.equal(unlocked, 1);
});

test("list hides deleted and archived ad sets", async () => {
  const r = await listExternalAdSets(W, C, ports({}, [adSet(), adSet({ id: "333", status: "DELETED" })]));
  assert.ok(r.ok && r.adSets.length === 1);
});

test("structure: audit action registered, nothing stored, one Graph door, route needs confirm and refuses Google, UI shows now vs after", () => {
  assert.ok((AUDIT_ACTION_VALUES as readonly string[]).includes("campaign.targeting_changed"));
  const src = readFileSync("lib/meta-ads/external-targeting.ts", "utf8").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(src, /db\/models/);
  assert.doesNotMatch(src, /fetch\(/);
  assert.match(src, /structuredClone/);
  const route = readFileSync("app/api/campaigns/discover/targeting/route.ts", "utf8"); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.equal((route.match(/confirm: z\.literal\(true\)/g) ?? []).length, 1);
  assert.ok(route.indexOf("await requireWorkspace(") < route.indexOf("bodySchema.safeParse")); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.match(route, /only available for Meta/);
  assert.doesNotMatch(route, /export async function GET/);
  const ui = readFileSync("components/campaigns/ExistingCampaignTargeting.tsx", "utf8");
  // Loads once when the page opens (guarded against a double run); Show re-reads.
  assert.match(ui, /started.current/);
  assert.match(ui, /ClosedTool/);
  assert.match(ui, /Review change/);
  assert.match(ui, /Confirm — update targeting on Meta/);
  assert.match(ui, /confirm: true/);
  assert.match(ui, /learning phase/);
  const panel = readFileSync("components/campaigns/ExistingCampaignWorkspace.tsx", "utf8");
  assert.match(panel, /<ExistingCampaignTargeting\s+campaignId/); // Phase 7: no workspaceId prop (S3)
});
