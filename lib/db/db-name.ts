// ─────────────────────────────────────────────────────────────────────────────
// THE DATABASE-NAME GUARD.
//
// Ported from ../adpilot-saas/lib/db/db-name.ts (S11). This project sits beside
// ../adpilot-saas, a working SaaS with live data in `adpilot_saas`, and the older
// reference projects behind it (`adpilot`, `google-adsPilot`). Sharing a MongoDB
// cluster with them is acceptable; sharing a DATABASE is not. This module is
// the single place that decides whether a resolved database name is one this
// project is allowed to touch, and it is called before `connectMongo()` returns
// and at the top of every script under `scripts/`.
//
// PURE: no I/O, no clock, no DB, no mongoose import. That is what makes it
// exhaustively testable, and a guard that cannot be tested is not a guard.
//
// EVERY FAILURE IS HARD. There is no "warn and continue" path, and no
// precedence rule between MONGO_URI and MONGO_DB_NAME — silently preferring one
// over the other is precisely how a write lands in the wrong database. A
// mismatch means somebody's intent is unclear, and the only safe response to
// unclear intent about which database to write to is to stop.
// ─────────────────────────────────────────────────────────────────────────────

/** The one database name this project may use. */
export const EXPECTED_DB_NAME = "adpilot_shopify";

/**
 * Names belonging to the reference projects, or close enough that a typo would
 * reach one. Compared AFTER normalization, so `AdPilot`, `adpilot-saas`,
 * `google_ads` and `googleAdsPilot` are all refused by these entries.
 * `adpilotsaas` is the SaaS this app was converted from (S11).
 */
export const FORBIDDEN_DB_NAMES: readonly string[] = [
  "adpilotsaas",
  "adpilot",
  "googleadspilot",
  "googleads",
  "adpilotmain",
];

export type DbNameFailureCode =
  | "uri_missing"
  | "uri_unparseable"
  | "uri_has_no_database"
  | "env_name_missing"
  | "uri_env_mismatch"
  | "forbidden_name"
  | "unexpected_name";

export type DbNameResolution =
  | { ok: true; name: string }
  | { ok: false; code: DbNameFailureCode; message: string };

/**
 * Lowercase and strip separators, so a denylist entry cannot be evaded by
 * changing `-` to `_` or by capitalising. `google-ads`, `google_ads`,
 * `Google Ads` and `googleAds` all normalize to `googleads`.
 *
 * Deliberately NOT a slug function: it removes separators rather than
 * canonicalising them to one, because the question here is "is this the same
 * name wearing a different coat", not "what is this name's URL form".
 */
export function normalizeDbName(name: string): string {
  return name.toLowerCase().replace(/[\s_\-.]/g, "");
}

/** Is this name one of the reference projects' (or a variant of one)? */
export function isForbiddenDbName(name: string): boolean {
  return FORBIDDEN_DB_NAMES.includes(normalizeDbName(name));
}

/**
 * The database component of a MongoDB connection string, or null when the URI
 * does not name one.
 *
 * `null` is a REFUSAL SIGNAL, not a default. A URI with no database is the
 * single most dangerous input this module sees: the driver would fall back to
 * `test` (or to whatever `dbName` a later option happened to set), and a write
 * would succeed somewhere nobody chose. Callers must treat null as fatal.
 *
 * Parsing is done by hand rather than with `new URL()` because `mongodb+srv://`
 * is not a scheme WHATWG-URL parses usefully, and because a Mongo connection
 * string may carry several comma-separated hosts. The MongoDB connection-string
 * spec requires username and password to be percent-encoded, so an unencoded
 * `/` cannot legitimately appear in the userinfo — which is what makes
 * "first slash after the authority" a correct rule rather than a guess.
 */
export function parseDbNameFromUri(uri: string): string | null {
  const schemeEnd = uri.indexOf("://");
  if (schemeEnd === -1) return null;

  const afterScheme = uri.slice(schemeEnd + 3);

  // Strip userinfo if present, so an '@' in a host list cannot confuse the
  // authority/path split below.
  const atIndex = afterScheme.lastIndexOf("@");
  const authorityAndPath = atIndex === -1 ? afterScheme : afterScheme.slice(atIndex + 1);

  const slashIndex = authorityAndPath.indexOf("/");
  if (slashIndex === -1) return null; // mongodb://host  — no database

  const afterSlash = authorityAndPath.slice(slashIndex + 1);

  // Options are not part of the database name.
  const queryIndex = afterSlash.search(/[?]/);
  const rawDb = queryIndex === -1 ? afterSlash : afterSlash.slice(0, queryIndex);

  const trimmed = rawDb.trim();
  if (trimmed.length === 0) return null; // mongodb://host/  or  mongodb://host/?opts

  try {
    const decoded = decodeURIComponent(trimmed);
    return decoded.trim().length === 0 ? null : decoded.trim();
  } catch {
    // A malformed percent-escape. Refuse rather than guess at the intent.
    return null;
  }
}

/**
 * The whole guard. Returns the name to connect with, or an explained refusal.
 *
 * Both inputs are required and both must agree. The redundancy is the point:
 * `MONGO_DB_NAME` is a human statement of intent that a copy-pasted
 * `MONGO_URI` cannot silently override.
 */
export function resolveDatabaseName(input: {
  uri: string | undefined | null;
  envDbName: string | undefined | null;
}): DbNameResolution {
  const uri = input.uri?.trim();
  const envName = input.envDbName?.trim();

  if (!uri) {
    return {
      ok: false,
      code: "uri_missing",
      message: "MONGO_URI is not set. Refusing to connect to any database.",
    };
  }

  if (uri.indexOf("://") === -1) {
    return {
      ok: false,
      code: "uri_unparseable",
      message: "MONGO_URI is not a connection string (no scheme). Refusing to connect.",
    };
  }

  if (!envName) {
    return {
      ok: false,
      code: "env_name_missing",
      message:
        `MONGO_DB_NAME is not set. It must be set to "${EXPECTED_DB_NAME}" and must ` +
        "agree with the database named in MONGO_URI. Refusing to connect.",
    };
  }

  const uriName = parseDbNameFromUri(uri);

  if (uriName === null) {
    return {
      ok: false,
      code: "uri_has_no_database",
      message:
        "MONGO_URI does not name a database (expected mongodb://host/<database> or " +
        `mongodb+srv://host/<database>). Refusing to fall back to "test" or to the ` +
        `driver default — set the database explicitly to "${EXPECTED_DB_NAME}".`,
    };
  }

  if (normalizeDbName(uriName) !== normalizeDbName(envName)) {
    return {
      ok: false,
      code: "uri_env_mismatch",
      message:
        `MONGO_URI names database "${uriName}" but MONGO_DB_NAME is "${envName}". ` +
        "These must agree. Refusing to choose one over the other — fix the " +
        "configuration so the intended database is unambiguous.",
    };
  }

  // The denylist is checked before the expected-name check so a reference
  // project's own database produces the specific, alarming message rather than
  // the generic one.
  if (isForbiddenDbName(uriName)) {
    return {
      ok: false,
      code: "forbidden_name",
      message:
        `REFUSED: "${uriName}" is a reference-project database (or a variant of one). ` +
        "adpilot-saas, adpilot and google-adsPilot are strictly read-only and their databases must " +
        `never be written to, migrated, indexed, seeded or dropped. Use "${EXPECTED_DB_NAME}".`,
    };
  }

  if (normalizeDbName(uriName) !== normalizeDbName(EXPECTED_DB_NAME)) {
    return {
      ok: false,
      code: "unexpected_name",
      message:
        `REFUSED: resolved database "${uriName}" is not this project's database. ` +
        `Only "${EXPECTED_DB_NAME}" is permitted.`,
    };
  }

  // Return the name as configured rather than the normalized form: normalization
  // exists to compare, not to rewrite what someone will see in Atlas.
  return { ok: true, name: uriName };
}

/** Thrown by `assertDatabaseName`. Carries the code so callers can branch. */
export class DatabaseNameError extends Error {
  readonly code: DbNameFailureCode;
  constructor(resolution: Extract<DbNameResolution, { ok: false }>) {
    super(resolution.message);
    this.name = "DatabaseNameError";
    this.code = resolution.code;
  }
}

/**
 * The throwing form, for call sites that have nothing useful to do with a
 * refusal except stop. Returns the verified name.
 */
export function assertDatabaseName(input: {
  uri: string | undefined | null;
  envDbName: string | undefined | null;
}): string {
  const resolution = resolveDatabaseName(input);
  if (!resolution.ok) throw new DatabaseNameError(resolution);
  return resolution.name;
}

/**
 * One line, safe to print. Contains the database name and NOTHING from the
 * connection string — no host, no username, no password, no options. A guard
 * that leaked a credential into a log while proving it was safe would be a poor
 * trade.
 */
export function describeResolvedDatabase(name: string): string {
  return `[db-guard] resolved database name: "${name}" (expected "${EXPECTED_DB_NAME}") — OK`;
}
