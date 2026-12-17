import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// ─────────────────────────────────────────────────────────────────────────────
// THE WORKSPACE-BOUND OAUTH STATE.
//
// Ported from ../adpilot-saas/lib/oauth/state.ts (Phase 6). The signing, the
// verification order and the failure codes are unchanged. CHANGED FOR S7 / S6:
//
//   · the payload also carries the verified `shop` the flow was started for, so the
//     top-level callback (which has no Shopify session token) knows which admin to
//     return the merchant to, and the stored flow row is cross-checked against it;
//   · `userId` is the Shopify staff `sub`, which can be null (S6);
//   · the `shopify` flow is gone (installation IS the Shopify connection, S4).
//
// `state` is not a random string looked up later — it is a SIGNED payload that
// carries who started the flow, which Workspace it is for, which flow it is, and
// when it was issued. The callback re-verifies all of it.
//
// WHY THE BINDING MATTERS: without it, the callback has only a code and whatever the
// querystring claims. An attacker who can get a victim to load a crafted callback URL
// could attach THEIR ad account to the victim's Workspace, or the reverse. Both end with
// one party's ad spend under another party's control. The SaaS closed the "victim
// completes the attacker's flow" hole with its session cookie; here the first-party
// nonce cookie set by `/oauth/launch` does it (lib/oauth/launch.ts).
//
// PURE: no I/O, no DB, no clock of its own (`now` is injected).
//
// THE NONCE IS NOT CHECKED HERE. Single use requires shared storage, enforced by an
// atomic claim in lib/db/repo/oauth-flows.ts. The callback does both.
// ─────────────────────────────────────────────────────────────────────────────

/** Which consent this state belongs to. A state for one flow is invalid for another. */
export const OAUTH_FLOW_VALUES = ["google_ads", "google_merchant", "meta"] as const;
export type OAuthFlow = (typeof OAUTH_FLOW_VALUES)[number];

/** 10 minutes. Long enough to read a consent screen, short enough to be useless later. */
export const OAUTH_STATE_TTL_SECONDS = 600;

/** Tolerance for a clock difference, applied to `iat` only. */
export const OAUTH_CLOCK_SKEW_SECONDS = 30;

const SHOP_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*\.myshopify\.com$/;

export interface OAuthStatePayload {
  workspaceId: string;
  /** The verified `*.myshopify.com` shop the flow was started from. */
  shop: string;
  /** The Shopify staff `sub` who started it (S6), or null when the token had none. */
  userId: string | null;
  /** Single-use, claimed separately. See the header. */
  nonce: string;
  flow: OAuthFlow;
  /** Issued at, epoch seconds. */
  iat: number;
  /** Expires at, epoch seconds. */
  exp: number;
}

export type OAuthStateFailureCode =
  | "malformed"
  | "bad_signature"
  | "expired"
  | "not_yet_valid"
  | "flow_mismatch"
  | "workspace_mismatch"
  | "shop_mismatch";

export type OAuthStateVerification =
  | { ok: true; payload: OAuthStatePayload }
  | { ok: false; code: OAuthStateFailureCode };

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function hmac(secret: string, body: string): Buffer {
  return createHmac("sha256", secret).update(body).digest();
}

export function generateNonce(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Build the state token: `base64url(json).base64url(hmac)`. Signed, not encrypted —
 * it holds no secret. What matters is that it cannot be FORGED or ALTERED.
 */
export function signOAuthState(payload: OAuthStatePayload, secret: string): string {
  if (!secret || secret.length < 16) {
    throw new Error("OAuth state signing secret is missing or too short.");
  }
  const body = b64url(JSON.stringify(payload));
  return `${body}.${b64url(hmac(secret, body))}`;
}

export interface IssueStateInput {
  workspaceId: string;
  shop: string;
  userId: string | null;
  flow: OAuthFlow;
  secret: string;
  /** Epoch MILLISECONDS. Injected so tests need no clock. */
  now: number;
  nonce?: string;
}

export function issueOAuthState(input: IssueStateInput): {
  state: string;
  payload: OAuthStatePayload;
} {
  if (!SHOP_PATTERN.test(input.shop)) {
    throw new Error("An OAuth state must be bound to a verified *.myshopify.com shop.");
  }
  const iat = Math.floor(input.now / 1000);
  const payload: OAuthStatePayload = {
    workspaceId: input.workspaceId,
    shop: input.shop,
    userId: input.userId,
    nonce: input.nonce ?? generateNonce(),
    flow: input.flow,
    iat,
    exp: iat + OAUTH_STATE_TTL_SECONDS,
  };
  return { state: signOAuthState(payload, input.secret), payload };
}

export interface VerifyStateInput {
  secret: string;
  /** Epoch MILLISECONDS. */
  now: number;
  /** The flow(s) the callback completes. A state for another flow is refused. */
  expectFlow?: OAuthFlow | readonly OAuthFlow[];
  /** The Workspace the request is acting on, when the caller knows it. */
  expectWorkspaceId?: string;
  /** The shop, when the caller knows it from a verified source. */
  expectShop?: string;
}

/** Signature check only. Returns the parsed payload of a token WE signed, or null. */
function readSigned(token: string, secret: string): { ok: true; payload: OAuthStatePayload } | { ok: false; code: "malformed" | "bad_signature" } {
  if (typeof token !== "string" || token.length === 0) return { ok: false, code: "malformed" };
  const parts = token.split(".");
  if (parts.length !== 2 || parts[0].length === 0 || parts[1].length === 0) {
    return { ok: false, code: "malformed" };
  }
  const [body, signature] = parts;

  // SIGNATURE FIRST. Timing-safe, and length-checked before the compare because
  // timingSafeEqual throws on a length mismatch.
  const expected = hmac(secret, body);
  const provided = Buffer.from(signature, "base64url");
  if (provided.byteLength !== expected.byteLength) return { ok: false, code: "bad_signature" };
  if (!timingSafeEqual(provided, expected)) return { ok: false, code: "bad_signature" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return { ok: false, code: "malformed" };
  }
  if (!isStatePayload(parsed)) return { ok: false, code: "malformed" };
  return { ok: true, payload: parsed };
}

/**
 * Verify a state token. Order is deliberate: signature before anything read from the
 * payload, because an unsigned payload's fields are attacker-chosen.
 */
export function verifyOAuthState(token: string, input: VerifyStateInput): OAuthStateVerification {
  const signed = readSigned(token, input.secret);
  if (!signed.ok) return signed;
  const payload = signed.payload;

  const nowSeconds = Math.floor(input.now / 1000);
  if (payload.exp <= nowSeconds) return { ok: false, code: "expired" };
  if (payload.iat > nowSeconds + OAUTH_CLOCK_SKEW_SECONDS) return { ok: false, code: "not_yet_valid" };

  if (input.expectFlow !== undefined) {
    const allowed: readonly OAuthFlow[] = typeof input.expectFlow === "string" ? [input.expectFlow] : input.expectFlow;
    if (!allowed.includes(payload.flow)) return { ok: false, code: "flow_mismatch" };
  }
  if (input.expectWorkspaceId !== undefined && payload.workspaceId !== input.expectWorkspaceId) {
    return { ok: false, code: "workspace_mismatch" };
  }
  if (input.expectShop !== undefined && payload.shop !== input.expectShop) {
    return { ok: false, code: "shop_mismatch" };
  }
  return { ok: true, payload };
}

/**
 * THE SHOP TO SEND A MERCHANT BACK TO when the flow itself is refused (expired, used,
 * cancelled at the consent screen). Only from a state whose SIGNATURE verifies — so the
 * destination is a shop we issued this flow for, never one an attacker typed — and
 * whatever its age or flow. Null for anything else: the callback then answers with a
 * plain "start again from your Shopify admin" instead of redirecting anywhere.
 */
export function signedStateFields(
  token: string | null,
  secret: string,
): Pick<OAuthStatePayload, "shop" | "workspaceId" | "userId"> | null {
  if (!token) return null;
  const signed = readSigned(token, secret);
  if (!signed.ok) return null;
  const { shop, workspaceId, userId } = signed.payload;
  return { shop, workspaceId, userId };
}

function isStatePayload(value: unknown): value is OAuthStatePayload {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.workspaceId === "string" &&
    v.workspaceId.length > 0 &&
    typeof v.shop === "string" &&
    SHOP_PATTERN.test(v.shop) &&
    (v.userId === null || (typeof v.userId === "string" && v.userId.length > 0)) &&
    typeof v.nonce === "string" &&
    v.nonce.length > 0 &&
    typeof v.flow === "string" &&
    (OAUTH_FLOW_VALUES as readonly string[]).includes(v.flow) &&
    typeof v.iat === "number" &&
    Number.isFinite(v.iat) &&
    typeof v.exp === "number" &&
    Number.isFinite(v.exp)
  );
}

/**
 * A message safe to show a merchant. Every failure resolves to "start again", because
 * that is the only action, and a precise reason would help someone iterate on a forgery.
 */
export function describeStateFailure(code: OAuthStateFailureCode): string {
  switch (code) {
    case "expired":
      return "That connection attempt took too long. Start again.";
    case "malformed":
    case "bad_signature":
    case "not_yet_valid":
    case "flow_mismatch":
    case "workspace_mismatch":
    case "shop_mismatch":
      return "That connection link is not valid. Start again from AutoAds AI's Settings.";
  }
}
