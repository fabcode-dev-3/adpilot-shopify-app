import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { OAUTH_FLOW_VALUES } from "../../oauth/state";

// ─────────────────────────────────────────────────────────────────────────────
// One in-flight Google/Meta OAuth authorization, so the nonce can be SINGLE USE and the
// PKCE verifier never leaves the server.
//
// Ported from ../adpilot-saas/lib/db/models/OAuthFlowState.ts (Phase 6) and REWRITTEN
// FOR S7 (lib/oauth/launch.ts):
//   · `shopDomain` is REQUIRED: the flow is bound to the verified shop it was started
//     from, cross-checked at the callback against the signed state;
//   · `userId` is the Shopify staff `sub` and may be null (S6);
//   · the LAUNCH TICKET: `launchTicketHash` (SHA-256 of the ticket — the ticket itself
//     is never stored), its 60-second expiry, and `launchedAt`, set by the one atomic
//     claim in /oauth/launch. A flow that was never launched cannot be completed;
//   · `authUrl` is the provider URL the launch page redirects to. It carries the
//     signed state, so it is treated like the state: never logged, never returned by an
//     API (only the launch page reads it, to redirect), and gone with the row.
//
// THE PKCE VERIFIER IS STORED IN PLAINTEXT, as in the SaaS: a one-time value with a
// 10-minute life, bound to a signed state and a single-use nonce. `codeVerifier` matches
// the `serializeDoc` deny-list and the row is deleted on use and by TTL.
//
// Workspace-owned for the cascade (shop/redact removes a shop's in-flight flows), and
// otherwise ephemeral: removed by the TTL index and on claim.
// ─────────────────────────────────────────────────────────────────────────────

const oauthFlowStateSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  /** The single-use value from the signed state. UNIQUE: two callbacks cannot both claim it. */
  nonce: { type: String, required: true, unique: true, index: true },

  /** The Workspace this flow is for. Re-checked at claim time. */
  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  /** The verified shop the flow was started from. Re-checked at claim time. */
  shopDomain: { type: String, required: true },
  /** The Shopify staff `sub` who started it (S6). Provenance only. */
  userId: { type: String, default: null },
  flow: { type: String, enum: OAUTH_FLOW_VALUES, required: true },

  /** Never leaves the server. Meta has no PKCE: a random unused value is stored. */
  codeVerifier: { type: String, required: true },

  /** The exact redirect URI sent in the authorization request, sent back identically. */
  redirectUri: { type: String, required: true },

  /** What was asked for, so the callback can compare it against what was granted. */
  requestedScopes: { type: [String], required: true },

  /** The provider consent URL. Read only by /oauth/launch. See the header. */
  authUrl: { type: String, required: true },

  /** SHA-256 (base64url) of the single-use launch ticket. UNIQUE. */
  launchTicketHash: { type: String, required: true, unique: true },
  launchTicketExpiresAt: { type: Date, required: true },
  /** Set by the one atomic launch claim. Null = never launched. */
  launchedAt: { type: Date, default: null },

  /** Set when the nonce is claimed. Normally the row is DELETED on claim instead. */
  usedAt: { type: Date, default: null },

  createdAt: { type: Date, required: true, default: Date.now },
  /** TTL anchor. Mongo removes the row shortly after the state itself expires. */
  expiresAt: { type: Date, required: true },
});

// TTL index: an abandoned flow cannot accumulate and an expired nonce cannot be claimed
// even if the application layer were bypassed. Built by `npm run db:sync-indexes`.
oauthFlowStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type OAuthFlowStateAttrs = InferSchemaType<typeof oauthFlowStateSchema>;

export const OAuthFlowState =
  (mongoose.models.OAuthFlowState as mongoose.Model<OAuthFlowStateAttrs>) ||
  mongoose.model<OAuthFlowStateAttrs>("OAuthFlowState", oauthFlowStateSchema, "oauth_flow_states");
