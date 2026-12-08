import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import * as credentials from "./credentials";
import { tokenExpiryState, META_TOKEN_EXPIRY_WARNING_DAYS } from "./credentials";
import { metaApiVersion, DEFAULT_META_API_VERSION, META_CALLBACK_PATH } from "./oauth";
import { repoRel, readSourceText } from "../testing/source-scan";

// ─────────────────────────────────────────────────────────────────────────────
// THE META CREDENTIAL BOUNDARY AND THE METERED TRANSPORT, ASSERTED
// STRUCTURALLY — the same technique as lib/google-ads/credential-boundary.test.ts
// and for the same reason: "no route logs a Meta token" is a statement about
// the whole source tree, so it is checked against the source tree.
//
// COMMENTS ARE STRIPPED FIRST. Step 3's equivalent failed on its first run
// because a file's header EXPLAINED the rule using the words it scanned for.
// The files here describe forbidden calls at length, so it is not optional.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

function sourceFiles(): { rel: string; text: string }[] {
  const out: { rel: string; text: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === ".next" || entry === ".git") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry)) {
        out.push({
          rel: repoRel(REPO_ROOT, full),
          text: stripComments(readSourceText(full)),
        });
      }
    }
  };
  for (const dir of ["lib", "app", "scripts", "components"]) walk(join(REPO_ROOT, dir));
  return out;
}

const NON_TEST = (): { rel: string; text: string }[] =>
  sourceFiles().filter((f) => !/\.test\.tsx?$/.test(f.rel));

// ── who may decrypt ────────────────────────────────────────────────────────

test("ONLY lib/meta-ads/credentials.ts DECRYPTS A META CREDENTIAL", () => {
  // The Google boundary test asserts the same property from its side and its
  // allow-list now names this file too — so the two tests cross-check each
  // other rather than each guarding half the tree.
  const offenders = NON_TEST()
    .filter((f) => /\bdecryptCredential\s*\(/.test(f.text))
    .map((f) => f.rel)
    .filter(
      (rel) =>
        rel !== "lib/crypto/envelope.ts" &&
        rel !== "lib/google-ads/credentials.ts" &&
        rel !== "lib/meta-ads/credentials.ts" &&
        // Shopify Phase 2. Kept in step with the Google-side allow-list on
        // purpose — the two tests cross-check each other, and a boundary named
        // in one but not the other would make whichever ran first the only real
        // guard.
        rel !== "lib/shopify/credentials.ts",
    );

  assert.deepEqual(offenders, [], `these files decrypt outside a boundary: ${offenders.join(", ")}`);
});

test("no ROUTE or COMPONENT imports the envelope module", () => {
  const offenders = NON_TEST()
    .filter((f) => f.rel.startsWith("app/") || f.rel.startsWith("components/"))
    .filter((f) => /from ["'].*crypto\/envelope["']/.test(f.text))
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], offenders.join(", "));
});

test("THE BOUNDARY EXPOSES NO GETTER THAT RETURNS A META TOKEN", () => {
  // An exported getter is how a token ends up in a log line or a job payload
  // six months later. The callback shape is what prevents it — and it matters
  // MORE on Meta than on Google, because the stored value IS the live
  // credential rather than a refresh token.
  const exported = Object.keys(credentials);
  for (const name of exported) {
    assert.equal(
      /^(get|read|load|fetch)?.*(AccessToken|Token|Plaintext|Decrypted)$/.test(name) &&
        !name.startsWith("encrypt") &&
        name !== "withMetaAccessToken",
      false,
      `credentials.ts exports "${name}", which reads like a token getter`,
    );
  }
  assert.equal(exported.includes("getMetaAccessToken"), false);
  assert.equal(exported.includes("decryptMetaAccessToken"), false);
  // The intended surface IS present, so this is not vacuous.
  assert.ok(exported.includes("withMetaAccessToken"));
  assert.ok(exported.includes("revokeMetaCredentialAtProvider"));
  assert.ok(exported.includes("verifyMetaConnection"));
});

// ── what may be logged ─────────────────────────────────────────────────────

test("THE META OAUTH TRANSPORT LOGS NOTHING AT ALL", () => {
  // Its request bodies carry the app secret (in a query string, by Meta's
  // design) and its responses carry access tokens.
  const oauth = NON_TEST().find((f) => f.rel === "lib/meta-ads/oauth.ts");
  assert.ok(oauth, "lib/meta-ads/oauth.ts not found");
  assert.equal(/console\./.test(oauth.text), false, "lib/meta-ads/oauth.ts must not log");
});

test("the credential boundary and the Graph transport log nothing", () => {
  for (const rel of ["lib/meta-ads/credentials.ts", "lib/meta-ads/api.ts"]) {
    const file = NON_TEST().find((f) => f.rel === rel);
    assert.ok(file, `${rel} not found`);
    assert.equal(/console\./.test(file.text), false, `${rel} must not log`);
  }
});

test("NOTHING LOGS A META TOKEN, THE APP SECRET OR THE PROOF", () => {
  const dangerous =
    /console\.(log|info|warn|error|debug)\([^)]*\b(accessToken|access_token|appSecret|app_secret|appsecret_proof|appSecretProof|META_APP_SECRET|fb_exchange_token|input_token)\b/;
  const offenders = NON_TEST()
    .filter((f) => dangerous.test(f.text))
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], `these files log Meta credential material: ${offenders.join(", ")}`);
});

test("no Meta route logs a raw provider payload or the OAuth state", () => {
  const offenders = NON_TEST()
    .filter((f) => f.rel.includes("meta") && f.rel.startsWith("app/"))
    .filter((f) => /console\.[a-z]+\([^)]*\b(state|body|payload|response|code)\b\s*[,)]/.test(f.text))
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], offenders.join(", "));
});

// ── what may be returned ───────────────────────────────────────────────────

function responseBodies(text: string): string[] {
  const bodies: string[] = [];
  const marker = "NextResponse.json(";
  let index = text.indexOf(marker);
  while (index !== -1) {
    let depth = 0;
    let end = index + marker.length - 1;
    for (let i = index + marker.length - 1; i < text.length; i += 1) {
      if (text[i] === "(") depth += 1;
      else if (text[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    bodies.push(text.slice(index + marker.length, end));
    index = text.indexOf(marker, end);
  }
  return bodies;
}

test("NO META CREDENTIAL MATERIAL APPEARS IN ANY ROUTE RESPONSE BODY", () => {
  const words = [
    "accessTokenEnc",
    "accessToken",
    "access_token",
    "appSecret",
    "appsecret_proof",
    "appSecretProof",
    "ciphertext",
  ];
  const offenders: string[] = [];

  for (const file of NON_TEST().filter((f) => f.rel.startsWith("app/"))) {
    for (const body of responseBodies(file.text)) {
      // A `Boolean(x)` presence check is a boolean, not a fragment of a secret.
      const stripped = body.replace(/Boolean\([^)]*\)/g, "PRESENCE");
      for (const word of words) {
        if (new RegExp(`\\b${word}\\b`).test(stripped)) {
          offenders.push(`${file.rel}: "${word}" in a response body`);
        }
      }
    }
  }
  assert.deepEqual(offenders, [], offenders.join("; "));
});

test("the response scanner is proven hostile", () => {
  const sample = `return NextResponse.json({ ok: true, accessToken: conn.accessTokenEnc });`;
  const bodies = responseBodies(sample);
  assert.equal(bodies.length, 1);
  assert.match(bodies[0], /accessToken/);
});

test("every Meta route hands a connection over through the ALLOW-LIST projection", () => {
  const routes = NON_TEST().filter(
    (f) => f.rel.startsWith("app/api/") && f.rel.includes("meta") && /connection:/.test(f.text),
  );
  assert.ok(routes.length > 0, "expected Meta routes returning a connection");
  for (const file of routes) {
    assert.match(file.text, /toPublicMetaConnection/, `${file.rel} bypasses the projection`);
    assert.equal(
      /serializeDoc\s*\(/.test(file.text),
      false,
      `${file.rel} uses serializeDoc on a connection`,
    );
  }
});

// ── the metered transport is the only door ─────────────────────────────────

test("EVERY GRAPH REQUEST GOES THROUGH THE METERED TRANSPORT", () => {
  // §3.6.5's rule applied to Meta. `adpilot`'s client.ts reads
  // META_ACCESS_TOKEN from the environment at ~dozens of call sites; one door
  // is the whole point of this layer.
  const allowed = new Set([
    "lib/meta-ads/api.ts",
    // The OAuth transport predates a workspace credential by construction: it
    // runs during connect, when there is no stored token to meter against.
    "lib/meta-ads/oauth.ts",
  ]);
  const offenders = NON_TEST()
    .filter((f) => /graph\.facebook\.com|facebook\.com\/v\d/.test(f.text))
    .map((f) => f.rel)
    .filter((rel) => !allowed.has(rel));
  assert.deepEqual(offenders, [], `Graph requests outside the transport: ${offenders.join(", ")}`);
});

test("the Graph transport RATE-LIMITS, METERS AND RESOLVES THE CREDENTIAL", () => {
  const api = NON_TEST().find((f) => f.rel === "lib/meta-ads/api.ts");
  assert.ok(api, "lib/meta-ads/api.ts not found");
  assert.match(api.text, /consumeRateLimit\s*\(/, "the transport does not rate-limit");
  assert.match(api.text, /reserveWorkspaceCost\s*\(/, "the transport does not meter");
  assert.match(api.text, /withMetaAccessToken\s*\(/, "the transport bypasses the boundary");
  // Reads and writes must use SEPARATE counters.
  assert.match(api.text, /meta_graph_read/);
  assert.match(api.text, /meta_graph_write/);
});

test("`appsecret_proof` IS SENT ON EVERY AUTHENTICATED GRAPH CALL", () => {
  // With it, a stolen access token is unusable without the app secret too.
  const api = NON_TEST().find((f) => f.rel === "lib/meta-ads/api.ts");
  assert.ok(api);
  assert.match(api.text, /appsecret_proof/);
  // It is built inside the credential boundary, not by callers.
  const creds = NON_TEST().find((f) => f.rel === "lib/meta-ads/credentials.ts");
  assert.ok(creds);
  assert.match(creds.text, /appSecretProof\(/);
});

test("THERE IS NO GENERIC GRAPH ESCAPE HATCH", () => {
  // A `graphRequest(path, method)` export would make "is this a write?" a
  // caller's judgement, and the first caller to get it wrong meters a campaign
  // creation as a read.
  const api = NON_TEST().find((f) => f.rel === "lib/meta-ads/api.ts");
  assert.ok(api);
  assert.equal(
    /export async function graphRequest|export async function graphGet|export async function graphPost/.test(
      api.text,
    ),
    false,
    "a generic Graph export exists",
  );
});

test("no component (client bundle) imports the Meta server modules", () => {
  const offenders = NON_TEST()
    .filter((f) => f.rel.startsWith("components/"))
    .filter((f) => /from ["'].*meta-ads\/(credentials|oauth|api)["']/.test(f.text))
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], offenders.join(", "));
});

test("no route or component reads a Meta secret from the environment directly", () => {
  // `loadMetaOAuthApp` is the one reader, so a missing variable produces one
  // message naming what is missing rather than four different failures.
  const offenders = NON_TEST()
    .filter((f) => f.rel.startsWith("app/") || f.rel.startsWith("components/"))
    .filter((f) => /process\.env\.META_APP_SECRET/.test(f.text))
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], offenders.join(", "));
});

// ── the single-tenant assumption is gone ───────────────────────────────────

test("NOTHING READS A PER-MERCHANT META CREDENTIAL FROM THE ENVIRONMENT", () => {
  // v1 §4's porting checklist: "replace every META_ACCESS_TOKEN env read with a
  // MetaAdsConnection lookup by workspaceId". This asserts the replacement.
  const forbidden = /process\.env\.(META_ACCESS_TOKEN|META_AD_ACCOUNT_ID|META_PAGE_ID|META_TEST_)/;
  const offenders = NON_TEST()
    .filter((f) => forbidden.test(f.text))
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], `single-tenant Meta reads: ${offenders.join(", ")}`);
});

// ── the redirect URI belongs to THIS application ───────────────────────────

test("THE CALLBACK PATH IS THIS PROJECT'S OWN, AND IT IS ENFORCED", () => {
  // The Meta app credentials are shared with a sibling deployment whose
  // callback is `/api/meta/callback`. A configured value pointing there would
  // send authorization codes to that application — succeeding, silently, in the
  // wrong place.
  assert.equal(META_CALLBACK_PATH, "/api/oauth/meta/callback");
  assert.notEqual(META_CALLBACK_PATH, "/api/meta/callback");

  // The route file exists at exactly that path.
  const callback = NON_TEST().find(
    (f) => f.rel === "app/api/oauth/meta/callback/route.ts",
  );
  assert.ok(callback, "the callback route is not at META_CALLBACK_PATH");

  // And both the start route and the callback pass `requiredPath`.
  for (const rel of [
    "app/api/connections/meta/start/route.ts",
    "app/api/oauth/meta/callback/route.ts",
  ]) {
    const file = NON_TEST().find((f) => f.rel === rel);
    assert.ok(file, `${rel} not found`);
    assert.match(file.text, /requiredPath:\s*META_CALLBACK_PATH/, `${rel} does not enforce the path`);
  }
});

test("every Meta route authorizes through requireWorkspace(request)", () => {
  const routes = NON_TEST().filter(
    (f) => f.rel.startsWith("app/api/connections/") && f.rel.includes("/meta/"),
  );
  assert.ok(routes.length >= 5, `expected the Meta routes, found ${routes.length}`);
  for (const file of routes) {
    assert.match(file.text, /requireWorkspace\(request\)/, `${file.rel} does not authorize`);
    assert.equal(
      /ownerId:\s*session/.test(file.text),
      false,
      `${file.rel} inlines an owner predicate`,
    );
  }
});

// ── small units worth pinning ──────────────────────────────────────────────

test("the API version is validated, and a junk value falls back rather than breaking a URL", () => {
  const original = process.env.META_API_VERSION;
  try {
    process.env.META_API_VERSION = "v23.0";
    assert.equal(metaApiVersion(), "v23.0");
    for (const bad of ["", "  ", "23.0", "latest", "v23", "../v1"]) {
      process.env.META_API_VERSION = bad;
      assert.equal(metaApiVersion(), DEFAULT_META_API_VERSION, `"${bad}"`);
    }
    delete process.env.META_API_VERSION;
    assert.equal(metaApiVersion(), DEFAULT_META_API_VERSION);
  } finally {
    if (original === undefined) delete process.env.META_API_VERSION;
    else process.env.META_API_VERSION = original;
  }
});

test("token expiry: absent is UNKNOWN, not healthy and not expired", () => {
  const now = new Date("2026-09-07T12:00:00.000Z");
  const DAY = 24 * 60 * 60 * 1000;
  assert.equal(tokenExpiryState(null, now), "unknown");
  assert.equal(tokenExpiryState(undefined, now), "unknown");
  assert.equal(tokenExpiryState(new Date(now.getTime() - 1), now), "expired");
  assert.equal(
    tokenExpiryState(new Date(now.getTime() + META_TOKEN_EXPIRY_WARNING_DAYS * DAY - 1), now),
    "expiring_soon",
  );
  assert.equal(
    tokenExpiryState(new Date(now.getTime() + (META_TOKEN_EXPIRY_WARNING_DAYS + 1) * DAY), now),
    "healthy",
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// THE CONNECTION UI (frontend, Step 6 follow-up).
//
// The panel and the picker are the surface a merchant actually uses, and the
// claims they make have to stay true as the components change. Static scans,
// because rendering React here would need a DOM this project has no runner for
// — so what is asserted is the shape: where the sentences come from, which
// routes are called, what never enters the client bundle, and that the two
// platforms stay independent.
// ─────────────────────────────────────────────────────────────────────────────

const PANEL = () =>
  stripComments(
    readSourceText(join(REPO_ROOT, "components/settings/MetaConnectionPanel.tsx")),
  );
const PICKER = () =>
  stripComments(
    readSourceText(join(REPO_ROOT, "components/settings/MetaAccountPicker.tsx")),
  );
const SETTINGS = () =>
  stripComments(
    readSourceText(join(REPO_ROOT, "app/app/settings/page.tsx")),
  );

test("THE META CONNECTION FLOW IS EXPOSED — no 'not available' placeholder left", () => {
  const settings = SETTINGS();
  assert.match(settings, /<MetaConnectionPanel/, "settings must render the Meta panel");
  // The old placeholder claimed the flow was not built. It is.
  assert.doesNotMatch(settings, /not available/i);
  assert.doesNotMatch(settings, /not built yet/i);
});

test("THE PANEL RENDERS THE STATE MACHINE'S OWN SENTENCES, AND DECIDES NOTHING", () => {
  const panel = PANEL();
  // Headline, detail and every gate come from `describeMetaConnection`, which
  // the SERVER computes — so the sentence shown and the sentence the routes
  // enforce cannot drift.
  assert.match(panel, /view\.headline/);
  assert.match(panel, /view\.detail/);
  assert.match(panel, /view\.accountPicker\.available/);
  assert.match(panel, /view\.needsReconnect/);
  // A disabled control always renders its reason.
  assert.match(panel, /view\.accountPicker\.reason/);
  // It must not re-derive availability from the connection's own fields.
  assert.doesNotMatch(panel, /status === "connected"/);
  assert.doesNotMatch(panel, /describeMetaConnection\(/);
});

test("EVERY CONTROL CALLS AN EXISTING META ROUTE — the UI adds no new endpoint", () => {
  const called = [...PANEL().matchAll(/connections\/meta\/(\w+)/g)].map((m) => m[1]);
  const picked = [...PICKER().matchAll(/connections\/meta\/(\w+)/g)].map((m) => m[1]);
  const all = new Set([...called, ...picked]);
  for (const route of all) {
    assert.ok(
      // `compatibility` (2026-09-25): which Pages Meta says can run ads with the
      // chosen ad account — read-only, added deliberately with the picker.
      // `pixels` (2026-09-25): the Sales Pixel list + selection, on the picker page.
      ["start", "accounts", "pages", "select", "verify", "disconnect", "compatibility", "pixels"].includes(route),
      `connections/meta/${route} is not one of the Meta connection routes`,
    );
  }
  // The whole flow is reachable: connect, both pickers, save, check, remove.
  for (const required of ["start", "accounts", "pages", "select", "verify", "disconnect", "compatibility"]) {
    assert.ok(all.has(required), `the UI never calls connections/meta/${required}`);
  }
});

test("THE UI TOUCHES NO OAUTH INTERNALS AND NO REDIRECT URI", () => {
  for (const [name, text] of [
    ["panel", PANEL()],
    ["picker", PICKER()],
  ] as const) {
    // The auth URL is built by the start route and only followed here.
    assert.doesNotMatch(text, /facebook\.com|graph\.facebook/, name);
    assert.doesNotMatch(text, /redirect_uri|META_OAUTH_REDIRECT_URI|client_id|scope=/, name);
    assert.doesNotMatch(text, /META_APP_ID|META_APP_SECRET/, name);
    assert.doesNotMatch(text, /appsecret_proof|access_token/, name);
  }
  assert.match(PANEL(), /body\?\.launchUrl/, "the panel must follow the route's own launchUrl");
  // S7: opened top-level with `_top`; the top frame is never navigated with window.location.
  assert.match(PANEL(), /window\.open\(body\.launchUrl, "_top"\)/);
  assert.doesNotMatch(PANEL(), /window\.location/);
});

test("THE PICKER DOES NOT FETCH ON MOUNT — no effect, no page-load spend", () => {
  const picker = PICKER();
  // Both lists are metered Graph reads (§3.6.5), and D24 rules out fetching in
  // an effect. The fetch is an explicit click.
  assert.doesNotMatch(picker, /useEffect/);
  assert.match(picker, /onClick=\{\(\) => void load\(\)\}/);
});

test("the picker refuses to save half a selection, and says why visibly", () => {
  const picker = PICKER();
  // A Meta ad needs both an ad account and a Page; the route refuses half of
  // one anyway, so the button reflects the same rule.
  assert.match(picker, /adAccountId\.trim\(\)\.length > 0 && pageId\.trim\(\)\.length > 0/);
  assert.match(picker, /Choose both an ad account and a Page to save/);
});

test("A FAILED READ IS NOT A FINDING, in the UI too", () => {
  const picker = PICKER();
  // "Meta did not answer" and "you have no ad accounts" are different facts
  // with different fixes, and the picker renders the route's own reason.
  assert.match(picker, /accountsReadable/);
  assert.match(picker, /pagesReadable/);
  assert.match(picker, /accountsReason/);
  assert.match(picker, /Nothing has been concluded about your account/);
});

test("THE DISCONNECT WARNING IS SHOWN BEFORE THE ACTION, and it is honest", () => {
  const panel = PANEL();
  assert.match(panel, /confirmingDisconnect/, "disconnect must take a deliberate second step");
  assert.match(panel, /keeps running and keeps spending/i);
  assert.match(panel, /cannot yet count live Meta campaigns/i);
  // It must not claim a number it does not have.
  assert.doesNotMatch(panel, /0 live campaigns|no live campaigns/i);
});

test("D1 IN THE UI: NOTHING HERE PAUSES, RESUMES OR LAUNCHES ANYTHING", () => {
  for (const [name, text] of [
    ["panel", PANEL()],
    ["picker", PICKER()],
  ] as const) {
    assert.doesNotMatch(text, /\/(pause|resume|launch)/, name);
    assert.doesNotMatch(text, /"ACTIVE"|"PAUSED"/, name);
  }
});

test("META STAYS INDEPENDENT OF GOOGLE IN THE UI", () => {
  const panel = PANEL();
  // The Meta panel must not READ the Google connection, the Google view or
  // Merchant Center — one platform's state can never gate the other's
  // controls. It may (and does) MENTION Google in prose, because telling a
  // merchant "your Google Ads connection is not affected" is the useful half
  // of every refusal the state machine writes; so this matches code
  // references, not the word.
  for (const forbidden of [
    /PublicGoogleConnection/,
    /GoogleConnectionView/,
    /describeGoogleConnection/,
    /googleView/,
    /connections\/google/,
    /merchantCenterId/,
    /hasMerchantCredential/,
  ]) {
    assert.doesNotMatch(panel, forbidden, String(forbidden));
  }
  // …and the settings page passes each panel its own connection and its own view.
  const settings = SETTINGS();
  assert.match(settings, /<MetaConnectionPanel connection=\{meta\} view=\{metaView\}/);
  assert.match(settings, /view=\{metaView\}/);
  assert.match(settings, /view=\{googleView\}/);
});

test("no credential material can reach the connection UI", () => {
  for (const [name, text] of [
    ["panel", PANEL()],
    ["picker", PICKER()],
  ] as const) {
    assert.doesNotMatch(text, /TokenEnc|keyVersion|ciphertext|ct/, name);
    // `hasCredential` is a boolean on the allow-list projection (D7).
    assert.doesNotMatch(text, /connection\.accessToken/, name);
  }
});

test("the picker page reads only the STORED connection — no Graph call on page load", () => {
  const page = stripComments(
    readFileSync(
      join(REPO_ROOT, "app/app/connections/meta/page.tsx"),
      "utf8",
    ),
  );
  assert.match(page, /findMetaConnection\(/);
  assert.match(page, /describeMetaConnection\(/);
  // It must not import the Graph transport or list anything itself.
  assert.doesNotMatch(page, /listAdAccounts|listPages|meta-ads\/api/);
  // And it authorizes before it reads.
  const auth = page.indexOf("requirePageSession(");
  const access = page.indexOf("ensureInstalled(");
  const read = page.indexOf("findMetaConnection(");
  assert.ok(auth > 0 && auth < access && access < read);
});
