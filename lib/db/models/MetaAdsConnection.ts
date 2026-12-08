import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { credentialEnvelopeSchema } from "./shared-types";
import { CONNECTION_STATUS_VALUES, CONNECTION_ERROR_CODE_VALUES } from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// One Workspace's Meta connection. AT MOST ONE PER WORKSPACE.
//
// Same shape and same rules as GoogleAdsConnection, with two differences that
// come from Meta rather than from us:
//   · there is one credential, a long-lived access token, not a refresh token;
//   · a Page is part of the connection, because a Meta ad needs one.
//
// `adpilot`'s own scope note is the checklist this document answers:
// *"no per-merchant OAuth, no `ad_accounts` table, no token encryption... if
// this ever needs to support multiple external merchants, both Meta AND Google
// Ads would need a proper per-user OAuth + encrypted credential storage layer
// built at that time."*
//
// The Meta OAuth flow itself is Step 3 and the campaign path is Step 6. This
// model exists now so the tenancy and credential rules are established in one
// pass rather than retrofitted onto a second platform later.
// ─────────────────────────────────────────────────────────────────────────────

const metaAdsConnectionSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  workspaceId: { type: String, required: true, ref: "Workspace", unique: true, index: true },

  /** The chosen ad account (Meta's `act_<id>` without the prefix). */
  /**
   * NOT REQUIRED AT CREATION, and that was a correction made in Step 6a.
   *
   * It was `required: true`, which misrepresented the lifecycle: the connect
   * callback writes the credential BEFORE either picker has run, so a freshly
   * connected Workspace legitimately has no ad account yet — that is the
   * `connected_no_account` state. Mongoose does not run required-validators on
   * an upsert, so the write succeeded anyway and the only visible effect was an
   * inferred type of `string` for a field that is genuinely absent, which then
   * propagated into `PublicMetaConnection` as a claim about a value that is not
   * there.
   *
   * `GoogleAdsConnection.customerId` has the same shape and was NOT changed
   * here — Step 5's launch path reads it as a `string` and re-typing it is a
   * Step-5 change, not a Step-6a one. Recorded in CLAUDE.md instead.
   */
  adAccountId: { type: String, default: undefined },
  /** The Page the ads run from. Meta requires one. */
  /** Set by the Page picker, after the ad account. See `adAccountId` above. */
  pageId: { type: String, default: undefined },

  // ── the Meta Pixel (dataset), ONLY for Sales ──────────────────────────────
  /**
   * The Pixel a Sales ad set optimises against (`promoted_object.pixel_id`).
   * Chosen from `act_<id>/adspixels` and VERIFIED there before it is stored.
   * PERSIST (plaintext config) — an id, like `pageId`. Optional: Traffic
   * campaigns never read it.
   */
  pixelId: { type: String, default: undefined },
  /** Display only, deleted on disconnect — same justification as `accountName`. */
  pixelName: { type: String, default: undefined },
  /**
   * The ad account `pixelId` was verified against. A Pixel counts as selected
   * ONLY while this equals `adAccountId`, so choosing a different ad account can
   * never carry a Pixel it may not be able to use into a launch.
   */
  pixelAdAccountId: { type: String, default: undefined },

  currencyCode: { type: String },
  timeZone: { type: String },
  /** Display only, deleted on disconnect — same justification as Google's. */
  accountName: { type: String },

  /**
   * The long-lived access token, AES-256-GCM envelope. Meta issues a
   * long-lived token rather than a refresh token, so this IS the durable
   * credential and is treated exactly as Google's refresh token is: never
   * plaintext, never client-side, never logged, never in a job payload.
   */
  accessTokenEnc: { type: credentialEnvelopeSchema },
  /** As granted, not as requested. */
  scopes: { type: [String], default: undefined },
  consentedAt: { type: Date },
  /**
   * Meta long-lived tokens expire. Absent means NOT RECORDED — never "does not
   * expire" — and a reader must say so rather than assume validity.
   */
  tokenExpiresAt: { type: Date },

  status: {
    type: String,
    enum: CONNECTION_STATUS_VALUES,
    required: true,
    default: "connected",
  },
  lastVerifiedAt: { type: Date },
  lastErrorCode: { type: String, enum: CONNECTION_ERROR_CODE_VALUES },
  lastErrorAt: { type: Date },

  connectedAt: { type: Date, required: true, default: Date.now },
  // S6: the Shopify staff `sub` who connected it, or null when the session token had none.
  connectedByUserId: { type: String, default: null },
  updatedAt: { type: Date, required: true, default: Date.now },
});

// DO NOT ADD: the ad-account, page or PIXEL picker lists (TRANSIENT), a Pixel's
// last_fired_time or event stats (TRANSIENT — read live), any Meta user
// profile field (AVOID), audience membership or Custom Audience contents
// (AVOID), raw Graph API responses (AVOID), a raw provider error payload
// (AVOID — use `lastErrorCode`).

export type MetaAdsConnectionAttrs = InferSchemaType<typeof metaAdsConnectionSchema>;

export const MetaAdsConnection =
  (mongoose.models.MetaAdsConnection as mongoose.Model<MetaAdsConnectionAttrs>) ||
  mongoose.model<MetaAdsConnectionAttrs>(
    "MetaAdsConnection",
    metaAdsConnectionSchema,
    "meta_ads_connections",
  );
