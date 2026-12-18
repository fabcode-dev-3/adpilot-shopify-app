import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { credentialEnvelopeSchema } from "./shared-types";
import { CONNECTION_STATUS_VALUES, CONNECTION_ERROR_CODE_VALUES } from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// One installation's Shopify credential. AT MOST ONE PER WORKSPACE.
//
// Changed from ../adpilot-saas (S4, Phase 0 F1, verified live in Phase 0b):
//
//   · The credential comes from TOKEN EXCHANGE with `expiring=1`, not an OAuth code grant.
//     It is an EXPIRING offline token: the access token lives ~1 hour, the refresh token
//     ~90 days. So there are TWO envelopes and TWO expiries. The SaaS model's note "the
//     token does not expire" is no longer true and was removed.
//   · Every refresh returns a NEW refresh token, which must replace the stored one.
//     Refreshes for one shop are serialised by the lock fields below (`refreshLock*`),
//     an atomic claim in MongoDB, so the web app and the worker cannot race.
//   · `needsReauthAt` marks a terminal refresh failure (the refresh token is expired or
//     revoked). The next time a staff member opens the app, `ensureInstalled` runs token
//     exchange again. A background job cannot fix this on its own.
//   · `connectedByUserId` is the Shopify staff user id (session `sub`, S6), optional.
//
// The SaaS sync-status fields are kept unchanged for S10 (product sync, Phase 3+).
//
// NAMING IS LOAD-BEARING: credential fields end in `Enc`, which the serializer deny-list
// matches. Never add a plaintext token field.
// ─────────────────────────────────────────────────────────────────────────────

const shopifyConnectionSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  workspaceId: { type: String, required: true, ref: "Workspace", unique: true },
  /** Same value as Workspace.shopDomain. Unique: one shop, one installation. */
  shopDomain: { type: String, required: true, unique: true },

  /** Offline access token (AES-256-GCM envelope, AAD-bound to this workspace + field). */
  accessTokenEnc: { type: credentialEnvelopeSchema },
  /** From `expires_in` in the token response. Never hard-coded. */
  accessTokenExpiresAt: { type: Date, default: undefined },
  /** Refresh token envelope. Replaced on EVERY refresh. */
  refreshTokenEnc: { type: credentialEnvelopeSchema },
  /** From `refresh_token_expires_in`. */
  refreshTokenExpiresAt: { type: Date, default: undefined },
  /** Last successful refresh (not audited per D30; recorded here for diagnosis). */
  lastRefreshedAt: { type: Date, default: undefined },

  /** Set on a terminal refresh failure; cleared by the next token exchange. */
  needsReauthAt: { type: Date, default: undefined },

  /** Per-shop refresh lock (atomic claim). Absent or in the past means free. */
  refreshLockUntil: { type: Date, default: undefined },
  refreshLockId: { type: String, default: undefined },
  /**
   * PHASE 5: one full product sync at a time per shop. Two concurrent walks under
   * different batch ids each delete the other's rows at their end-of-run cleanup (found
   * live: an install-time import and a manual Sync claimed in the same millisecond and
   * left 72 of ~300+ products). Held by the run's `syncBatchId`; a lock past its time
   * is free again, so a crashed worker cannot block syncs forever.
   */
  productSyncLockUntil: { type: Date, default: undefined },
  productSyncLockId: { type: String, default: undefined },

  /** As granted (from the token response / app/scopes_update), not as requested. */
  scopes: { type: [String], default: undefined },
  consentedAt: { type: Date },

  status: {
    type: String,
    enum: CONNECTION_STATUS_VALUES,
    required: true,
    default: "connected",
  },
  lastVerifiedAt: { type: Date },
  lastErrorCode: { type: String, enum: CONNECTION_ERROR_CODE_VALUES },
  lastErrorAt: { type: Date },

  // ── product sync status (S10; written from Phase 3 on) — unchanged from the SaaS ──
  lastProductSyncAt: { type: Date, default: undefined },
  lastSyncStatus: {
    type: String,
    enum: ["idle", "success", "partial", "failed"],
    required: true,
    default: "idle",
  },
  lastSyncErrorCode: { type: String, enum: CONNECTION_ERROR_CODE_VALUES, default: undefined },
  lastSyncErrorMessage: { type: String, default: undefined },
  // ── the last single-product refresh (products/* webhook) that could NOT be applied.
  // OUR sentence only (classifyShopifyError), cleared by the next refresh or sync that works.
  lastRefreshErrorCode: { type: String, enum: CONNECTION_ERROR_CODE_VALUES, default: undefined },
  lastRefreshErrorMessage: { type: String, default: undefined },
  lastRefreshErrorAt: { type: Date, default: undefined },
  lastSyncProductCount: { type: Number, default: undefined },
  lastSyncPageCount: { type: Number, default: undefined },

  installedAt: { type: Date, required: true, default: Date.now },
  /** Shopify staff user id (session `sub`) whose app open created the credential. */
  connectedByUserId: { type: String, default: undefined },
  updatedAt: { type: Date, required: true, default: Date.now },
});

// The refresh-keeper cron (Phase 4): "refresh tokens expiring before X".
shopifyConnectionSchema.index({ refreshTokenExpiresAt: 1 }, { sparse: true });

// DO NOT ADD: order or customer data of any kind, the shop owner's name or email, a raw
// Admin API response, or a raw provider error payload (use `lastErrorCode`).

export type ShopifyConnectionAttrs = InferSchemaType<typeof shopifyConnectionSchema>;

export const ShopifyConnection =
  (mongoose.models.ShopifyConnection as mongoose.Model<ShopifyConnectionAttrs>) ||
  mongoose.model<ShopifyConnectionAttrs>(
    "ShopifyConnection",
    shopifyConnectionSchema,
    "shopify_connections",
  );
