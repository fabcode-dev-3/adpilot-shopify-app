import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";

// ─────────────────────────────────────────────────────────────────────────────
// Credential encryption. AES-256-GCM, versioned keys, and AAD that binds a
// ciphertext to the exact document field it was written for.
//
// WHY keyVersion IS MANDATORY FROM THE FIRST WRITE: without it, rotating
// TOKEN_ENCRYPTION_KEYS later is a migration over live encrypted credentials.
// With it, rotation is a background re-wrap. There is no cheap moment to add
// this field afterwards, so it is here before the first token exists.
//
// WHY AAD: `collection:workspaceId:field` is authenticated but not encrypted,
// so a ciphertext lifted from one Workspace's document and pasted into
// another's FAILS TO DECRYPT rather than working. That turns the spec's
// "never use one Workspace's credentials for another" from a code-review item
// into a cryptographic property. It also means a token moved between FIELDS
// (say, the ads token pasted over the merchant token) is rejected.
//
// PURE apart from `crypto` and one `process.env` read in `loadKeyring()`.
// ─────────────────────────────────────────────────────────────────────────────

const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32; // AES-256
const IV_BYTES = 12; // GCM standard nonce length
const TAG_BYTES = 16;

/** What is stored in Mongo. Never a bare string. */
export interface CredentialEnvelope {
  keyVersion: number;
  iv: string; // base64
  tag: string; // base64
  ciphertext: string; // base64
}

/** Identifies the field a ciphertext belongs to. Becomes the AAD. */
export interface EnvelopeContext {
  collection: string;
  workspaceId: string;
  field: string;
}

export class CredentialCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialCryptoError";
  }
}

export function envelopeAad(ctx: EnvelopeContext): string {
  return `${ctx.collection}:${ctx.workspaceId}:${ctx.field}`;
}

/**
 * TOKEN_ENCRYPTION_KEYS is a versioned set: "2:<base64>,1:<base64>".
 * The HIGHEST version is used for new writes; older versions are retained only
 * so existing ciphertexts can be read and re-wrapped.
 *
 * Parsed on every call rather than cached at module scope: module-scope env
 * reads throw at import time in routes that never encrypt anything, which is
 * the same trap `google-adsPilot` recorded for its mail client.
 */
export function loadKeyring(raw = process.env.TOKEN_ENCRYPTION_KEYS): Map<number, Buffer> {
  if (!raw || raw.trim().length === 0) {
    throw new CredentialCryptoError(
      "TOKEN_ENCRYPTION_KEYS is not set. Refusing to read or write a credential.",
    );
  }

  const keys = new Map<number, Buffer>();

  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;

    const sep = trimmed.indexOf(":");
    if (sep === -1) {
      // Names the fix, because the two ways to get this wrong are both common:
      // omitting the version prefix, and supplying hex.
      //
      // HEX IS NOT ACCEPTED, and that is deliberate rather than strict: a
      // 64-character string is valid hex AND valid base64 (of 48 bytes), so
      // auto-detecting the encoding could decode the wrong bytes. Refusing one
      // encoding beats silently picking the wrong reading of an ambiguous string.
      //
      // The command is named rather than wrapped in a script ON PURPOSE. A
      // generator script printing a fresh key to a terminal contradicts this
      // project's own rule — a secret that reaches a terminal reaches a
      // scrollback buffer, a screen share and an AI transcript. The operator
      // runs it themselves, and nothing in this codebase ever prints key
      // material. (The credential-boundary test enforces that, and it is what
      // caught the generator script this comment replaced.)
      throw new CredentialCryptoError(
        'TOKEN_ENCRYPTION_KEYS entries must be "<version>:<base64 key>" — e.g. "1:AbCd…". ' +
          "Generate one with:  openssl rand -base64 32  and prefix it with \"1:\". " +
          "Base64, NOT hex: a 64-character hex string is also valid base64 of 48 bytes, " +
          "so the encoding cannot be guessed safely.",
      );
    }

    const versionRaw = trimmed.slice(0, sep).trim();
    const keyRaw = trimmed.slice(sep + 1).trim();

    if (!/^[0-9]+$/.test(versionRaw)) {
      throw new CredentialCryptoError(
        `TOKEN_ENCRYPTION_KEYS has a non-numeric version "${versionRaw}".`,
      );
    }
    const version = Number(versionRaw);

    const key = Buffer.from(keyRaw, "base64");
    if (key.byteLength !== KEY_BYTES) {
      // Never echo the key material, not even its prefix.
      throw new CredentialCryptoError(
        `TOKEN_ENCRYPTION_KEYS version ${version} is ${key.byteLength} bytes; ` +
          `AES-256 requires ${KEY_BYTES}.`,
      );
    }

    if (keys.has(version)) {
      throw new CredentialCryptoError(
        `TOKEN_ENCRYPTION_KEYS declares version ${version} twice.`,
      );
    }

    keys.set(version, key);
  }

  if (keys.size === 0) {
    throw new CredentialCryptoError("TOKEN_ENCRYPTION_KEYS contained no usable key.");
  }

  return keys;
}

/** The version new writes use: the highest declared. */
export function currentKeyVersion(keyring: Map<number, Buffer>): number {
  return Math.max(...keyring.keys());
}

export function encryptCredential(
  plaintext: string,
  ctx: EnvelopeContext,
  keyring = loadKeyring(),
): CredentialEnvelope {
  if (plaintext.length === 0) {
    throw new CredentialCryptoError("Refusing to encrypt an empty credential.");
  }

  const keyVersion = currentKeyVersion(keyring);
  const key = keyring.get(keyVersion);
  if (!key) throw new CredentialCryptoError(`No key for version ${keyVersion}.`);

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(Buffer.from(envelopeAad(ctx), "utf8"));

  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    keyVersion,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

export function decryptCredential(
  envelope: CredentialEnvelope,
  ctx: EnvelopeContext,
  keyring = loadKeyring(),
): string {
  const key = keyring.get(envelope.keyVersion);
  if (!key) {
    throw new CredentialCryptoError(
      `No key for version ${envelope.keyVersion}. It may have been retired before ` +
        "every ciphertext was re-wrapped — restore it to TOKEN_ENCRYPTION_KEYS and re-run rotation.",
    );
  }

  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");

  if (iv.byteLength !== IV_BYTES) {
    throw new CredentialCryptoError("Stored IV has the wrong length.");
  }
  if (tag.byteLength !== TAG_BYTES) {
    throw new CredentialCryptoError("Stored auth tag has the wrong length.");
  }

  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAAD(Buffer.from(envelopeAad(ctx), "utf8"));
  decipher.setAuthTag(tag);

  try {
    return Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    // GCM cannot tell "wrong key" from "wrong AAD" from "tampered ciphertext",
    // and the caller must not act differently on any of them anyway. One
    // message, no detail that would help an attacker distinguish the cases.
    throw new CredentialCryptoError(
      "Credential failed authenticated decryption. The key, the document it belongs " +
        "to, or the stored bytes do not match. Reconnect the account.",
    );
  }
}

/** Re-wrap an existing envelope under the current key. Used by rotation. */
export function rotateEnvelope(
  envelope: CredentialEnvelope,
  ctx: EnvelopeContext,
  keyring = loadKeyring(),
): CredentialEnvelope {
  const plaintext = decryptCredential(envelope, ctx, keyring);
  return encryptCredential(plaintext, ctx, keyring);
}

/** Does this envelope need re-wrapping? */
export function needsRotation(
  envelope: CredentialEnvelope,
  keyring = loadKeyring(),
): boolean {
  return envelope.keyVersion !== currentKeyVersion(keyring);
}

/** A structural check, for validating what came back from Mongo. */
export function isCredentialEnvelope(value: unknown): value is CredentialEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.keyVersion === "number" &&
    typeof v.iv === "string" &&
    typeof v.tag === "string" &&
    typeof v.ciphertext === "string"
  );
}

/**
 * Constant-time compare for hashed tokens (password-reset style), kept here so
 * there is one place that knows to avoid `===` on a secret comparison.
 */
export function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  if (ba.byteLength !== bb.byteLength || ba.byteLength === 0) return false;
  return timingSafeEqual(ba, bb);
}
