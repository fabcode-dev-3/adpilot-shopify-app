import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// THE SHOPIFY BOUNDARY — static scans.
//
// What is asserted here is structural: which module may hold a secret, which
// order the routes check things in, and that nothing logs. None of it can be
// exercised by a unit test, because every one of these properties is about the
// SHAPE of code that needs a live Shopify store to run.
//
// COMMENTS ARE STRIPPED BEFORE SCANNING and every scan matches a CODE SHAPE
// rather than a word — this project has six recorded occasions where a scanner
// fired on a file's own explanation of the rule it was checking.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(join(REPO_ROOT, dir))) {
    if (entry === "node_modules" || entry === ".next" || entry.startsWith(".")) continue;
    const rel = `${dir}/${entry}`;
    if (statSync(join(REPO_ROOT, rel)).isDirectory()) walk(rel, out);
    else if (/\.tsx?$/.test(entry)) out.push(rel);
  }
  return out;
}

function strip(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");
}

const ALL = [...walk("lib"), ...walk("app"), ...walk("components"), ...walk("scripts")]
  .filter((rel) => !/\.test\.tsx?$/.test(rel))
  .map((rel) => ({ rel, text: strip(readFileSync(join(REPO_ROOT, rel), "utf8")) }));

function source(rel: string): string {
  const found = ALL.find((f) => f.rel === rel);
  assert.ok(found, `${rel} not found`);
  return found.text;
}

// ── ADAPTED IN PHASE 3 (AutoAds AI for Shopify) ─────────────────────────────────
// The SaaS scanned its Shopify CODE-GRANT flow: a start route, an OAuth callback, a
// disconnect route and `lib/shopify/oauth.ts`. S4 replaced all four with Shopify managed
// install + token exchange, and uninstall is the only disconnect. The scans below are
// re-pointed at the code that now holds the same responsibilities:
//   · the token endpoint transport      → lib/shopify-auth/token-exchange.ts
//   · the app-credential reader          → lib/shopify-auth/app-config.ts
//   · the only Shopify route              → app/api/webhooks/route.ts (+ lib/shopify-auth/webhooks.ts)
// The callback-order tests (HMAC → state → nonce → shop binding → redirect URI) and the
// disconnect tests have no code left to scan and are DROPPED; the properties they
// guarded are now proved behaviourally by lib/shopify-auth/*.test.ts and
// lib/db/tenant-core.test.ts (session-token iss/dest/aud, webhook HMAC, uninstall).
// The list is in CLAUDE.md (Phase 3 changelog).
const TOKEN_EXCHANGE = source("lib/shopify-auth/token-exchange.ts");
const WEBHOOK_ROUTE = source("app/api/webhooks/route.ts");
const WEBHOOKS = source("lib/shopify-auth/webhooks.ts");
const INSTALL = source("lib/shopify-auth/install.ts");
const CREDENTIALS = source("lib/shopify/credentials.ts");
const REPO = source("lib/db/repo/shopify-connections.ts");

// ── one door for the app secret ──────────────────────────────────────────────

test("ONLY THE APP-CONFIG MODULE READS THE SHOPIFY APP SECRET (plus the webhook HMAC key)", () => {
  // A second reader is a second place a secret can be logged, echoed into a
  // response, or put in a job payload. The webhook route passes it straight to the
  // HMAC verifier and nowhere else.
  const allowed = new Set(["lib/shopify-auth/app-config.ts", "scripts/check-env.ts", "app/api/webhooks/route.ts"]);
  const offenders = ALL.filter((f) => /\bSHOPIFY_API_SECRET\b/.test(f.text))
    .map((f) => f.rel)
    .filter((rel) => !allowed.has(rel));
  assert.deepEqual(offenders, [], `files reading the Shopify app secret: ${offenders}`);
  assert.match(WEBHOOK_ROUTE, /handleShopifyWebhook\([\s\S]*process\.env\.SHOPIFY_API_SECRET/);
});

test("NOTHING IN THE SHOPIFY LAYER LOGS AT ALL", () => {
  // It handles a session token, an app secret and access/refresh tokens.
  const offenders = ALL.filter((f) => f.rel.startsWith("lib/shopify/") || f.rel.startsWith("lib/shopify-auth/"))
    .filter((f) => /\bconsole\.(log|error|warn|info|debug)\s*\(/.test(f.text))
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], `Shopify modules that log: ${offenders}`);
});

test("the webhook route logs the topic and outcome only — never the body or a header value", () => {
  for (const line of WEBHOOK_ROUTE.match(/console\.\w+\([^;]*\);/g) ?? []) {
    assert.doesNotMatch(line, /rawBody|request\.headers|hmac|shop\b/, `logs too much: ${line}`);
  }
});

test("NO MERCHANT CREDENTIAL IS READ FROM THE ENVIRONMENT", () => {
  const offenders = ALL.filter((f) => f.rel !== "scripts/check-env.ts")
    .filter((f) => /process\.env\.SHOPIFY_(ACCESS_TOKEN|SHOP_DOMAIN|STORE_DOMAIN)\b/.test(f.text))
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], `files reading a merchant Shopify credential: ${offenders}`);
});

test("the forbidden per-merchant keys are registered as forbidden", () => {
  const checkEnv = source("scripts/check-env.ts");
  for (const key of ["SHOPIFY_ACCESS_TOKEN", "SHOPIFY_SHOP_DOMAIN"]) {
    assert.match(checkEnv, new RegExp(`"${key}"`), `${key} must be a forbidden key`);
  }
});

// ── the credential boundary ──────────────────────────────────────────────────

test("ONLY `lib/shopify/credentials.ts` WRAPS A SHOPIFY TOKEN (and install stores what it wraps)", () => {
  const offenders = ALL.filter((f) => /\bencryptTokenSet\s*\(/.test(f.text))
    .map((f) => f.rel)
    .filter((rel) => rel !== "lib/shopify/credentials.ts")
    .filter((rel) => rel !== "lib/shopify-auth/install.ts");
  assert.deepEqual(offenders, [], `unexpected callers: ${offenders}`);
  assert.match(INSTALL, /encryptTokenSet\(result\.tokens, workspace\._id, now\)/);
});

test("THE DECRYPT LIVES IN THE BOUNDARY, and hands the token to a CALLBACK", () => {
  assert.match(CREDENTIALS, /\bdecryptCredential\s*\(/);
  assert.match(CREDENTIALS, /export async function withShopifyAccessToken/);

  // No exported getter. That is how a credential reaches a log line or a queue
  // payload six months later.
  assert.doesNotMatch(CREDENTIALS, /export function getShopifyAccessToken/);
  assert.doesNotMatch(CREDENTIALS, /export function decryptShopifyAccessToken/);
  for (const name of [...CREDENTIALS.matchAll(/export (?:async )?function (\w+)/g)].map((m) => m[1])) {
    if (name === "withShopifyAccessToken") continue;
    assert.doesNotMatch(
      name,
      /^(get|read|load|fetch).*(Token|Plaintext|Decrypted)$/,
      `credentials.ts exports "${name}", which reads like a token getter`,
    );
  }
});

test("ONLY THE BOUNDARY DECRYPTS — the transport and the sync never do", () => {
  const offenders = ALL.filter((f) => /\bdecryptCredential\s*\(/.test(f.text))
    .map((f) => f.rel)
    .filter((rel) => !rel.startsWith("lib/crypto/"))
    .filter((rel) => !/^lib\/(google-ads|meta-ads|shopify)\/credentials\.ts$/.test(rel));
  assert.deepEqual(offenders, [], `files decrypting outside a boundary: ${offenders}`);
});

test("THE PLAINTEXT TOKEN NEVER LEAVES THE CALLBACK", () => {
  const API = source("lib/shopify/api.ts");
  assert.match(API, /"X-Shopify-Access-Token": ctx\.accessToken/);
  assert.equal((API.match(/ctx\.accessToken/g) ?? []).length, 1);
  assert.doesNotMatch(API, /return[^;]*accessToken/);
  assert.doesNotMatch(API, /Error\([^)]*accessToken/);
});

test("no route or component imports the envelope or the Shopify credentials module", () => {
  const offenders = ALL.filter((f) => f.rel.startsWith("components/") || f.rel.startsWith("app/"))
    .filter((f) => /from ["'].*(shopify\/credentials|crypto\/envelope)["']/.test(f.text))
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], `routes/components importing the boundary: ${offenders}`);
});

// ── the shop domain guard is not bypassable ──────────────────────────────────

test("EVERY SHOPIFY HOST IS BUILT THROUGH THE GUARD", () => {
  const offenders = ALL.filter((f) => f.rel !== "lib/shopify/shop-domain.ts")
    .filter((f) => /https:\/\/\$\{[^}]*\}/.test(f.text) && /myshopify|shopDomain/.test(f.text))
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], `files building a shop host themselves: ${offenders}`);
});

test("the token endpoint is reached through `shopAdminUrl`, which asserts the domain first", () => {
  assert.match(TOKEN_EXCHANGE, /shopAdminUrl\(shop, "\/admin\/oauth\/access_token"\)/);
  assert.match(source("lib/shopify/shop-domain.ts"), /export function shopAdminUrl[\s\S]{0,120}assertShopDomain\(shopDomain\)/);
});

// ── the webhook door ─────────────────────────────────────────────────────────

test("THE WEBHOOK HANDLER VERIFIES THE HMAC BEFORE IT PARSES OR ACTS ON ANYTHING", () => {
  // The handler's FIRST statement is the HMAC check, so no shop header, topic or body
  // parse (the scopes helper is only called from inside a topic) runs before it.
  const handler = WEBHOOKS.slice(WEBHOOKS.indexOf("export async function handleShopifyWebhook"));
  const body = handler.slice(handler.indexOf("{", handler.indexOf("Promise<WebhookResult>")) + 1).trimStart();
  assert.match(body, /^if \(!verifyWebhookHmac\(input\.rawBody, input\.hmac, secret\)\) return \{ status: 401/);
  assert.ok(handler.indexOf("scopesFromPayload(") > handler.indexOf("verifyWebhookHmac("));
  // The route reads the RAW body and hands it over untouched.
  assert.match(WEBHOOK_ROUTE, /const rawBody = await request\.text\(\)/);
  assert.doesNotMatch(WEBHOOK_ROUTE, /request\.json\(\)/);
});

test("no Shopify route or auth module trusts a workspace or user id from the request", () => {
  for (const [name, text] of [["webhook route", WEBHOOK_ROUTE], ["webhooks", WEBHOOKS], ["install", INSTALL]] as const) {
    assert.doesNotMatch(text, /body\.(workspaceId|userId)/, name);
    assert.doesNotMatch(text, /searchParams\.get\(["'](workspaceId|userId)["']\)/, name);
  }
});

// ── nothing leaks ────────────────────────────────────────────────────────────

test("NO AUDIT ROW CARRIES A TOKEN, A SESSION TOKEN OR THE APP SECRET", () => {
  const detailObjects = (text: string) =>
    [...text.matchAll(/detail:\s*(\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})/g)].map((m) => m[1]);

  let found = 0;
  for (const [name, text] of [["webhooks", WEBHOOKS], ["install", INSTALL], ["credentials", CREDENTIALS]] as const) {
    for (const detail of detailObjects(text)) {
      found += 1;
      assert.doesNotMatch(detail, /\b(accessToken|refreshToken|idToken|apiSecret|rawBody)\b/, `${name} audits a secret: ${detail}`);
    }
  }
  assert.ok(found > 0, "expected audit detail objects to be found");
});

test("a token-endpoint failure carries a KIND and a STATUS, never a provider body", () => {
  const failures = [...TOKEN_EXCHANGE.matchAll(/\{\s*ok:\s*false,([^}]*)\}/g)].map((m) => m[1]);
  assert.ok(failures.length > 0, "expected failure results to be found");
  for (const fields of failures) {
    const keys = [...fields.matchAll(/(\w+):/g)].map((m) => m[1]);
    for (const key of keys) assert.ok(["kind", "status"].includes(key), `a failure carries "${key}"`);
  }
});

// ── the repository ───────────────────────────────────────────────────────────

test("EVERY REPOSITORY FUNCTION TAKES `workspaceId` AND FILTERS ON IT", () => {
  // ONE documented exception: the refresh keeper's fan-out read
  // (`listConnectionsWithRefreshExpiringBefore`) returns IDS ONLY across installations
  // for the Phase 4 cron, the same shape as the SaaS cron fan-outs.
  const FANOUT = new Set(["listConnectionsWithRefreshExpiringBefore"]);
  const fns = [...REPO.matchAll(/export async function (\w+)\(([\s\S]*?)\)\s*:/g)];
  assert.ok(fns.length >= 5, "expected the repository's functions to be found");
  for (const [, name, args] of fns) {
    if (FANOUT.has(name)) continue;
    if (/workspaceId/.test(args)) continue;
    const typeName = /:\s*(\w+)\s*,?\s*$/.exec(args.trim())?.[1];
    assert.ok(typeName, `${name} takes neither a workspaceId nor a named input type`);
    const iface = new RegExp(`interface ${typeName} \\{([\\s\\S]*?)\\n\\}`).exec(REPO);
    assert.ok(iface, `${name}: ${typeName} is not declared here`);
    assert.match(iface[1], /workspaceId/, `${name}: ${typeName} must carry a workspaceId`);
  }
  const queries = [...REPO.matchAll(/ShopifyConnection\.\w+\(\s*\{([^}]*)\}/g)];
  assert.ok(queries.length >= 4, "expected model queries to be found");
  for (const [, filter] of queries) {
    if (/refreshTokenExpiresAt/.test(filter) && !/workspaceId/.test(filter)) continue; // the fan-out read above
    assert.match(filter, /workspaceId/, `a query filters without a tenant: ${filter}`);
  }
});

test("the repository is the ONLY caller of the model", () => {
  const offenders = ALL.filter((f) => /\bShopifyConnection\b/.test(f.text))
    .map((f) => f.rel)
    .filter(
      (rel) =>
        !rel.startsWith("lib/db/models/") &&
        rel !== "lib/db/repo/shopify-connections.ts" &&
        rel !== "scripts/sync-indexes.ts",
    );
  assert.deepEqual(offenders, [], `files reaching the model directly: ${offenders}`);
});

// ── uninstall (the only disconnect, S5) ──────────────────────────────────────

test("APP/UNINSTALLED DESTROYS THE SHOPIFY CREDENTIALS, after marking the installation", () => {
  const block = WEBHOOKS.slice(WEBHOOKS.indexOf('case "app/uninstalled"'), WEBHOOKS.indexOf('case "app/scopes_update"'));
  const mark = block.indexOf("markWorkspaceUninstalled(");
  const destroy = block.indexOf("destroyShopifyCredentials(");
  assert.ok(mark > -1 && destroy > -1 && mark < destroy);
});

// ── scope creep ──────────────────────────────────────────────────────────────

test("NO UNBUILT FEATURE'S SCOPE IS REQUESTED", () => {
  const scopes = source("lib/shopify/scopes.ts");
  for (const forbidden of ["read_orders", "read_customers", "write_products", "read_all_orders"]) {
    assert.doesNotMatch(scopes, new RegExp(`"${forbidden}"`), `must not request ${forbidden}`);
  }
});

test("THE ADMIN API HAS EXACTLY ONE DOOR", () => {
  // INVERTED IN PHASE 2. Phase 1 asserted there was no Admin API caller at all;
  // now there is exactly one, and that is the property worth keeping — a second
  // caller is a second place the metering, the credential resolution and the
  // 200-with-errors check could be forgotten.
  //
  // ITS "no UI" HALF MOVED TO ITS OWN TEST IN PHASE 3. Two scans checking the
  // same thing drift, and only one of them gets updated.
  const adminCallers = ALL.filter((f) => /\/admin\/api\//.test(f.text)).map((f) => f.rel);
  assert.deepEqual(adminCallers, ["lib/shopify/api.ts"], `unexpected Admin API callers: ${adminCallers}`);
});


// ── Phase 2: the Admin API transport ────────────────────────────────────────

test("THE TRANSPORT METERS BEFORE IT RESOLVES THE CREDENTIAL", () => {
  const API = source("lib/shopify/api.ts");
  const limit = API.indexOf("consumeRateLimit(");
  const cost = API.indexOf("reserveWorkspaceCost(");
  const credential = API.indexOf("withShopifyAccessToken(");
  // Adapted in Phase 3: the request is sent by `sendAdminRequest` (which calls the
  // injected `fetchImpl`), so its call site inside the credential callback is the marker.
  const request = API.indexOf("sendAdminRequest(ctx");

  assert.ok(limit > -1 && cost > -1 && credential > -1 && request > -1);
  // A throttled workspace must never trigger a decryption.
  assert.ok(limit < cost, "the rate limit must precede the cost reservation");
  assert.ok(cost < credential, "the reservation must precede the credential");
  assert.ok(credential < request, "the credential must precede the request");
  // And a call that never reached Shopify gives its reservation back.
  assert.match(API, /releaseWorkspaceCost\(/);
});

test("THERE IS NO GENERIC GRAPHQL ESCAPE HATCH", () => {
  // D43's rule: a generic door makes "is this a read, and what does it cost?"
  // the caller's judgement, and the first caller to get it wrong meters a
  // catalogue walk as one operation.
  const API = source("lib/shopify/api.ts");
  assert.doesNotMatch(API, /export (async )?function (graphql|query|request|call)\b/);
  // `callShopifyAdmin` is the private door and is NOT exported.
  assert.doesNotMatch(API, /export async function callShopifyAdmin/);
  assert.match(API, /export async function fetchProductPage/);
});

test("A 200 CARRYING `errors[]` IS REFUSED BEFORE `data` IS READ", () => {
  // The most damaging way this integration could be wrong: a revoked token
  // arriving as an empty catalogue, which a complete run would apply by
  // deleting every product row.
  const API = source("lib/shopify/api.ts");
  const guard = API.indexOf("assertNoGraphqlErrors(payload)");
  const ret = API.indexOf("return payload;");
  assert.ok(guard > -1 && ret > -1 && guard < ret);
});

test("ONLY A COMPLETE RUN MAY DELETE", () => {
  const SYNC = source("lib/shopify/sync.ts");
  assert.match(SYNC, /const removed = complete\s*\?\s*await ports\.deleteNotInBatch/);
  // And the walk is bounded, so a cursor that never ends cannot loop forever.
  assert.match(SYNC, /pages >= MAX_PAGES/);
});

test("the sync layer imports no transport, no repository and no clock", () => {
  // It takes ports, which is what makes every failure path fixture-reachable.
  const SYNC = source("lib/shopify/sync.ts");
  assert.doesNotMatch(SYNC, /from "\.\.\/db\//);
  assert.doesNotMatch(SYNC, /\bfetch\(/);
  assert.doesNotMatch(SYNC, /new Date\(\)/);
  assert.doesNotMatch(SYNC, /Date\.now\(\)/);
});

test("NOTHING IN THE SHOPIFY LAYER READS A CLOCK OR A KEY IT SHOULD NOT", () => {
  const PRODUCTS = source("lib/shopify/products.ts");
  // The normaliser is pure: no I/O, no clock, no database.
  assert.doesNotMatch(PRODUCTS, /\bfetch\(|process\.env|from "\.\.\/db\//);
});

// ── Phase 2: the sync route ─────────────────────────────────────────────────

test("THE SYNC ROUTE ENQUEUES; IT DOES NOT WALK THE CATALOGUE", () => {
  // Phase 5: ported to /api/shopify/sync (S3: no workspace segment).
  const SYNC_ROUTE = source("app/api/shopify/sync/route.ts");
  assert.match(SYNC_ROUTE, /enqueueWorkspaceJob\("shopify\.product_sync"/);
  // A catalogue is unbounded; a route that walked it would die at the platform
  // timeout with a partial write and no way to report it.
  assert.doesNotMatch(SYNC_ROUTE, /fetchProductPage|syncShopifyProducts/);
});

test("the run id IS the job key, so a double-pressed Sync is one job", () => {
  // Phase 5: ported to /api/shopify/sync (S3: no workspace segment).
  const SYNC_ROUTE = source("app/api/shopify/sync/route.ts");
  assert.match(SYNC_ROUTE, /jobKey: syncBatchId/);
  assert.match(SYNC_ROUTE, /syncBatchId,/);
  // And the payload parser re-checks it, so a hand-built payload cannot differ.
  const PAYLOAD = source("lib/queue/payload.ts");
  assert.match(PAYLOAD, /candidate\.jobKey !== candidate\.syncBatchId/);
});

test("the GET spends nothing — a page load never calls a provider", () => {
  // Phase 5: ported to /api/shopify/sync (S3: no workspace segment).
  const SYNC_ROUTE = source("app/api/shopify/sync/route.ts");
  const get = SYNC_ROUTE.slice(SYNC_ROUTE.indexOf("export async function GET"), SYNC_ROUTE.indexOf("export async function POST"));
  assert.doesNotMatch(get, /fetchProductPage|enqueueWorkspaceJob|withShopifyAccessToken/);
});

test("both sync verbs authorize before they read anything", () => {
  // Phase 5: ported to /api/shopify/sync (S3: no workspace segment).
  const SYNC_ROUTE = source("app/api/shopify/sync/route.ts");
  // Phase 5: one helper does both (verified session token → installed workspace).
  const access = SYNC_ROUTE.indexOf("requireWorkspace(request)");
  const read = SYNC_ROUTE.search(/findShopifyConnection\(|loadShopifySyncView\(/);
  assert.ok(access > -1 && access < read);
  assert.equal((SYNC_ROUTE.match(/requireWorkspace\(request\)/g) ?? []).length, 2);
});

// ── Phase 2: scope is still products only ───────────────────────────────────

test("THE QUERY READS PRODUCTS AND NOTHING ELSE", () => {
  const API = source("lib/shopify/api.ts");
  for (const forbidden of ["orders", "customers", "draftOrders", "inventoryLevel", "checkout", "fulfillment", "payouts"]) {
    assert.doesNotMatch(API, new RegExp(`\\b${forbidden}\\b`, "i"), `must not query ${forbidden}`);
  }
});

test("no mutation is ever sent to Shopify", () => {
  const API = source("lib/shopify/api.ts");
  assert.doesNotMatch(API, /\bmutation\b/i);
});

test("EVERY DESTINATION FIELD THE NORMALISER READS IS ONE THE QUERY ASKS FOR", () => {
  // A normaliser looking for a key nobody requested from Shopify is a rule that
  // silently does not exist — it would read `undefined` forever and every
  // product would fall through to "no destination", which is the exact bug this
  // eligibility rule was written to fix.
  const API = source("lib/shopify/api.ts");
  const PRODUCTS = source("lib/shopify/products.ts");

  const declared = /const DESTINATION_FIELDS = \[([^\]]+)\]/.exec(PRODUCTS);
  assert.ok(declared, "products.ts must declare its destination fields in one list");

  const fields = [...declared[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(fields.length > 0, "the destination list must not be empty");

  for (const field of fields) {
    assert.match(API, new RegExp(`^\\s*${field}\\s*$`, "m"), `the query must request ${field}`);
  }
  // The published page must be preferred over any fallback, so a preview URL
  // can never displace a product page a customer can actually reach.
  assert.equal(fields[0], "onlineStoreUrl");
});

// ── Phase 3: the UI ─────────────────────────────────────────────────────────

test("THE SHOPIFY UI IS EXACTLY THE THREE FILES THIS PHASE TOUCHES", () => {
  // INVERTED IN PHASE 3. Phase 2 asserted there was no Shopify UI at all; the
  // property worth keeping is that it stays the two intended surfaces, so a
  // third one is a deliberate decision rather than something that accretes.
  const components = ALL.filter((f) => f.rel.startsWith("components/"))
    .filter(
      (f) =>
        /from ["'][^"']*\/shopify\//.test(f.text) ||
        /connections\/shopify/.test(f.text) ||
        /shopify\/products/.test(f.text) ||
        // Phase 5: the routes moved under /api/shopify (S3).
        /\/api\/shopify/.test(f.text),
    )
    .map((f) => f.rel)
    .sort();
  // `AdWorkspace` MOUNTS the panel and carries its state into the ad's own
  // Save. `AdFormatPanel` is the fourth and it is a DELIBERATE addition rather
  // than accretion: the ad screen used to ask "what are you advertising?" in
  // two places that could show different answers, so the subject kinds and the
  // product selection were merged into it. It reads the subject VOCABULARY
  // (a type) and the products route, and it still holds no credential, no
  // transport and no repository — asserted by the scans below.
  //
  // `AdSubjectPanel` is kept: it is no longer mounted on the ad screen, and it
  // stays listed so its removal is a decision somebody makes on purpose.
  //
  // `components/landing/StoreEntryForm.tsx` (2026-12-10, the public landing page) is a deliberate
  // addition: it imports ONLY the pure `lib/shopify/store-entry` parser (no credential, no
  // transport, no repository — the scans below cover every component) to turn a typed store
  // address into the merchant's own admin link.
  assert.deepEqual(components, [
    "components/campaigns/ad/AdFormatPanel.tsx",
    "components/campaigns/ad/AdSubjectPanel.tsx",
    "components/campaigns/ad/AdWorkspace.tsx",
    "components/landing/StoreEntryForm.tsx",
    // Phase 5: the Polaris rebuild of the SaaS ShopifyConnectionPanel.
    "components/settings/ShopifyProductsPanel.tsx",
  ]);
});

test("NO COMPONENT NAMES A TOKEN, A KEY OR AN APP SECRET", () => {
  const offenders = ALL.filter((f) => f.rel.startsWith("components/"))
    .filter((f) =>
      /accessTokenEnc|SHOPIFY_API_SECRET|SHOPIFY_API_KEY|X-Shopify-Access-Token|shpat_/.test(
        f.text,
      ),
    )
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], `components naming credential material: ${offenders}`);
});

test("NO COMPONENT IMPORTS THE TRANSPORT, THE BOUNDARY OR A REPOSITORY", () => {
  const offenders = ALL.filter((f) => f.rel.startsWith("components/"))
    .filter((f) =>
      /from ["'][^"']*shopify\/(api|credentials|oauth|hmac)["']/.test(f.text) ||
      /from ["'][^"']*db\/repo\//.test(f.text),
    )
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], `components reaching the server layer: ${offenders}`);
});

test("THE PANEL RENDERS THE SERVER'S SYNC VERDICT — it does not re-derive one", () => {
  const PANEL = source("components/settings/ShopifyProductsPanel.tsx");
  // `describeSyncStatus` is pure, lives in lib and is tested there. A panel
  // that decided "is it still running" would eventually disagree with the row
  // the worker actually wrote.
  assert.match(PANEL, /status\.polling/);
  assert.match(PANEL, /\{status\.label\}/);
  assert.match(PANEL, /\{status\.detail\}/);
  assert.doesNotMatch(PANEL, /describeSyncStatus\(/);
  assert.doesNotMatch(PANEL, /lastSyncStatus === /);
});

test("A SYNC IN FLIGHT DISABLES THE SYNC BUTTON", () => {
  const PANEL = source("components/settings/ShopifyProductsPanel.tsx");
  assert.match(PANEL, /const syncing = busy === "sync" \|\| Boolean\(status\?\.busy\)/);
  assert.match(PANEL, /disabled=\{syncing \|\| !view\.hasCredential\}/);
});

test("the panel polls, and stops when the server says to", () => {
  const PANEL = source("components/settings/ShopifyProductsPanel.tsx");
  assert.match(PANEL, /next\?\.syncStatus\?\.polling && pollsRef\.current < MAX_POLLS/);
  // The timer is cleared on unmount.
  assert.match(PANEL, /clearTimeout\(pollRef\.current\)/);
});

test("the panel calls only the existing Shopify routes", () => {
  const PANEL = source("components/settings/ShopifyProductsPanel.tsx");
  const paths = [...PANEL.matchAll(/\$\{base\}\/(\w+)/g)].map((m) => m[1]).sort();
  // Phase 5: `sync` only. There is no start (installing IS connecting) and no
  // disconnect (uninstalling IS disconnecting) — S4.
  assert.deepEqual([...new Set(paths)], ["sync"]);
  assert.match(PANEL, /const base = `\/api\/shopify`/);
});

// SaaS "DISCONNECT IS CONFIRMED FIRST" (panel) is dropped: there is no merchant
// disconnect here — uninstalling the app is the disconnect (S4/S5).

// ── Phase 3: the ad subject ─────────────────────────────────────────────────

test("THE SELECTION REFERENCES OUR ROW ID, NEVER SHOPIFY'S", () => {
  // Ours is workspace-scoped and survives a re-sync. A raw Shopify id is unique
  // only within a store and would be ambiguous the moment two workspaces
  // connect the same shop.
  const SUBJECT = source("lib/shopify/ad-subject.ts");
  assert.match(SUBJECT, /shopifyProductRef/);
  const PANEL = source("components/campaigns/ad/AdSubjectPanel.tsx");
  assert.doesNotMatch(PANEL, /shopifyProductId/);
  assert.doesNotMatch(PANEL, /gid:\/\//);
});

test("THE PRODUCT REFERENCE IS RE-CHECKED AGAINST THIS WORKSPACE", () => {
  // It arrives in a request body. A document id is never an authorization
  // check (invariant 3).
  const AD_ROUTE = source(
    "app/api/meta-pipelines/[metaPipelineId]/ad/route.ts",
  );
  assert.match(AD_ROUTE, /findShopifyProductForWorkspace\(id, subject\.shopifyProductRef\)/);
  const REPO = source("lib/db/repo/shopify-products.ts");
  assert.match(REPO, /findOne\(\{ _id: productId, workspaceId \}\)/);
});

test("AN OMITTED SUBJECT LEAVES THE STORED ONE ALONE", () => {
  // Every ad written before this phase must keep working untouched.
  const AD_ROUTE = source(
    "app/api/meta-pipelines/[metaPipelineId]/ad/route.ts",
  );
  // The condition gained a second arm when the subject moved to being derived
  // from the saved cards, and the guarantee is unchanged: with NO cards and no
  // subject in the body, the block does not run and the stored subject stands.
  assert.match(
    AD_ROUTE,
    /if \(input\.subjectKind !== undefined \|\| cardsForSubject\.length > 0\)/,
  );
  assert.match(AD_ROUTE, /subjectKind: z\.enum\(AD_SUBJECT_KIND_VALUES\)\.optional\(\)/);
});

test("the subject is saved through the ad's OWN PUT — not a second writer", () => {
  const WORKSPACE = source("components/campaigns/ad/AdWorkspace.tsx");
  assert.match(WORKSPACE, /subjectKind: subject\.kind/);
  // One Save, one request. The panel itself writes nothing.
  const PANEL = source("components/campaigns/ad/AdSubjectPanel.tsx");
  assert.doesNotMatch(PANEL, /method: "(PUT|POST|DELETE)"/);
});

test("THE PICKER DOES NOT FETCH ON MOUNT", () => {
  // D24's rule, and the one the Meta account picker already follows.
  const PANEL = source("components/campaigns/ad/AdSubjectPanel.tsx");
  assert.doesNotMatch(PANEL, /useEffect/);
  assert.match(PANEL, /onClick=\{loadProducts\}/);
});

test("the products route is FREE and workspace-scoped", () => {
  const ROUTE = source("app/api/shopify/products/route.ts");
  assert.match(ROUTE, /requireWorkspace\(request\)/);
  assert.match(ROUTE, /listShopifyProducts\(workspace\._id/);
  // No Shopify call: these rows were written by a sync.
  assert.doesNotMatch(ROUTE, /fetchProductPage|withShopifyAccessToken|syncShopifyProducts/);
});

test("the products route exposes no credential and no internal bookkeeping", () => {
  const ROUTE = source("app/api/shopify/products/route.ts");
  for (const denied of ["accessTokenEnc", "syncBatchId", "shopifyProductId"]) {
    assert.doesNotMatch(
      ROUTE,
      new RegExp(`\\b${denied}:`),
      `the projection must not carry ${denied}`,
    );
  }
});

test("A CHOSEN PRODUCT'S FACTS ADD TO THE STORE'S, never replace them", () => {
  const GENERATE = source(
    "app/api/meta-pipelines/[metaPipelineId]/creative/generate/route.ts",
  );
  assert.match(
    GENERATE,
    /\[\.\.\.\(chosen\?\.productFacts \?\? \[\]\), \.\.\.\(grounding\?\.productFacts \?\? \[\]\)\]/,
  );
  // And the grounding check is untouched — this phase widens the evidence pool
  // with the merchant's own catalogue; it weakens nothing.
  assert.doesNotMatch(GENERATE, /skipGrounding|bypassGrounding/);
});

test("PHASE 3 BUILDS NO IMAGE GENERATION AND NO CAROUSEL", () => {
  const PANEL = source("components/campaigns/ad/AdSubjectPanel.tsx");
  assert.doesNotMatch(PANEL, /carousel|dynamic creative|generate.*image/i);
});
