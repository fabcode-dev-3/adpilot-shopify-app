import { connectMongo } from "../mongo";
import { OAuthFlowState, type OAuthFlowStateAttrs } from "../models";
import type { OAuthFlow } from "../../oauth/state";

// ─────────────────────────────────────────────────────────────────────────────
// The launch-ticket claim and the single-use nonce claim (S7).
//
// Ported from ../adpilot-saas/lib/db/repo/oauth-flows.ts (Phase 6). The nonce claim is
// unchanged apart from the bindings it re-checks (shop instead of the SaaS user, whose
// session does not exist at a top-level callback here). NEW: the launch-ticket claim
// used by /oauth/launch (see lib/oauth/launch.ts for the whole flow).
// ─────────────────────────────────────────────────────────────────────────────

export interface RecordFlowInput {
  nonce: string;
  workspaceId: string;
  shopDomain: string;
  userId: string | null;
  flow: OAuthFlow;
  codeVerifier: string;
  redirectUri: string;
  requestedScopes: readonly string[];
  authUrl: string;
  launchTicketHash: string;
  launchTicketExpiresAt: Date;
  expiresAt: Date;
}

export async function recordOAuthFlow(input: RecordFlowInput): Promise<void> {
  await connectMongo();
  await OAuthFlowState.create({
    nonce: input.nonce,
    workspaceId: input.workspaceId,
    shopDomain: input.shopDomain,
    userId: input.userId,
    flow: input.flow,
    codeVerifier: input.codeVerifier,
    redirectUri: input.redirectUri,
    requestedScopes: [...input.requestedScopes],
    authUrl: input.authUrl,
    launchTicketHash: input.launchTicketHash,
    launchTicketExpiresAt: input.launchTicketExpiresAt,
    launchedAt: null,
    usedAt: null,
    createdAt: new Date(),
    expiresAt: input.expiresAt,
  });
}

export type LaunchClaim =
  | { ok: true; flow: OAuthFlow; nonce: string; authUrl: string }
  | { ok: false };

/**
 * Claim a launch ticket, EXACTLY ONCE, within its 60 seconds.
 *
 * One `findOneAndUpdate` filtered on `{ hash, launchedAt: null, expiry > now }`: two
 * concurrent loads of the same launch URL race and ONE wins. "Never existed", "already
 * used" and "expired" are one answer, so a caller cannot probe which tickets existed.
 */
export async function claimLaunchTicket(launchTicketHash: string, now: Date): Promise<LaunchClaim> {
  await connectMongo();
  const claimed = await OAuthFlowState.findOneAndUpdate(
    {
      launchTicketHash,
      launchedAt: null,
      usedAt: null,
      launchTicketExpiresAt: { $gt: now },
      expiresAt: { $gt: now },
    },
    { $set: { launchedAt: now } },
    { new: true },
  ).lean<OAuthFlowStateAttrs>();
  if (!claimed) return { ok: false };
  return { ok: true, flow: claimed.flow as OAuthFlow, nonce: claimed.nonce, authUrl: claimed.authUrl };
}

export type ClaimFailureCode =
  | "not_found_or_used"
  | "not_launched"
  | "workspace_mismatch"
  | "shop_mismatch"
  | "flow_mismatch"
  | "expired";

export type ClaimResult = { ok: true; flow: OAuthFlowStateAttrs } | { ok: false; code: ClaimFailureCode };

/**
 * Claim a nonce, exactly once.
 *
 * `findOneAndDelete` filtered on `{ nonce, usedAt: null }` is the atomic operation that
 * makes this single-use (a find-then-delete would let two callbacks both pass). DELETE
 * rather than mark-used: nothing needs the row afterwards, and it removes the
 * `codeVerifier` and `authUrl` at the earliest moment.
 *
 * The binding fields are re-checked HERE as well as in the signed state: the state
 * proves what was issued, and this proves the stored flow agrees with it.
 */
export async function claimOAuthNonce(input: {
  nonce: string;
  expectWorkspaceId: string;
  expectShop: string;
  expectFlow: OAuthFlow;
  now: Date;
}): Promise<ClaimResult> {
  await connectMongo();

  const claimed = await OAuthFlowState.findOneAndDelete({
    nonce: input.nonce,
    usedAt: null,
  }).lean<OAuthFlowStateAttrs>();

  if (!claimed) return { ok: false, code: "not_found_or_used" };
  if (claimed.expiresAt.getTime() <= input.now.getTime()) return { ok: false, code: "expired" };
  if (!claimed.launchedAt) return { ok: false, code: "not_launched" };
  if (claimed.workspaceId !== input.expectWorkspaceId) return { ok: false, code: "workspace_mismatch" };
  if (claimed.shopDomain !== input.expectShop) return { ok: false, code: "shop_mismatch" };
  if (claimed.flow !== input.expectFlow) return { ok: false, code: "flow_mismatch" };

  return { ok: true, flow: claimed };
}

/** Housekeeping for environments where the TTL index has not been built yet. */
export async function purgeExpiredOAuthFlows(now: Date): Promise<number> {
  await connectMongo();
  const res = await OAuthFlowState.deleteMany({ expiresAt: { $lte: now } });
  return res.deletedCount ?? 0;
}

/** A workspace's in-flight flows: cancelled on disconnect, removed by the cascade. */
export async function deleteOAuthFlowsForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const res = await OAuthFlowState.deleteMany({ workspaceId });
  return res.deletedCount ?? 0;
}
