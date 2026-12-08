import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { BUSINESS_KIND_VALUES, WORKSPACE_STATUS_VALUES } from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// THE TENANT BOUNDARY. One Workspace is one INSTALLATION of the app on one Shopify shop.
//
// Changed from ../adpilot-saas (Rule 2, S3):
//
//   · `shopDomain` is UNIQUE. The SaaS keyed a workspace on `ownerId` and allowed many per
//     owner; here the shop IS the tenant, so a second workspace for one shop is a write the
//     database refuses. It is resolved ONLY from a verified session token or an
//     HMAC-verified webhook header, never from a URL or body.
//   · There is no `ownerId`, no member list, no name a merchant types. Shopify staff
//     permissions decide who can open the app.
//   · `uninstalledAt` replaces the SaaS `deletedAt` soft delete. It is set by the
//     app/uninstalled webhook and cleared by a reinstall. shop/redact (or the 25-day
//     backstop) then removes everything (S5).
//
// Kept so ported code reads the same fields:
//
//   · `_id` is a string UUID: every ported repo function, encryption AAD, queue payload,
//     rate-limit key and Cloudinary prefix is built on it.
//   · `name` and `websiteUrl` are filled from the Admin API (`shop.name`,
//     `shop.primaryDomain.url`) at install, not typed by a merchant (S8). `websiteUrl` is
//     the store-knowledge crawl target and is not editable.
//   · `businessKind` never gates a feature; `status` is a lifecycle marker only.
// ─────────────────────────────────────────────────────────────────────────────

const workspaceSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  /** The permanent `*.myshopify.com` domain, validated by `checkShopDomain`. */
  shopDomain: { type: String, required: true, unique: true },

  /** `shop.name` from the Admin API. Absent until the first shop query succeeds. */
  name: { type: String, default: undefined },
  /** `shop.primaryDomain.url`. The crawl target (S8). Absent until fetched. */
  websiteUrl: { type: String, default: undefined },
  /** `shop.currencyCode`. Absent until fetched — never assumed. */
  currencyCode: { type: String, default: undefined },
  /** When the shop details above were last read successfully. */
  shopInfoFetchedAt: { type: Date, default: undefined },

  businessKind: {
    type: String,
    enum: BUSINESS_KIND_VALUES,
    required: true,
    default: "unknown",
  },
  status: {
    type: String,
    enum: WORKSPACE_STATUS_VALUES,
    required: true,
    default: "onboarding",
  },

  /** First install of this shop. Kept across reinstalls (until a redaction). */
  installedAt: { type: Date, required: true, default: Date.now },
  /** Last install or reinstall. */
  lastInstalledAt: { type: Date, required: true, default: Date.now },
  /** Set by app/uninstalled. Absent means installed. */
  uninstalledAt: { type: Date, default: undefined },

  /** S14: reserved for Shopify-native billing later. Unused at launch. */
  plan: { type: String, default: undefined },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

// The 25-day backstop sweep: "uninstalled before X".
workspaceSchema.index({ uninstalledAt: 1 }, { sparse: true });

export type WorkspaceAttrs = InferSchemaType<typeof workspaceSchema>;

export const Workspace =
  (mongoose.models.Workspace as mongoose.Model<WorkspaceAttrs>) ||
  mongoose.model<WorkspaceAttrs>("Workspace", workspaceSchema, "workspaces");
