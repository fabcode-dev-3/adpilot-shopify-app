import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import { accountStatusVerdict, assetFindings, pageCompatibility, type AccountFacts, type PageFacts, type RelationshipFacts } from "./asset-compatibility";
import { checkMetaAssets, pickerCompatibility, type AssetCheckPorts } from "./asset-check";
import { metaRefusalFindings } from "./launch-review";
import { classifyMetaError } from "./error-details";
import { describeMetaConnection } from "../workspace/meta-connection-state";
import type { MetaAdAccount, MetaApiResult, MetaPage } from "./api";
import { readSourceText } from "../testing/source-scan";

// ─────────────────────────────────────────────────────────────────────────────
// WHICH AD ACCOUNT CAN RUN ADS FROM WHICH PAGE — the rules, the reads, and
// where the verdict is enforced. The fixtures are the LIVE Graph answers read
// on 2026-09-25 for the failing workspace (ids are that merchant's own
// configuration, already shown in their UI).
// ─────────────────────────────────────────────────────────────────────────────

const ROOT = join(import.meta.dirname, "..", "..");
const source = (rel: string) =>
  readSourceText(join(ROOT, rel))
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");

const BIZ_ACCOUNT = { id: "2076877153266896", name: "Pixelfex Art" };
const BIZ_OTHER = { id: "2977466162450254", name: "Pixelfex Art" };
const TASKS = ["MANAGE", "CREATE_CONTENT", "ADVERTISE", "ANALYZE"];

const PIXELFEX_ADS: AccountFacts = { accountId: "1703782414102306", name: "Pixelfex_ads", status: 3, business: BIZ_ACCOUNT };
const PERSONAL: AccountFacts = { accountId: "1514572926691818", name: "Redhika Sharma", status: 1, business: null };
const PAGE_PIXELFEX: PageFacts = { id: "1193590947161983", name: "Pixelfex", business: BIZ_OTHER, tasks: TASKS };
const PAGE_TEST: PageFacts = { id: "1222072367654627", name: "Pixelfex Art Test", business: BIZ_ACCOUNT, tasks: TASKS };

/** The measured edges: the account's Business owns Test and holds Pixelfex as a CLIENT page. */
const MEASURED: RelationshipFacts = {
  promotablePageIds: new Set([PAGE_PIXELFEX.id, PAGE_TEST.id]),
  businessOwnedPageIds: new Set([PAGE_TEST.id]),
  businessClientPageIds: new Set([PAGE_PIXELFEX.id]),
};

// ── the pair ────────────────────────────────────────────────────────────────

test("COMPATIBLE: ad account and Page owned by the same Business", () => {
  const pair = pageCompatibility(PIXELFEX_ADS, PAGE_TEST, MEASURED);
  assert.equal(pair.verdict, "compatible");
  assert.equal(pair.relationship, "same_business");
  assert.match(pair.message, /2076877153266896/, "the business is named by id — two share this name");
});

test("EXISTING SELECTION STAYS COMPATIBLE: a Page from another Business SHARED with the account's Business", () => {
  // The merchant's saved pair. A name/owner comparison would reject it; Meta's
  // client_pages edge says it is shared, which is how agencies work.
  const pair = pageCompatibility(PIXELFEX_ADS, PAGE_PIXELFEX, MEASURED);
  assert.equal(pair.verdict, "compatible");
  assert.equal(pair.relationship, "shared_with_account_business");
  assert.match(pair.message, /2977466162450254/);
  assert.match(pair.message, /2076877153266896/);
});

test("INCOMPATIBLE: a different Business's Page that was never shared", () => {
  const facts: RelationshipFacts = { ...MEASURED, businessClientPageIds: new Set() };
  const pair = pageCompatibility(PIXELFEX_ADS, PAGE_PIXELFEX, facts);
  assert.equal(pair.verdict, "incompatible");
  assert.equal(pair.relationship, "different_business");
  assert.match(pair.message, /share the Page/);
});

test("INCOMPATIBLE: no business relationship at all (the Page is in no Business, and not added)", () => {
  const orphan: PageFacts = { ...PAGE_PIXELFEX, business: null };
  const pair = pageCompatibility(PIXELFEX_ADS, orphan, { ...MEASURED, businessClientPageIds: new Set() });
  assert.equal(pair.verdict, "incompatible");
  assert.equal(pair.relationship, "no_business_relationship");
});

test("INCOMPATIBLE: Meta's own promote_pages lists other Pages but not this one", () => {
  const pair = pageCompatibility(PERSONAL, PAGE_PIXELFEX, { promotablePageIds: new Set([PAGE_TEST.id]), businessOwnedPageIds: null, businessClientPageIds: null });
  assert.equal(pair.verdict, "incompatible");
  assert.equal(pair.relationship, "not_promotable");
});

// MEASURED 2026-12-11: promote_pages was EMPTY for every ad account of a connected user, even one whose
// Business owns the Page. An empty list is not evidence about any one Page; the Business edges decide.
test("AN EMPTY promote_pages DOES NOT BLOCK: the Page the account's own Business owns is compatible", () => {
  const facts: RelationshipFacts = { promotablePageIds: new Set(), businessOwnedPageIds: new Set([PAGE_TEST.id]), businessClientPageIds: new Set() };
  const pair = pageCompatibility(PIXELFEX_ADS, PAGE_TEST, facts);
  assert.equal(pair.verdict, "compatible");
  assert.equal(pair.relationship, "same_business");
});

test("AN EMPTY promote_pages STILL REFUSES a Page of another Business that was never shared", () => {
  const facts: RelationshipFacts = { promotablePageIds: new Set(), businessOwnedPageIds: new Set([PAGE_TEST.id]), businessClientPageIds: new Set() };
  const pair = pageCompatibility(PIXELFEX_ADS, PAGE_PIXELFEX, facts);
  assert.equal(pair.verdict, "incompatible");
  assert.equal(pair.relationship, "different_business");
});

test("AN EMPTY promote_pages on a personal ad account is unconfirmed (warns), never incompatible", () => {
  const pair = pageCompatibility(PERSONAL, PAGE_PIXELFEX, { promotablePageIds: new Set(), businessOwnedPageIds: null, businessClientPageIds: null });
  assert.equal(pair.verdict, "unconfirmed");
});

test("AN EMPTY promote_pages does not hide the other rules: no ADVERTISE task is still incompatible", () => {
  const facts: RelationshipFacts = { promotablePageIds: new Set(), businessOwnedPageIds: new Set([PAGE_TEST.id]), businessClientPageIds: new Set() };
  const pair = pageCompatibility(PIXELFEX_ADS, { ...PAGE_TEST, tasks: ["ANALYZE"] }, facts);
  assert.equal(pair.relationship, "page_cannot_advertise");
});

test("INCOMPATIBLE: the user cannot advertise for the Page (no ADVERTISE task)", () => {
  const pair = pageCompatibility(PIXELFEX_ADS, { ...PAGE_TEST, tasks: ["MANAGE", "ANALYZE"] }, MEASURED);
  assert.equal(pair.verdict, "incompatible");
  assert.equal(pair.relationship, "page_cannot_advertise");
});

test("A FAILED READ IS NOT A FINDING: missing edges make the pair unconfirmed, never incompatible", () => {
  const unknown: RelationshipFacts = { promotablePageIds: null, businessOwnedPageIds: null, businessClientPageIds: null };
  assert.equal(pageCompatibility(PIXELFEX_ADS, PAGE_PIXELFEX, unknown).verdict, "unconfirmed");
  assert.equal(pageCompatibility(PERSONAL, PAGE_PIXELFEX, unknown).verdict, "unconfirmed");
  assert.equal(pageCompatibility(PIXELFEX_ADS, { ...PAGE_PIXELFEX, tasks: null }, { ...MEASURED, businessClientPageIds: null }).verdict, "unconfirmed");
});

test("a personal ad account that Meta says can promote the Page is compatible", () => {
  const pair = pageCompatibility(PERSONAL, PAGE_PIXELFEX, { promotablePageIds: new Set([PAGE_PIXELFEX.id]), businessOwnedPageIds: null, businessClientPageIds: null });
  assert.equal(pair.verdict, "compatible");
  assert.equal(pair.relationship, "personal_account");
});

// ── the account's own status ────────────────────────────────────────────────

test("ACCOUNT STATUS 3 (unsettled) BLOCKS, and says what to do", () => {
  const verdict = accountStatusVerdict(3)!;
  assert.equal(verdict.blocking, true);
  assert.match(verdict.label, /Unsettled/);
  assert.match(verdict.message, /unpaid balance/);
  assert.match(verdict.message, /Billing/);
});

test("other restricted states block; active and grace period do not; an unknown status is named, not diagnosed", () => {
  for (const status of [2, 7, 8, 100, 101]) assert.equal(accountStatusVerdict(status)?.blocking, true, String(status));
  assert.equal(accountStatusVerdict(1)?.blocking, false);
  assert.equal(accountStatusVerdict(9)?.blocking, false);
  const unknown = accountStatusVerdict(42)!;
  assert.equal(unknown.blocking, false);
  assert.match(unknown.message, /42/);
  assert.equal(accountStatusVerdict(null), null);
});

test("the MEASURED case yields exactly one blocker — the unpaid balance — and no Page finding", () => {
  const findings = assetFindings({ account: PIXELFEX_ADS, page: PAGE_PIXELFEX, pageId: PAGE_PIXELFEX.id, facts: MEASURED });
  assert.deepEqual(findings.map((f) => [f.kind, f.blocking]), [["account_status", true]]);
});

// ── the reads (ports) ───────────────────────────────────────────────────────

const account = (a: AccountFacts): MetaAdAccount => ({ id: `act_${a.accountId}`, accountId: a.accountId, name: a.name, currencyCode: "INR", timeZone: "Asia/Kolkata", status: a.status, disableReason: 0, business: a.business });
const ok = <T,>(value: T): MetaApiResult<T> => ({ ok: true, value });
const fail: MetaApiResult<never> = { ok: false, code: "http", message: "Meta could not be read.", classified: { code: "network", message: "x", requiresReconnect: false, retryable: true } };

function ports(opts: { account?: AccountFacts; accountFails?: boolean; pages?: MetaPage[]; client?: string[] | "fail" } = {}): { ports: AssetCheckPorts; reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    ports: {
      readAdAccount: async (_ws, id) => (reads.push(`account:${id}`), opts.accountFails ? fail : ok(account(opts.account ?? PIXELFEX_ADS))),
      listPages: async () => (reads.push("pages"), ok(opts.pages ?? [PAGE_PIXELFEX, PAGE_TEST].map((p) => ({ ...p, tasks: [...(p.tasks ?? [])] })))),
      listPromotablePageIds: async (_ws, id) => (reads.push(`promote:${id}`), ok([...MEASURED.promotablePageIds!])),
      listBusinessPageIds: async (_ws, biz, relation) => {
        reads.push(`${relation}:${biz}`);
        if (relation === "client_pages") return opts.client === "fail" ? fail : ok(opts.client ?? [...MEASURED.businessClientPageIds!]);
        return ok([...MEASURED.businessOwnedPageIds!]);
      },
    },
  };
}

test("the preflight reads Meta's own edges for the SAVED pair and blocks on the unsettled account", async () => {
  const { ports: p, reads } = ports();
  const check = await checkMetaAssets({ workspaceId: "ws", adAccountId: "1703782414102306", pageId: PAGE_PIXELFEX.id }, p);
  assert.ok(check.ok);
  if (!check.ok) return;
  assert.equal(check.pair?.relationship, "shared_with_account_business");
  assert.deepEqual(check.blockers.map((b) => b.kind), ["account_status"]);
  assert.ok(reads.includes("owned_pages:2076877153266896") && reads.includes("client_pages:2076877153266896"), "the ACCOUNT's business is asked");
});

test("the preflight blocks a Page the connection can no longer use", async () => {
  const { ports: p } = ports({ account: { ...PIXELFEX_ADS, status: 1 }, pages: [{ ...PAGE_TEST, tasks: [...TASKS] }] });
  const check = await checkMetaAssets({ workspaceId: "ws", adAccountId: "1703782414102306", pageId: PAGE_PIXELFEX.id }, p);
  assert.ok(check.ok && check.blockers.some((b) => b.kind === "page_not_available"));
});

test("an unreadable ad account is not a finding — the check steps aside for Meta's own validation", async () => {
  const { ports: p } = ports({ accountFails: true });
  const check = await checkMetaAssets({ workspaceId: "ws", adAccountId: "1703782414102306", pageId: PAGE_PIXELFEX.id }, p);
  assert.equal(check.ok, false);
});

test("a failed client_pages read leaves a different-business Page unconfirmed, not blocked", async () => {
  const { ports: p } = ports({ account: { ...PIXELFEX_ADS, status: 1 }, client: "fail" });
  const check = await checkMetaAssets({ workspaceId: "ws", adAccountId: "1703782414102306", pageId: PAGE_PIXELFEX.id }, p);
  assert.ok(check.ok);
  if (!check.ok) return;
  assert.equal(check.pair?.verdict, "unconfirmed");
  assert.deepEqual(check.blockers, []);
});

test("the picker gets one verdict per Page for the chosen account, plus the account's status", async () => {
  const { ports: p } = ports({ client: [] });
  const result = await pickerCompatibility({ workspaceId: "ws", account: account(PIXELFEX_ADS), pages: [PAGE_PIXELFEX, PAGE_TEST].map((p): MetaPage => ({ ...p, tasks: p.tasks ? [...p.tasks] : null })) }, p);
  assert.deepEqual(result.pages.map((x) => [x.pageId, x.verdict]), [[PAGE_PIXELFEX.id, "incompatible"], [PAGE_TEST.id, "compatible"]]);
  assert.equal(result.status?.blocking, true);
  assert.equal(result.business?.id, BIZ_ACCOUNT.id);
});

// ── the five blockers stay distinct ─────────────────────────────────────────

test("MISSING OAUTH PERMISSION is a CONNECTION problem, blocked before any asset or Meta call", () => {
  const view = describeMetaConnection({
    platform: "meta",
    status: "connected",
    adAccountId: "1703782414102306",
    pageId: PAGE_PIXELFEX.id,
    accountName: "Pixelfex_ads",
    currencyCode: "INR",
    timeZone: null,
    scopes: ["ads_management", "pages_show_list", "business_management"],
    hasCredential: true,
    connectedAt: new Date("2026-09-24T08:14:13Z"),
    lastVerifiedAt: new Date("2026-09-24T09:18:28Z"),
    lastErrorCode: null,
    lastErrorAt: null,
    tokenExpiresAt: new Date("2026-11-23T07:24:09Z"),
    pixelId: null,
    pixelName: null,
    // Phase 4: the clock is pinned to the fixture's own moment. With the real clock this
    // test began failing on 2026-11-23, when the fixture token passed its expiry.
  }, new Date("2026-09-24T10:00:00Z"));
  assert.equal(view.state, "insufficient_scope", "a missing permission is its own state, not an asset finding");
  assert.equal(view.campaigns.available, false);
  assert.equal(view.needsReconnect, true, "the fix for a missing permission IS a reconnect");
});

test("asset findings become connection blockers with a Fix — never a reconnect prompt", () => {
  const blockers = metaRefusalFindings({ code: "assets", message: "x", findings: [{ kind: "account_status", field: "Ad account status — Unsettled", problem: "unpaid balance", blocking: true }] });
  assert.equal(blockers.length, 1);
  assert.equal(blockers[0].step, "connection", "the Fix opens the Meta connection screen");
  assert.equal(blockers[0].area, "connection");
  assert.doesNotMatch(blockers[0].problem + blockers[0].why, /reconnect/i);
});

test("an ACTUAL creative permission denial (#200/1487194) stays its own refusal, and is not a token problem", () => {
  const classified = classifyMetaError({ error: { type: "OAuthException", code: 200, error_subcode: 1487194, message: "Permissions error" } });
  assert.equal(classified.code, "permission_denied");
  assert.equal(classified.requiresReconnect, false);
  assert.match(classified.message, /unpaid balance/, "names the standing cause as well as the Business one");
});

// ── enforcement, server-side ────────────────────────────────────────────────

test("the select route refuses an incompatible pair BEFORE saving it, and audits why", () => {
  const route = source("app/api/connections/meta/select/route.ts");
  const verdict = route.indexOf('pair.verdict === "incompatible"');
  const save = route.indexOf("await setMetaAccount(");
  assert.ok(verdict > 0 && verdict < save);
  assert.match(route, /reason: "incompatible_assets"/);
  assert.match(route, /status: 409/);
});

test("the compatibility route only answers for an account THIS credential manages, and is workspace-authorized", () => {
  const route = source("app/api/connections/meta/compatibility/route.ts");
  assert.match(route, /requireWorkspace\(request\)/);
  assert.match(route, /accounts\.value\.find\(\(candidate\) => candidate\.accountId === accountId\)/);
  assert.match(route, /\^\(act_\)\?\\d\{1,32\}\$/);
});

test("the worker treats an asset refusal as terminal — not a platform/permission retry", () => {
  const handler = source("lib/queue/handlers/meta-campaign-launch.ts");
  assert.match(handler, /case "assets":\s*return \{\s*ok: false,\s*failure: \{ kind: "not_authorized" \}/);
});

test("the picker renders the server's verdicts and never judges a pair itself", () => {
  const picker = source("components/settings/MetaAccountPicker.tsx");
  assert.doesNotMatch(picker, /from "@\/lib\/meta-ads\//);
  assert.match(picker, /connections\/meta\/compatibility\?adAccountId=/);
  assert.match(picker, /disabled=\{incompatible \|\| compatLoading\}/);
});
