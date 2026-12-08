import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { selectedMetaPixel } from "./pixel";
import { parsePixelList } from "./api";
import {
  metaObjectiveAvailability,
  metaObjectiveOptions,
  metaObjectivePrerequisite,
  metaObjectiveSelectable,
} from "./objectives";
import { buildMetaLaunchPlan, isSendableMetaPlan, type MetaLaunchPlanInput } from "./campaign-plan";
import { MICROS_PER_UNIT } from "./budget";
import { toPublicMetaConnection } from "../workspace/serialize";
import type { MetaAdsConnectionAttrs } from "../db/models";

// ─────────────────────────────────────────────────────────────────────────────
// THE META PIXEL for Sales: discovery, selection, and the launch wiring.
// ─────────────────────────────────────────────────────────────────────────────

const PIXEL = "1122334455";

// ── which Pixel counts as selected ──────────────────────────────────────────

test("a Pixel counts ONLY while it is verified for the CURRENT ad account", () => {
  assert.deepEqual(
    selectedMetaPixel({ adAccountId: "123", pixelId: PIXEL, pixelName: "Store", pixelAdAccountId: "123" }),
    { pixelId: PIXEL, pixelName: "Store" },
  );
  // `act_` prefix differences are the same account.
  assert.ok(selectedMetaPixel({ adAccountId: "act_123", pixelId: PIXEL, pixelAdAccountId: "123" }));
  // The ad account changed after the Pixel was chosen → it no longer counts.
  assert.equal(selectedMetaPixel({ adAccountId: "999", pixelId: PIXEL, pixelAdAccountId: "123" }), null);
  // Nothing half-set counts.
  assert.equal(selectedMetaPixel({ adAccountId: "123", pixelId: PIXEL }), null);
  assert.equal(selectedMetaPixel({ adAccountId: "123", pixelAdAccountId: "123" }), null);
  assert.equal(selectedMetaPixel({ pixelId: PIXEL, pixelAdAccountId: "123" }), null);
});

test("the client sees the Pixel only when it counts — the serializer uses the same rule", () => {
  const base = {
    _id: "c",
    workspaceId: "ws",
    status: "connected",
    connectedAt: new Date(),
    connectedByUserId: "u",
    updatedAt: new Date(),
    adAccountId: "123",
    pixelId: PIXEL,
    pixelName: "Store pixel",
  } as unknown as MetaAdsConnectionAttrs;
  const same = toPublicMetaConnection({ ...base, pixelAdAccountId: "123" } as MetaAdsConnectionAttrs);
  const moved = toPublicMetaConnection({ ...base, pixelAdAccountId: "777" } as MetaAdsConnectionAttrs);
  assert.equal(same.pixelId, PIXEL);
  assert.equal(same.pixelName, "Store pixel");
  assert.equal(moved.pixelId, null);
  assert.equal(moved.pixelName, null);
  // The ad-account id's own field names are never reused for the Pixel.
  assert.equal("pixelAdAccountId" in same, false);
});

// ── the Graph list parser: real rows only ───────────────────────────────────

test("adspixels rows: real ids kept, junk dropped, flags read — never invented", () => {
  const pixels = parsePixelList({
    data: [
      { id: PIXEL, name: "Store pixel", last_fired_time: "2026-09-20T10:00:00+0000", is_unavailable: false },
      { id: "998877", name: "", is_unavailable: true },
      { id: "not-a-number", name: "x" },
      null,
      { name: "no id" },
    ],
  });
  assert.deepEqual(pixels, [
    { id: PIXEL, name: "Store pixel", lastFiredTime: "2026-09-20T10:00:00+0000", unavailable: false },
    { id: "998877", name: null, lastFiredTime: null, unavailable: true },
  ]);
  assert.deepEqual(parsePixelList({ data: [] }), []);
  assert.throws(() => parsePixelList({}), "a body with no data array is malformed, not 'no Pixels'");
});

// ── objectives: selection vs launch ─────────────────────────────────────────

test("SALES LAUNCHES ONLY WITH A SELECTED PIXEL; Traffic never needs one; Leads stays refused", () => {
  assert.equal(metaObjectiveAvailability("sales").available, false);
  assert.equal(metaObjectiveAvailability("sales", { pixelId: null }).available, false);
  assert.deepEqual(metaObjectiveAvailability("sales", { pixelId: PIXEL }), { available: true, reason: null });
  assert.equal(metaObjectiveAvailability("website_traffic").available, true);
  assert.equal(metaObjectiveAvailability("website_traffic", { pixelId: PIXEL }).available, true);
  // A Pixel does not unlock Leads — it needs a lead form, not a Pixel.
  assert.equal(metaObjectiveAvailability("leads", { pixelId: PIXEL }).available, false);
  assert.equal(metaObjectiveSelectable("leads").available, false);
});

test("the Sales refusal names the Pixel STEP, and still says what works", () => {
  const reason = metaObjectiveAvailability("sales").reason ?? "";
  assert.match(reason, /Meta Pixel/);
  assert.match(reason, /Settings → Meta Ads/);
  assert.match(reason, /Website traffic/);
  assert.match(reason, /Google .* unaffected/);
  assert.doesNotMatch(reason, /not supported|limitation here/i, "a Pixel CAN now be selected");
});

test("the Sales prerequisite disappears once a Pixel is selected — in the picker's options too", () => {
  assert.ok(metaObjectivePrerequisite("sales"));
  assert.equal(metaObjectivePrerequisite("sales", { pixelId: PIXEL }), null);
  const withPixel = metaObjectiveOptions({ pixelId: PIXEL }).find((o) => o.objective === "sales");
  const without = metaObjectiveOptions().find((o) => o.objective === "sales");
  assert.equal(withPixel?.prerequisite, null);
  assert.ok(without?.prerequisite);
  // Selection never depended on the Pixel.
  assert.equal(withPixel?.availability.available, true);
  assert.equal(without?.availability.available, true);
});

// ── the launch plan ─────────────────────────────────────────────────────────

const INPUT: MetaLaunchPlanInput = {
  adAccountId: "act_1234567890",
  pageId: "9876543210",
  currencyCode: "INR",
  metaPipelineId: "b1f3c2d4-0000-4000-8000-000000000001",
  pipelineName: "Diwali wall art",
  objective: "website_traffic",
  budgetDailyMicros: 500 * MICROS_PER_UNIT,
  locationCode: 2356,
  creative: {
    primaryText: "Handmade wall art, framed and ready to hang.",
    headline: "Framed wall art",
    description: "Free delivery",
    callToAction: "SHOP_NOW",
    linkUrl: "https://example.com/wall-art",
    imageHash: "abc123hash",
  },
};

const adSetParams = (plan: ReturnType<typeof buildMetaLaunchPlan>) =>
  plan.steps.find((step) => step.kind === "ad_set")?.params ?? {};

test("SALES + PIXEL: sendable, OUTCOME_SALES, and the ad set names the Pixel and PURCHASE", () => {
  const plan = buildMetaLaunchPlan({ ...INPUT, objective: "sales", pixelId: PIXEL });
  assert.deepEqual(plan.problems, []);
  assert.equal(isSendableMetaPlan(plan), true);
  assert.equal(plan.summary.objective, "OUTCOME_SALES");
  assert.equal(plan.summary.optimizationGoal, "OFFSITE_CONVERSIONS");
  assert.equal(plan.summary.pixelId, PIXEL);
  assert.deepEqual(adSetParams(plan).promoted_object, {
    pixel_id: PIXEL,
    custom_event_type: "PURCHASE",
  });
});

test("SALES WITHOUT A PIXEL IS STILL REFUSED — launch safety is not weakened", () => {
  const plan = buildMetaLaunchPlan({ ...INPUT, objective: "sales" });
  assert.equal(isSendableMetaPlan(plan), false);
  assert.ok(plan.problems.some((p) => p.kind === "objective_unavailable"));
  assert.equal("promoted_object" in adSetParams(plan), false);
});

test("TRAFFIC IS UNCHANGED: no promoted_object even when a Pixel is selected", () => {
  const before = buildMetaLaunchPlan(INPUT);
  const withPixel = buildMetaLaunchPlan({ ...INPUT, pixelId: PIXEL });
  assert.deepEqual(adSetParams(withPixel), adSetParams(before));
  assert.equal("promoted_object" in adSetParams(withPixel), false);
  assert.equal(withPixel.summary.pixelId, null);
  assert.deepEqual(withPixel.problems, []);
});

// ── structural: the boundary, the routes, the transport ─────────────────────

const ROOT = join(import.meta.dirname, "..", "..");
const code = (rel: string) =>
  readFileSync(join(ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");

test("A PIXEL PERMISSION REFUSAL NEVER BREAKS THE META CONNECTION (Traffic keeps working)", () => {
  const creds = code("lib/meta-ads/credentials.ts");
  // Only permission codes are local, and only when asked for; a dead token still degrades.
  assert.match(creds, /options\?\.localPermissionFailures === true &&/);
  assert.match(creds, /classified\.code === "permission_denied" \|\| classified\.code === "insufficient_scope"/);
  assert.match(creds, /if \(!local\) \{\s*await markMetaError/);
  // Exactly ONE caller opts in: the Pixel list. Every other Graph call is unchanged.
  const api = code("lib/meta-ads/api.ts");
  const optIns = api.match(/localPermissionFailures: true/g) ?? [];
  assert.equal(optIns.length, 1);
  const fn = api.slice(api.indexOf("export async function listAdAccountPixels"));
  assert.match(fn.slice(0, 600), /localPermissionFailures: true/);
});

test("the Pixel list uses the EXISTING grant — no new permission is requested", () => {
  const scopes = code("lib/meta-ads/scopes.ts");
  assert.doesNotMatch(scopes, /ads_read|pixel|dataset|events/i);
});

test("POST re-reads the ad account's Pixels BEFORE storing — a client id is never trusted", () => {
  const route = code("app/api/connections/meta/pixels/route.ts");
  const post = route.slice(route.indexOf("export async function POST"), route.indexOf("export async function DELETE"));
  assert.ok(post.indexOf("listAdAccountPixels(") > 0);
  assert.ok(post.indexOf("listAdAccountPixels(") < post.indexOf("setMetaPixel("));
  assert.match(post, /pixel\.unavailable/);
  assert.match(post, /adAccountId: connection\.adAccountId/, "stored with the ad account it was verified for");
});

test("the launch assembly sends only the Pixel that counts for this ad account", () => {
  const launch = code("lib/meta-ads/launch.ts");
  assert.match(launch, /pixelId: selectedMetaPixel\(connection\)\?\.pixelId \?\? null/);
});

// ── ONE CLICK LOADS ALL META ASSETS (2026-09-28) ─────────────────────────────

const PICKER_FILE = "components/settings/MetaAccountPicker.tsx";
const PIXELS_ROUTE = "app/api/connections/meta/pixels/route.ts";

function slice(text: string, from: string, to: string): string {
  const start = text.indexOf(from);
  assert.ok(start >= 0, `missing ${from}`);
  const end = text.indexOf(to, start + from.length);
  return text.slice(start, end < 0 ? undefined : end);
}

test("ONE load button — 'Load Meta assets' — and no separate Pixel or account load", () => {
  const picker = code(PICKER_FILE);
  assert.match(picker, />\s*Load Meta assets\s*</);
  assert.doesNotMatch(picker, /Load Pixels|Load ad accounts and Pages|Change Pixel/);
  assert.equal([...picker.matchAll(/onClick=\{\(\) => void load\(\)\}/g)].length, 2, "the load button and the reload — nothing else");
  assert.equal(existsSync(join(ROOT, "components/settings/MetaPixelPicker.tsx")), false, "the second picker is gone");
  const page = code("app/app/connections/meta/page.tsx");
  assert.doesNotMatch(page, /MetaPixelPicker/);
  assert.equal([...page.matchAll(/<MetaAccountPicker/g)].length, 1);
  assert.match(page, /selectedPixelId=\{connection\?\.pixelId \?\? null\}/);
});

test("the click loads accounts + Pages, then the known account's Pixels — never on mount", () => {
  const picker = code(PICKER_FILE);
  assert.doesNotMatch(picker, /useEffect/);
  const load = slice(picker, "async function load()", "async function save()");
  assert.match(load, /connections\/meta\/accounts/);
  assert.match(load, /connections\/meta\/pages/);
  assert.ok(load.indexOf("loadPixels(accountToCheck)") > load.indexOf("setLoaded("), "Pixels follow the account list");
  const choose = slice(picker, "function chooseAccount", "async function load()");
  assert.match(choose, /loadPixels\(accountId\)/, "picking another account reloads ITS Pixels");
  assert.match(choose, /setPixelId\(""\)/, "a Pixel never carries over to another ad account");
  const loadPixels = slice(picker, "async function loadPixels", "function chooseAccount");
  assert.match(loadPixels, /pixels\?adAccountId=\$\{encodeURIComponent\(accountId\)\}/);
  assert.match(loadPixels, /if \(pixelsFor\.current !== accountId\) return;/, "a stale answer is dropped");
});

test("the three selections are shown, and the Pixel is optional for Traffic, required for Sales", () => {
  const picker = code(PICKER_FILE);
  for (const label of ['"Ad account"', '"Facebook Page"', '"Meta Pixel"']) assert.ok(picker.includes(label), label);
  assert.match(picker, /Optional for Traffic · required for Sales/);
  assert.match(picker, /title="No Pixel"/, "choosing none is a real option");
  // Saving never requires a Pixel — the launch gate owns that rule.
  const canSave = slice(picker, "const canSave", ";");
  assert.doesNotMatch(canSave, /pixelId/);
});

test("the allowance sentence appears ONCE", () => {
  const picker = code(PICKER_FILE);
  assert.equal([...picker.matchAll(/allowance/g)].length, 1);
});

test("ONE Save: the ad account and Page first, then the Pixel against the SAVED account", () => {
  const save = slice(code(PICKER_FILE), "async function save()", "const chosenVerdict");
  const select = save.indexOf("connections/meta/select");
  const pixel = save.indexOf("connections/meta/pixels");
  assert.ok(select > 0 && pixel > select, "the Pixel is saved only after the pair");
  assert.ok(save.indexOf("if (!res.ok)") < pixel, "a refused pair saves no Pixel");
  assert.match(save, /method: pixelId \? "POST" : "DELETE"/);
  assert.match(save, /the Pixel was not/, "a Pixel failure after a saved pair says exactly that");
});

test("GET ?adAccountId= reads Pixels only for an account THIS credential manages", () => {
  const get = slice(code(PIXELS_ROUTE), "export async function GET", "export async function POST");
  assert.match(get, /\^\(act_\)\?\\d\{1,32\}\$/, "the id is validated before any read");
  const verify = get.indexOf("listAdAccounts(workspace._id)");
  const read = get.indexOf("listAdAccountPixels(workspace._id, accountId)");
  assert.ok(verify > 0 && read > verify, "ownership is checked before the Pixel read");
  assert.match(get, /candidate\.accountId === accountId/);
  assert.match(get, /status: 404/);
  assert.match(get, /view\.accountPicker\.available/, "a connection that cannot pick cannot probe");
  // The stored Pixel is reported as selected ONLY for the account it was verified for.
  assert.match(get, /selectedPixelId: stored && storedFor === accountId \? stored\.pixelId : null/);
  // No write in a GET.
  assert.doesNotMatch(get, /setMetaPixel|appendAuditLog/);
});

test("the Pixel write is PROVEN (verify-and-repair) and touches only the Pixel fields", () => {
  const repo = code("lib/db/repo/connections.ts");
  const fn = repo.slice(repo.indexOf("export async function setMetaPixel"));
  const body = fn.slice(0, fn.indexOf("\n}\n"));
  assert.match(body, /setAndVerify\(/);
  assert.match(body, /if \(!result\.persisted\)/);
  assert.doesNotMatch(body, /adAccountId:\s*input\.adAccountId[^,]*,\s*\n\s*pageId/, "never rewrites the ad account or Page");
  assert.doesNotMatch(body, /\bpageId\b/);
});
