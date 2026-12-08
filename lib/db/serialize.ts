// ─────────────────────────────────────────────────────────────────────────────
// _id → id for JSON responses, WITH A CREDENTIAL DENY-LIST.
//
// Both reference projects spread whole `.lean()` documents into responses via
// this function. Applied to a connection document, that ships the encrypted
// refresh token, its IV and its auth tag to the browser. None of those is
// usable alone, and shipping them anyway is still indefensible.
//
// SO THERE ARE TWO LAYERS, and the order of preference matters:
//
//   1. THE PRIMARY CONTROL IS AN ALLOW-LIST, not this deny-list. Connections
//      reach a response only through `toPublicGoogleConnection()` /
//      `toPublicMetaConnection()` in lib/workspace/serialize.ts, which name
//      the permitted fields explicitly — so a field added to the schema is
//      invisible to clients until someone deliberately exposes it.
//
//   2. This deny-list is DEFENCE IN DEPTH for the case where somebody reaches
//      for `serializeDoc` on a connection anyway. It THROWS in development and
//      test so the mistake is a failing test rather than a leak, and it strips
//      in production so a mistake degrades to a missing field rather than to a
//      500 in front of a user.
//
// Pure: no I/O, no DB, no mongoose import (documents arrive as plain objects
// from `.lean()`), which is what makes it testable.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A key matching any of these must never cross the wire.
 *
 * `enc$` is why every encrypted field in this project is named with an `Enc`
 * suffix (`refreshTokenEnc`, `accessTokenEnc`, `merchantRefreshTokenEnc`) —
 * the convention is what this pattern depends on, and it is recorded in
 * lib/db/models/shared-types.ts so a future field does not break it by being
 * called `refreshToken`.
 */
const DENIED_KEY_PATTERNS: readonly RegExp[] = [
  /enc$/i,
  /ciphertext/i,
  /refreshtoken/i,
  /accesstoken/i,
  /idtoken/i,
  /clientsecret/i,
  /developertoken/i,
  /passwordhash/i,
  /tokenhash/i,
  /^password$/i,
  /^secret$/i,
  /privatekey/i,
  /codeverifier/i,
  // ── added in Step 4, when the queue made this list load-bearing twice ─────
  // `lib/queue/payload.ts` scans job payloads with THIS function rather than
  // declaring a second deny-list, because two lists drift and the weaker one
  // is the one that matters. These six patterns were added for that scan and
  // apply everywhere as a consequence, which is the intended direction: a
  // field called `credentials` has no business in a response, an audit detail
  // or a queue payload either.
  /credential/i,
  /envelope/i,
  /keyring/i,
  /apikey/i,
  /authorization/i,
  /bearer/i,
];

export class CredentialLeakError extends Error {
  readonly key: string;
  constructor(key: string) {
    super(
      `serializeDoc refused to serialize the field "${key}": it matches the credential ` +
        "deny-list. Connection documents must go through toPublicGoogleConnection() / " +
        "toPublicMetaConnection() instead of serializeDoc — see lib/workspace/serialize.ts.",
    );
    this.name = "CredentialLeakError";
    this.key = key;
  }
}

/**
 * THE KEY IS NORMALIZED BEFORE MATCHING — separators stripped — and that was a
 * REAL GAP found by a test in Step 4, not a refinement.
 *
 * The patterns were case-insensitive but not separator-insensitive, so
 * `refreshToken` was denied and `refresh_token` was NOT. That is not an edge
 * case: `refresh_token`, `access_token`, `client_secret`, `id_token` and
 * `private_key` are the exact field names Google's own OAuth token endpoint
 * returns, so a payload or a response object built by spreading a provider
 * response would have walked straight through the list that exists to catch it.
 * `api_key` and `bearer_token` are the same shape.
 *
 * `lib/db/db-name.ts` already normalizes its denylist for precisely this
 * reason, and its test asserts every entry is itself already normalized so a
 * pattern cannot be written in a form the normalizer makes unmatchable. Same
 * mechanism, applied to the second denylist in the project.
 *
 * Only `-` and `_` are stripped. NOT digits, and not anything else: Step 2's
 * changelog records the reference projects hitting a bug where a normalizer
 * stripped digits and made an entry containing one a silent no-op.
 */
function normalizeKey(key: string): string {
  return key.replace(/[-_]/g, "");
}

export function isDeniedKey(key: string): boolean {
  const normalized = normalizeKey(key);
  return DENIED_KEY_PATTERNS.some(
    (pattern) => pattern.test(key) || pattern.test(normalized),
  );
}

/** Exported for the test that asserts no pattern is unmatchable after normalizing. */
export const DENIED_KEY_PATTERN_SOURCES: readonly string[] = DENIED_KEY_PATTERNS.map(
  (pattern) => pattern.source,
);

/**
 * What to do when a denied key is met.
 *
 * `"throw"` in development and test, so the mistake is a failing test rather
 * than a leak. `"strip"` in production, so a mistake degrades to a missing
 * field rather than a 500 in front of a user.
 *
 * EXPLICIT RATHER THAN AMBIENT, and that is deliberate: the first version read
 * `process.env.NODE_ENV` inside this function, which made the only way to test
 * both branches reassigning `NODE_ENV` — a read-only property under Next's
 * types, so it did not typecheck. A parameter is both testable and clearer
 * about who decides.
 */
export type LeakPolicy = "throw" | "strip";

export function defaultLeakPolicy(): LeakPolicy {
  return process.env.NODE_ENV === "production" ? "strip" : "throw";
}

type Doc = Record<string, unknown>;

export type Serialized<T> = Omit<T, "_id" | "__v"> & { id: string };

/**
 * `_id` → `id`, drop `__v`, refuse credentials. Recurses into plain objects and
 * arrays, because a denied key nested one level down leaks exactly as well as
 * one at the top.
 *
 * Dates are left as Dates: `NextResponse.json` serializes them to ISO strings,
 * and converting them here would make the return type lie about what a caller
 * holds before the response is built.
 */
export function serializeDoc<T extends Doc>(
  doc: T,
  policy: LeakPolicy = defaultLeakPolicy(),
): Serialized<T> {
  return serializeValue(doc, policy) as Serialized<T>;
}

export function serializeDocs<T extends Doc>(
  docs: readonly T[],
  policy: LeakPolicy = defaultLeakPolicy(),
): Serialized<T>[] {
  return docs.map((doc) => serializeDoc(doc, policy));
}

function serializeValue(value: unknown, policy: LeakPolicy): unknown {
  if (Array.isArray(value)) return value.map((v) => serializeValue(v, policy));

  // Dates, Buffers and anything else non-plain pass through untouched.
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value;
  if (Buffer.isBuffer(value)) return value;

  const source = value as Doc;
  const out: Doc = {};

  for (const [key, val] of Object.entries(source)) {
    if (key === "__v") continue;

    if (isDeniedKey(key)) {
      if (policy === "throw") throw new CredentialLeakError(key);
      continue; // strip rather than 500 in front of a user
    }

    if (key === "_id") {
      out.id = typeof val === "string" ? val : String(val);
      continue;
    }

    out[key] = serializeValue(val, policy);
  }

  return out;
}
