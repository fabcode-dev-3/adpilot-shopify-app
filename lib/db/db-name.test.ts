import { test } from "node:test";
import assert from "node:assert/strict";

// RELATIVE import, not "@/": these are VALUE imports and jiti does not resolve
// the alias — a "@/" here makes every test in this directory fail to load.
// (Recorded in both reference CLAUDE.md files; do not "tidy" this.)
import {
  EXPECTED_DB_NAME,
  FORBIDDEN_DB_NAMES,
  normalizeDbName,
  isForbiddenDbName,
  parseDbNameFromUri,
  resolveDatabaseName,
  assertDatabaseName,
  DatabaseNameError,
  describeResolvedDatabase,
} from "./db-name";

const OK_URI = `mongodb+srv://u:p@cluster0.abcde.mongodb.net/${EXPECTED_DB_NAME}?retryWrites=true&w=majority`;

// ── normalizeDbName ─────────────────────────────────────────────────────────

test("normalizeDbName lowercases and strips separators", () => {
  assert.equal(normalizeDbName("AdPilot"), "adpilot");
  assert.equal(normalizeDbName("google-ads"), "googleads");
  assert.equal(normalizeDbName("google_ads"), "googleads");
  assert.equal(normalizeDbName("google ads"), "googleads");
  assert.equal(normalizeDbName("google.ads"), "googleads");
  assert.equal(normalizeDbName("googleAdsPilot"), "googleadspilot");
  assert.equal(normalizeDbName("adpilot_saas"), "adpilotsaas");
  assert.equal(normalizeDbName("adpilot_shopify"), "adpilotshopify");
});

test("every denylist entry is already normalized — an entry that is not can never match", () => {
  // The reference projects hit exactly this class of bug: a brand-filter entry
  // containing a digit could never match, because the normalizer stripped digits.
  // A silent no-op in a guard is worse than no guard.
  for (const entry of FORBIDDEN_DB_NAMES) {
    assert.equal(entry, normalizeDbName(entry), `denylist entry "${entry}" is not normalized`);
  }
});

// ── isForbiddenDbName — every variant the user named, plus separators/case ──

test("refuses the reference database names and their normalized variants", () => {
  const forbidden = [
    "adpilot",
    "AdPilot",
    "ADPILOT",
    "ad-pilot",
    "ad_pilot",
    "googleAdspilot",
    "googleadspilot",
    "GoogleAdsPilot",
    "google-ads-pilot",
    "google_ads_pilot",
    "google-ads",
    "google_ads",
    "googleAds",
    "GOOGLE-ADS",
    "adpilot-main",
    "adpilot_main",
  ];
  for (const name of forbidden) {
    assert.equal(isForbiddenDbName(name), true, `"${name}" should be forbidden`);
  }
});

test("does NOT refuse this project's own name, nor unrelated names", () => {
  assert.equal(isForbiddenDbName(EXPECTED_DB_NAME), false);
  assert.equal(isForbiddenDbName("adpilot_shopify"), false);
  assert.equal(isForbiddenDbName("adpilotshopify"), false);
  assert.equal(isForbiddenDbName("some_other_app"), false);
});

test("refuses the SaaS database this app was converted from, in every spelling (S11)", () => {
  for (const name of ["adpilot_saas", "adpilot-saas", "AdPilotSaaS", "ADPILOT_SAAS", "adpilot.saas", "adpilotsaas"]) {
    assert.equal(isForbiddenDbName(name), true, `"${name}" should be forbidden`);
    const r = resolveDatabaseName({ uri: `mongodb://h/${name}`, envDbName: name });
    assert.equal(r.ok === false && r.code, "forbidden_name");
  }
});

test("the copied-SaaS-URI mistake: an adpilot_saas URI beside MONGO_DB_NAME=adpilot_shopify is refused", () => {
  const r = resolveDatabaseName({
    uri: "mongodb+srv://u:p@cluster0.abcde.mongodb.net/adpilot_saas?retryWrites=true",
    envDbName: EXPECTED_DB_NAME,
  });
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.code, "uri_env_mismatch");
});

// ── parseDbNameFromUri ──────────────────────────────────────────────────────

test("parses the database out of every connection-string shape we expect", () => {
  assert.equal(parseDbNameFromUri("mongodb://localhost:27017/adpilot_shopify"), "adpilot_shopify");
  assert.equal(parseDbNameFromUri("mongodb://localhost/adpilot_shopify"), "adpilot_shopify");
  assert.equal(
    parseDbNameFromUri("mongodb+srv://user:pass@c0.abc.mongodb.net/adpilot_shopify"),
    "adpilot_shopify",
  );
  assert.equal(
    parseDbNameFromUri("mongodb+srv://u:p@c0.abc.mongodb.net/adpilot_shopify?retryWrites=true"),
    "adpilot_shopify",
  );
  // Several hosts, replica set
  assert.equal(
    parseDbNameFromUri("mongodb://h1:27017,h2:27017,h3:27017/adpilot_shopify?replicaSet=rs0"),
    "adpilot_shopify",
  );
  // Percent-encoded name
  assert.equal(parseDbNameFromUri("mongodb://h/adpilot%5Fshopify"), "adpilot_shopify");
});

test("an '@' in the password does not confuse the authority/path split", () => {
  // Mongo requires percent-encoding, but a lastIndexOf('@') split is what makes
  // this robust to a host list that also contains one.
  assert.equal(
    parseDbNameFromUri("mongodb+srv://user:p%40ssw%40rd@c0.abc.mongodb.net/adpilot_shopify"),
    "adpilot_shopify",
  );
});

test("returns null — never a default — when the URI names no database", () => {
  assert.equal(parseDbNameFromUri("mongodb://localhost:27017"), null);
  assert.equal(parseDbNameFromUri("mongodb://localhost:27017/"), null);
  assert.equal(parseDbNameFromUri("mongodb://localhost:27017/?retryWrites=true"), null);
  assert.equal(parseDbNameFromUri("mongodb+srv://u:p@c0.abc.mongodb.net"), null);
  assert.equal(parseDbNameFromUri("mongodb+srv://u:p@c0.abc.mongodb.net/?w=majority"), null);
  assert.equal(parseDbNameFromUri("not-a-uri"), null);
  assert.equal(parseDbNameFromUri(""), null);
  // A malformed percent-escape is refused rather than guessed at.
  assert.equal(parseDbNameFromUri("mongodb://h/%ZZ"), null);
});

// ── resolveDatabaseName — the happy path ────────────────────────────────────

test("accepts the expected database when URI and env agree", () => {
  const r = resolveDatabaseName({ uri: OK_URI, envDbName: EXPECTED_DB_NAME });
  assert.equal(r.ok, true);
  assert.equal(r.ok && r.name, EXPECTED_DB_NAME);
});

test("accepts a plain (non-srv) URI on the same cluster", () => {
  const r = resolveDatabaseName({
    uri: `mongodb://localhost:27017/${EXPECTED_DB_NAME}`,
    envDbName: EXPECTED_DB_NAME,
  });
  assert.equal(r.ok, true);
});

test("returns the name AS CONFIGURED, not the normalized form", () => {
  // Normalization exists to compare, not to rewrite what an operator sees in Atlas.
  const r = resolveDatabaseName({
    uri: "mongodb://h/adpilot_shopify",
    envDbName: "adpilot_shopify",
  });
  assert.equal(r.ok && r.name, "adpilot_shopify");
  assert.notEqual(r.ok && r.name, "adpilotshopify");
});

// ── resolveDatabaseName — every hard failure ────────────────────────────────

test("HARD FAIL: MONGO_URI missing", () => {
  for (const uri of [undefined, null, "", "   "]) {
    const r = resolveDatabaseName({ uri, envDbName: EXPECTED_DB_NAME });
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.code, "uri_missing");
  }
});

test("HARD FAIL: MONGO_DB_NAME missing", () => {
  for (const envDbName of [undefined, null, "", "   "]) {
    const r = resolveDatabaseName({ uri: OK_URI, envDbName });
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.code, "env_name_missing");
  }
});

test("HARD FAIL: URI names no database — never falls back to 'test'", () => {
  const r = resolveDatabaseName({
    uri: "mongodb+srv://u:p@c0.abc.mongodb.net/?retryWrites=true",
    envDbName: EXPECTED_DB_NAME,
  });
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.code, "uri_has_no_database");
  assert.match(r.ok === false ? r.message : "", /test/);
});

test("HARD FAIL: URI and env disagree — no precedence rule, no silent choice", () => {
  const r = resolveDatabaseName({
    uri: "mongodb://h/adpilot_shopify",
    envDbName: "something_else",
  });
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.code, "uri_env_mismatch");
  // The message must name BOTH values, or an operator cannot tell which to fix.
  assert.match(r.ok === false ? r.message : "", /adpilot_shopify/);
  assert.match(r.ok === false ? r.message : "", /something_else/);
});

test("HARD FAIL: a mismatch is refused EVEN WHEN one side is the expected name", () => {
  // The dangerous direction: a copy-pasted reference URI beside a correct
  // MONGO_DB_NAME. This must never resolve to the reference database, and must
  // never quietly resolve to the env name either.
  const r = resolveDatabaseName({
    uri: "mongodb+srv://u:p@shared-cluster.abc.mongodb.net/googleAdspilot",
    envDbName: EXPECTED_DB_NAME,
  });
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.code, "uri_env_mismatch");
});

test("HARD FAIL: a reference-project database, named on BOTH sides", () => {
  for (const name of ["adpilot", "AdPilot", "googleAdspilot", "google-ads", "google_ads"]) {
    const r = resolveDatabaseName({ uri: `mongodb://h/${name}`, envDbName: name });
    assert.equal(r.ok, false, `"${name}" must be refused`);
    assert.equal(r.ok === false && r.code, "forbidden_name");
    assert.match(r.ok === false ? r.message : "", /read-only|never be written/i);
  }
});

test("HARD FAIL: any other database, even a plausible-looking one", () => {
  for (const name of ["test", "admin", "local", "adpilot_shopify_staging", "shopify"]) {
    const r = resolveDatabaseName({ uri: `mongodb://h/${name}`, envDbName: name });
    assert.equal(r.ok, false, `"${name}" must be refused`);
    assert.equal(r.ok === false && r.code, "unexpected_name");
  }
});

test("there is no input that yields ok:true for a name other than the expected one", () => {
  // The property that actually matters, asserted directly rather than inferred
  // from the cases above.
  const candidates = [
    "adpilot", "AdPilot", "ADPILOT", "ad-pilot", "ad_pilot", "adpilot_saas", "adpilot-saas",
    "googleAdspilot", "google-ads", "google_ads", "googleads", "GoogleAds",
    "adpilot-main", "test", "admin", "local", "", "   ", "shopify", "adpilot_shopify_2",
  ];
  for (const name of candidates) {
    const r = resolveDatabaseName({ uri: `mongodb://h/${name}`, envDbName: name });
    if (r.ok) assert.fail(`"${name}" unexpectedly accepted as "${r.name}"`);
  }
  // ...and the expected one IS accepted, so the test above is not vacuous.
  const good = resolveDatabaseName({
    uri: `mongodb://h/${EXPECTED_DB_NAME}`,
    envDbName: EXPECTED_DB_NAME,
  });
  assert.equal(good.ok, true);
});

// ── assertDatabaseName / describeResolvedDatabase ───────────────────────────

test("assertDatabaseName returns the name on success and throws with a code on failure", () => {
  assert.equal(
    assertDatabaseName({ uri: OK_URI, envDbName: EXPECTED_DB_NAME }),
    EXPECTED_DB_NAME,
  );
  assert.throws(
    () => assertDatabaseName({ uri: "mongodb://h/adpilot", envDbName: "adpilot" }),
    (err: unknown) =>
      err instanceof DatabaseNameError && err.code === "forbidden_name",
  );
});

test("describeResolvedDatabase leaks nothing from the connection string", () => {
  const line = describeResolvedDatabase(EXPECTED_DB_NAME);
  assert.match(line, /adpilot_shopify/);
  for (const secret of ["mongodb", "://", "cluster0", "mongodb.net", "u:p", "password", "@"]) {
    assert.equal(line.includes(secret), false, `describe line leaked "${secret}"`);
  }
});
