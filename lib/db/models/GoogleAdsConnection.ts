import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { credentialEnvelopeSchema } from "./shared-types";
import {
  CONNECTION_STATUS_VALUES,
  MERCHANT_STATUS_VALUES,
  CONNECTION_ERROR_CODE_VALUES,
} from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// One Workspace's Google Ads connection. AT MOST ONE PER WORKSPACE.
//
// This document is the entire reason this project exists. Both reference apps
// read six `process.env.GOOGLE_ADS_*` values inside `getCustomer()` and call it
// from ~50 sites; every one of those becomes a lookup of this document by
// `workspaceId`.
//
// WHY EVERY FIELD IS HERE — each one has to justify itself, per the data-
// minimization rule that a field carrying Google-returned data must appear in
// the spec's §3.5.2 classification table with a class and a reason.
// "The API returns it" is not a reason. The DO-NOT-STORE list is at the bottom
// and is as load-bearing as the schema itself.
//
// TWO CREDENTIALS, NOT ONE. `refreshTokenEnc` carries the `adwords` scope.
// `merchantRefreshTokenEnc` carries `content`, is requested ONLY when a
// Workspace opts into Shopping/PMax, and exists as a separate token because a
// refresh token's granted scopes are FIXED AT CONSENT TIME and cannot be
// widened afterwards (decision D3, measured in
// google-adsPilot/lib/google-merchant/client.ts).
// ─────────────────────────────────────────────────────────────────────────────

const googleAdsConnectionSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  // ── tenancy ───────────────────────────────────────────────────────────────
  // FK → workspaces._id. UNIQUE: one Google connection per Workspace, enforced
  // by the database rather than by a check-then-write race in a callback.
  workspaceId: { type: String, required: true, ref: "Workspace", unique: true, index: true },

  // ── account identity (plaintext: configuration, not secrets) ─────────────
  /** The Ads account chosen after OAuth. Required on every API call. */
  customerId: { type: String, required: true },
  /** The manager account, when this customer sits under an MCC. */
  loginCustomerId: { type: String },

  // ── cached account context, so a page load costs no API call ─────────────
  /**
   * `customer.currency_code`. Operationally required: the budget and bid
   * comparisons are currency-sensitive and must not spend a GAQL call to learn
   * the unit.
   */
  currencyCode: { type: String },
  /**
   * `customer.time_zone`. REQUIRED for correct day bucketing — a Vercel
   * function runs in UTC and would shift every bucket by the account's offset.
   * Both reference projects enforce "today is resolved in the source's
   * timezone, never the server's".
   */
  timeZone: { type: String },
  /**
   * `customer.descriptive_name`. DISPLAY ONLY, and deleted on disconnect.
   * Justified because the alternative is a GAQL call on every dashboard load,
   * which the reference forbids ("a dashboard load must not throttle the
   * launch flow").
   */
  accountName: { type: String },

  // ── the adwords-scoped credential ────────────────────────────────────────
  /**
   * AES-256-GCM envelope. NEVER plaintext, NEVER serialized to a client, NEVER
   * logged, NEVER in a queue job payload. Read only by
   * lib/google-ads/credentials.ts.
   */
  refreshTokenEnc: { type: credentialEnvelopeSchema },
  /**
   * Scopes as GOOGLE ACTUALLY GRANTED them, not as we requested them. This is
   * what lets the app tell "the user never granted `content`"
   * (`not_configured` — a real finding, offer the connect step) from "the
   * Merchant API is unreachable" (`unknown` — block nothing, recommend
   * nothing). Without it those two collapse into one.
   */
  scopes: { type: [String], default: undefined },
  consentedAt: { type: Date },

  // ── the content-scoped credential, only when Shopping/PMax is wanted ─────
  /**
   * The Merchant Center account id. ITS PRESENCE IS THE SHOPPING/PMAX GATE —
   * the same thing `isMerchantIdConfigured()` models in the reference, moved
   * from an env var to a per-Workspace value.
   */
  merchantCenterId: { type: String },
  merchantRefreshTokenEnc: { type: credentialEnvelopeSchema },
  merchantScopes: { type: [String], default: undefined },
  merchantConsentedAt: { type: Date },
  /** When the Ads↔Merchant link was last confirmed. Absent means NOT SOURCED. */
  merchantLinkVerifiedAt: { type: Date },

  // ── verification and error state ─────────────────────────────────────────
  status: {
    type: String,
    enum: CONNECTION_STATUS_VALUES,
    required: true,
    default: "connected",
  },
  /** Stamped on every successful authenticated read. */
  lastVerifiedAt: { type: Date },
  /**
   * A CLASSIFIED code from a closed set — never a message, never a payload.
   * Google's own error text can echo request fields, and this project never
   * stores or logs a raw provider payload.
   */
  lastErrorCode: { type: String, enum: CONNECTION_ERROR_CODE_VALUES },
  lastErrorAt: { type: Date },

  merchantStatus: {
    type: String,
    enum: MERCHANT_STATUS_VALUES,
    required: true,
    default: "absent",
  },
  merchantLastErrorCode: { type: String, enum: CONNECTION_ERROR_CODE_VALUES },
  merchantLastErrorAt: { type: Date },

  // ── provenance ───────────────────────────────────────────────────────────
  connectedAt: { type: Date, required: true, default: Date.now },
  /** OUR User._id. Never a Google identity — see User.ts. */
  // S6: the Shopify staff `sub` who connected it, or null when the session token had none.
  connectedByUserId: { type: String, default: null },
  updatedAt: { type: Date, required: true, default: Date.now },
});

// ─────────────────────────────────────────────────────────────────────────────
// DO NOT ADD ANY OF THESE. Each is classified TRANSIENT or AVOID in the spec's
// §3.5.2 table, and each is a thing the API hands you that looks convenient:
//
//   · the accessible-customer list from the account picker  (TRANSIENT —
//     fetch live, render, discard; persisting it is a Google-data dump with no
//     product requirement)
//   · an access token of any kind                            (TRANSIENT)
//   · the Google account's email / name / sub / picture      (AVOID — D4)
//   · conversion_action rows, or their names                 (TRANSIENT — a
//     conversion action name can describe a merchant's private funnel)
//   · Merchant Center product feed offers                    (TRANSIENT — only
//     a DERIVED snapshot is stored, and on Pipeline, not here)
//   · raw API responses or a query-keyed response cache       (AVOID)
//   · a raw provider error payload                            (AVOID — store
//     `lastErrorCode` from the closed set instead)
//   · geographic_view city/region data                        (TRANSIENT)
//   · raw search terms                                        (VERIFY — item V4,
//     unresolved; see decision D8)
//
// Adding a field here means first adding it to §3.5.2 with a class and a reason.
// ─────────────────────────────────────────────────────────────────────────────

export type GoogleAdsConnectionAttrs = InferSchemaType<typeof googleAdsConnectionSchema>;

export const GoogleAdsConnection =
  (mongoose.models.GoogleAdsConnection as mongoose.Model<GoogleAdsConnectionAttrs>) ||
  mongoose.model<GoogleAdsConnectionAttrs>(
    "GoogleAdsConnection",
    googleAdsConnectionSchema,
    "google_ads_connections",
  );
