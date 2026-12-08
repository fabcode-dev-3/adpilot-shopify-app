import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  combineMerchantDetection,
  merchantSelectionVerdict,
  normalizeMerchantCenterId,
  parseMerchantAccountsPage,
  parseProductLinkRows,
  runMerchantDetection,
  type LinkedMerchantRead,
  type MerchantAccountsRead,
} from "./detection";
import { describeGoogleConnection } from "../workspace/connection-state";
import { campaignTypeAvailability } from "../google-ads/availability";
import { GOOGLE_ADWORDS_SCOPE, GOOGLE_CONTENT_SCOPE } from "../oauth/scopes";
import type { PublicGoogleConnection } from "../workspace/serialize";
import { repoRel, readSourceText } from "../testing/source-scan";

const CUSTOMER = "8825230245";
const LINKS_OK = (ids: string[]): LinkedMerchantRead => ({ ok: true, merchantCenterIds: ids });
const LINKS_FAILED: LinkedMerchantRead = {
  ok: false,
  reason: "Could not reach Google. Try again shortly.",
  needsReconnect: false,
};
const NOT_GRANTED: MerchantAccountsRead = { status: "not_granted" };

function detect(
  links: LinkedMerchantRead,
  accounts: MerchantAccountsRead = NOT_GRANTED,
  recorded: string | null = null,
) {
  return combineMerchantDetection({
    customerId: CUSTOMER,
    links,
    accounts,
    recordedMerchantCenterId: recorded,
  });
}

// ── parsing: real ids only ──────────────────────────────────────────────────

test("product_link rows: MERCHANT_CENTER ids are read (REST int64 string or number)", () => {
  const ids = parseProductLinkRows([
    { productLink: { type: "MERCHANT_CENTER", merchantCenter: { merchantCenterId: "5790336351" } } },
    { productLink: { type: "MERCHANT_CENTER", merchantCenter: { merchantCenterId: 123456789 } } },
  ]);
  assert.deepEqual(ids, ["5790336351", "123456789"]);
});

test("product_link rows: other link types, missing or junk ids are DROPPED, never repaired", () => {
  const ids = parseProductLinkRows([
    { productLink: { type: "DATA_PARTNER", dataPartner: { dataPartnerId: "111" } } },
    { productLink: { type: "GOOGLE_ADS", googleAds: { customer: "customers/222" } } },
    { productLink: { type: "MERCHANT_CENTER" } },
    { productLink: { type: "MERCHANT_CENTER", merchantCenter: { merchantCenterId: "abc" } } },
    { productLink: { type: "MERCHANT_CENTER", merchantCenter: { merchantCenterId: "0" } } },
    { productLink: null },
    {},
  ]);
  assert.deepEqual(ids, []);
});

test("product_link rows: duplicates collapse, order is kept", () => {
  const row = (id: string) => ({
    productLink: { type: "MERCHANT_CENTER", merchantCenter: { merchantCenterId: id } },
  });
  assert.deepEqual(parseProductLinkRows([row("2"), row("1"), row("2")]), ["2", "1"]);
});

test("Merchant API page: id from accountId, falling back to `accounts/{id}`; real names kept", () => {
  const page = parseMerchantAccountsPage({
    accounts: [
      { name: "accounts/5790336351", accountId: "5790336351", accountName: "FabCode Store" },
      { name: "accounts/42", accountName: "  " },
      { name: "not-an-account" },
    ],
    nextPageToken: "",
  });
  assert.deepEqual(page.accounts, [
    { merchantCenterId: "5790336351", name: "FabCode Store" },
    { merchantCenterId: "42", name: null },
  ]);
  assert.equal(page.nextPageToken, null);
});

test("Merchant API page: an empty body is zero accounts; a malformed one THROWS", () => {
  assert.deepEqual(parseMerchantAccountsPage({}).accounts, []);
  assert.throws(() => parseMerchantAccountsPage(null));
  assert.throws(() => parseMerchantAccountsPage({ accounts: "nope" }));
});

test("normalizeMerchantCenterId accepts real forms and refuses guesses", () => {
  assert.equal(normalizeMerchantCenterId("accounts/5790336351"), "5790336351");
  assert.equal(normalizeMerchantCenterId(" 579-033-6351 "), "5790336351");
  assert.equal(normalizeMerchantCenterId(5790336351), "5790336351");
  for (const bad of ["", "abc", "0", "0123", "12.5", null, undefined, -4, 1.5, {}]) {
    assert.equal(normalizeMerchantCenterId(bad), null, `accepted ${String(bad)}`);
  }
});

// ── the three states ────────────────────────────────────────────────────────

test("NO Merchant Center: a successful empty read is `none_linked` — optional, not an error", () => {
  const d = detect(LINKS_OK([]));
  assert.equal(d.state, "none_linked");
  assert.equal(d.needsReconnect, false);
  assert.deepEqual(d.candidates, []);
  assert.match(d.detail, /Search campaigns/);
  assert.doesNotMatch(d.headline, /error|fail|could not/i);
});

test("A FAILED link read is `unreadable` — NEVER `none_linked`, and concludes nothing", () => {
  const d = detect(LINKS_FAILED);
  assert.equal(d.state, "unreadable");
  assert.deepEqual(d.candidates, []);
  assert.match(d.detail, /Nothing has been concluded/);
  assert.match(d.detail, /does not mean/);
});

test("no-access (reconnect needed) is reported separately from a transient failure", () => {
  const dead = detect({ ok: false, reason: "Reconnect.", needsReconnect: true });
  const blip = detect(LINKS_FAILED);
  assert.equal(dead.needsReconnect, true);
  assert.equal(blip.needsReconnect, false);
  assert.equal(dead.state, "unreadable");
});

test("ONE linked account: offered, selectable, id from Google", () => {
  const d = detect(LINKS_OK(["5790336351"]));
  assert.equal(d.state, "found");
  assert.equal(d.candidates.length, 1);
  assert.equal(d.candidates[0].merchantCenterId, "5790336351");
  assert.equal(d.candidates[0].linkedToAdsAccount, true);
  assert.equal(d.candidates[0].selectable, true);
});

test("MULTIPLE linked accounts: every real one is offered", () => {
  const d = detect(LINKS_OK(["111", "222", "333"]));
  assert.equal(d.state, "found");
  assert.deepEqual(
    d.candidates.map((c) => c.merchantCenterId),
    ["111", "222", "333"],
  );
  assert.ok(d.candidates.every((c) => c.selectable));
  assert.match(d.headline, /3 Merchant Center accounts/);
});

// ── names ───────────────────────────────────────────────────────────────────

test("names come from the Merchant API when feed access exists", () => {
  const d = detect(LINKS_OK(["5790336351"]), {
    status: "ok",
    accounts: [{ merchantCenterId: "5790336351", name: "FabCode Store" }],
    complete: true,
  });
  assert.equal(d.candidates[0].name, "FabCode Store");
  assert.equal(d.candidates[0].feedReadable, true);
  assert.equal(d.namesNote, null);
});

test("without feed access, names are null and the page SAYS why — never a made-up name", () => {
  const d = detect(LINKS_OK(["5790336351"]));
  assert.equal(d.candidates[0].name, null);
  assert.equal(d.candidates[0].feedReadable, null);
  assert.match(d.namesNote ?? "", /product-feed access/);
});

test("a failed name read leaves the linked ids usable and states the failure", () => {
  const d = detect(LINKS_OK(["5790336351"]), {
    status: "failed",
    reason: "Merchant Center could not be read just now.",
    needsReconnect: false,
  });
  assert.equal(d.state, "found");
  assert.equal(d.candidates[0].selectable, true);
  assert.equal(d.candidates[0].name, null);
  assert.match(d.namesNote ?? "", /could not be read/);
});

test("feedReadable=false ONLY when the account list was complete; incomplete proves nothing", () => {
  const complete = detect(LINKS_OK(["999"]), { status: "ok", accounts: [], complete: true });
  const partial = detect(LINKS_OK(["999"]), { status: "ok", accounts: [], complete: false });
  assert.equal(complete.candidates[0].feedReadable, false);
  assert.ok(complete.candidates[0].note);
  assert.equal(partial.candidates[0].feedReadable, null);
  assert.equal(partial.candidates[0].note, null);
});

// ── unlinked and unconfirmed accounts ───────────────────────────────────────

test("an accessible account NOT linked to this Ads customer is shown, unselectable, with a reason", () => {
  const d = detect(LINKS_OK([]), {
    status: "ok",
    accounts: [{ merchantCenterId: "777", name: "Other store" }],
    complete: true,
  });
  assert.equal(d.state, "none_linked");
  assert.equal(d.candidates.length, 1);
  assert.equal(d.candidates[0].selectable, false);
  assert.equal(d.candidates[0].linkedToAdsAccount, false);
  assert.match(d.candidates[0].reason ?? "", /Not linked to Google Ads account 882-523-0245/);
});

test("links unreadable + accounts readable: real accounts are offered, the link marked UNCONFIRMED", () => {
  const d = detect(LINKS_FAILED, {
    status: "ok",
    accounts: [{ merchantCenterId: "777", name: "Store" }],
    complete: true,
  });
  assert.equal(d.state, "unreadable");
  assert.equal(d.candidates[0].linkedToAdsAccount, null);
  assert.equal(d.candidates[0].selectable, true);
  assert.match(d.candidates[0].note ?? "", /could not be confirmed/);
});

test("`reason` is non-null on EXACTLY the unselectable candidates", () => {
  const d = detect(LINKS_OK(["1", "2"]), {
    status: "ok",
    accounts: [
      { merchantCenterId: "2", name: "B" },
      { merchantCenterId: "3", name: "C" },
    ],
    complete: true,
  });
  for (const c of d.candidates) assert.equal(c.reason !== null, !c.selectable, c.merchantCenterId);
});

test("NEVER INVENTED: every candidate id came from one of the two reads", () => {
  const cases: [LinkedMerchantRead, MerchantAccountsRead][] = [
    [LINKS_OK([]), NOT_GRANTED],
    [LINKS_OK(["1"]), NOT_GRANTED],
    [LINKS_FAILED, NOT_GRANTED],
    [LINKS_FAILED, { status: "ok", accounts: [{ merchantCenterId: "5", name: null }], complete: true }],
    [LINKS_OK(["1", "2"]), { status: "ok", accounts: [{ merchantCenterId: "3", name: "x" }], complete: false }],
    [LINKS_OK([]), { status: "failed", reason: "x", needsReconnect: true }],
  ];
  for (const [links, accounts] of cases) {
    const sourced = new Set([
      ...(links.ok ? links.merchantCenterIds : []),
      ...(accounts.status === "ok" ? accounts.accounts.map((a) => a.merchantCenterId) : []),
    ]);
    // A recorded id is NEVER promoted into a candidate either.
    const d = detect(links, accounts, "5790336351");
    for (const c of d.candidates) assert.ok(sourced.has(c.merchantCenterId), c.merchantCenterId);
  }
});

test("a recorded id linked to a DIFFERENT customer is flagged, not silently trusted", () => {
  assert.deepEqual(detect(LINKS_OK(["111"]), NOT_GRANTED, "5790336351").selected, {
    merchantCenterId: "5790336351",
    linkedToAdsAccount: false,
  });
  assert.equal(detect(LINKS_OK(["5790336351"]), NOT_GRANTED, "5790336351").selected?.linkedToAdsAccount, true);
  assert.equal(detect(LINKS_FAILED, NOT_GRANTED, "5790336351").selected?.linkedToAdsAccount, null);
});

// ── orchestration ───────────────────────────────────────────────────────────

test("the Merchant API is NOT called without the `content` grant", async () => {
  let called = 0;
  const d = await runMerchantDetection({
    customerId: CUSTOMER,
    hasFeedGrant: false,
    recordedMerchantCenterId: null,
    readLinks: async () => LINKS_OK(["1"]),
    readAccounts: async () => {
      called += 1;
      return { status: "ok", accounts: [], complete: true };
    },
  });
  assert.equal(called, 0);
  assert.equal(d.state, "found");
});

test("a THROWN link read degrades to `unreadable`, never to an empty answer", async () => {
  const d = await runMerchantDetection({
    customerId: CUSTOMER,
    hasFeedGrant: true,
    recordedMerchantCenterId: null,
    readLinks: async () => {
      throw new Error("boom");
    },
    readAccounts: async () => {
      throw new Error("boom");
    },
  });
  assert.equal(d.state, "unreadable");
  assert.deepEqual(d.candidates, []);
});

test("detection is FOR the customer it was asked about — a new customer is a new answer", async () => {
  const seen: string[] = [];
  const run = (customerId: string, ids: string[]) =>
    runMerchantDetection({
      customerId,
      hasFeedGrant: false,
      recordedMerchantCenterId: null,
      readLinks: async () => {
        seen.push(customerId);
        return LINKS_OK(ids);
      },
      readAccounts: async () => NOT_GRANTED,
    });
  const a = await run("4743362774", []);
  const b = await run("8825230245", ["5790336351"]);
  assert.deepEqual(seen, ["4743362774", "8825230245"]);
  assert.equal(a.customerId, "4743362774");
  assert.equal(a.state, "none_linked");
  assert.equal(b.state, "found");
});

// ── selection ───────────────────────────────────────────────────────────────

test("selection: a linked account is recorded VERIFIED; unlinked and unknown are refused", () => {
  const d = detect(LINKS_OK(["1"]), {
    status: "ok",
    accounts: [{ merchantCenterId: "2", name: "B" }],
    complete: true,
  });
  assert.deepEqual(merchantSelectionVerdict(d, "1"), { ok: true, linkVerified: true });
  assert.equal(merchantSelectionVerdict(d, "2").ok, false);
  assert.equal(merchantSelectionVerdict(d, "999").ok, false);
});

test("selection when links are unreadable: a real accessible account is recorded UNVERIFIED", () => {
  const d = detect(LINKS_FAILED, {
    status: "ok",
    accounts: [{ merchantCenterId: "5", name: null }],
    complete: true,
  });
  assert.deepEqual(merchantSelectionVerdict(d, "5"), { ok: true, linkVerified: false });
  assert.equal(merchantSelectionVerdict(d, "6").ok, false);
});

// ── the gate: Search never needs Merchant Center ────────────────────────────

function conn(over: Partial<PublicGoogleConnection> = {}): PublicGoogleConnection {
  return {
    platform: "google",
    status: "connected",
    customerId: CUSTOMER,
    loginCustomerId: null,
    accountName: null,
    currencyCode: null,
    timeZone: null,
    merchantCenterId: null,
    merchantStatus: "absent",
    merchantLinkVerifiedAt: null,
    merchantLastErrorCode: null,
    scopes: [GOOGLE_ADWORDS_SCOPE],
    merchantScopes: [],
    hasCredential: true,
    hasMerchantCredential: false,
    connectedAt: new Date("2026-09-01T00:00:00Z"),
    lastVerifiedAt: null,
    lastErrorCode: null,
    lastErrorAt: null,
    ...over,
  };
}

test("Search stays available in EVERY merchant state; Shopping/PMax only with id + grant", () => {
  const states: Partial<PublicGoogleConnection>[] = [
    {},
    { merchantStatus: "revoked" },
    { merchantStatus: "error", merchantLastErrorCode: "invalid_grant", hasMerchantCredential: true },
    { merchantCenterId: "5790336351" },
    { hasMerchantCredential: true, merchantScopes: [GOOGLE_CONTENT_SCOPE], merchantStatus: "connected" },
  ];
  for (const over of states) {
    const view = describeGoogleConnection(conn(over));
    assert.equal(view.state, "connected", JSON.stringify(over));
    assert.equal(campaignTypeAvailability("rsa", view).available, true, JSON.stringify(over));
    assert.equal(campaignTypeAvailability("shopping", view).available, false, JSON.stringify(over));
  }
  const full = describeGoogleConnection(
    conn({
      merchantCenterId: "5790336351",
      hasMerchantCredential: true,
      merchantScopes: [GOOGLE_CONTENT_SCOPE],
      merchantStatus: "connected",
    }),
  );
  assert.equal(campaignTypeAvailability("shopping", full).available, true);
  assert.equal(campaignTypeAvailability("pmax", full).available, true);
});

test("a dead feed grant asks for a RE-GRANT, and leaves Google Ads connected", () => {
  const view = describeGoogleConnection(
    conn({ merchantStatus: "error", merchantLastErrorCode: "invalid_grant", hasMerchantCredential: true }),
  );
  assert.equal(view.state, "connected");
  assert.equal(view.needsReconnect, false);
  assert.match(view.merchant.headline, /Re-grant/);
});

test("'linked' is claimed only when a detection CONFIRMED it", () => {
  const base = {
    merchantCenterId: "5790336351",
    hasMerchantCredential: true,
    merchantScopes: [GOOGLE_CONTENT_SCOPE],
    merchantStatus: "connected" as const,
  };
  const manual = describeGoogleConnection(conn(base));
  const confirmed = describeGoogleConnection(
    conn({ ...base, merchantLinkVerifiedAt: new Date("2026-09-25T00:00:00Z") }),
  );
  assert.match(manual.merchant.detail, /not been confirmed/);
  assert.match(confirmed.merchant.detail, /is linked to this Ads account/);
});

// ── structural guarantees ───────────────────────────────────────────────────

const ROOT = join(import.meta.dirname, "..", "..");
const read = (rel: string) => readSourceText(join(ROOT, rel));
const code = (rel: string) =>
  read(rel).replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".next") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
}

test("the settings page never runs detection (a settings page never spends)", () => {
  // Phase 5: the settings page is /app/settings (S3).
  const page = code("app/app/settings/page.tsx");
  assert.doesNotMatch(page, /load-detection|google-merchant\/api/);
});

test("only lib/google-merchant/api.ts builds a Merchant API request", () => {
  const offenders = ["app", "lib", "components"]
    .flatMap((d) => walk(join(ROOT, d)))
    .map((f) => repoRel(ROOT, f))
    .filter((rel) => /merchantapi\.googleapis\.com/.test(code(rel)))
    .filter((rel) => rel !== "lib/google-merchant/api.ts");
  assert.deepEqual(offenders, []);
});

test("a failed MERCHANT credential never writes the Google Ads error fields", () => {
  const src = code("lib/google-ads/credentials.ts");
  assert.match(src, /markGoogleMerchantError/);
  // Every error write goes through the field-aware dispatcher.
  const direct = src.match(/await markGoogleAdsError\(/g) ?? [];
  assert.equal(direct.length, 0);
});

test("changing the Ads customer clears the Merchant Center chosen for the previous one", () => {
  const route = code("app/api/connections/google/accounts/route.ts");
  assert.match(route, /connection\.customerId !== customerId/);
  assert.match(route, /resetMerchantSelection/);
  const repo = code("lib/db/repo/connections.ts");
  assert.match(repo, /if \(input\.resetMerchantSelection\) \{\s*unset\.merchantCenterId = "";\s*unset\.merchantLinkVerifiedAt = "";/);
});

test("a detected selection is re-verified on the server, never trusted from the client", () => {
  const route = code("app/api/connections/google/merchant/route.ts");
  const post = route.slice(route.indexOf("export async function POST"));
  assert.ok(post.indexOf("loadMerchantDetection") < post.indexOf("setMerchantCenterId"));
  assert.match(post, /merchantSelectionVerdict/);
  assert.match(post, /linkVerifiedAt: verdict\.linkVerified \? now : null/);
});

test("the manual-entry placeholder is not a realistic-looking id", () => {
  const panel = read("components/settings/GoogleConnectionPanel.tsx");
  assert.doesNotMatch(panel, /placeholder="\d{6,}"/);
});
