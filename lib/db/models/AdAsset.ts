import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { AD_ASSET_KIND_VALUES } from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// Ad extensions — sitelinks, callouts and structured snippets.
//
// Google calls all three "assets" and attaches them with a `campaignAsset` and a
// `fieldType`, so they share a transport. They do NOT share a shape, and this
// model keeps the shapes apart rather than storing three different things in one
// free-text column:
//
//   sitelink            linkText (25) + up to two descriptions (35 each) + a URL
//   callout             one string (25)
//   structured_snippet  a header from Google's closed list + 3–10 values (25 each)
//
// A single `text` field for all three is how an invalid asset reaches a mutate:
// there is nothing to validate against, so the first thing that notices is
// Google, and it notices by rejecting the whole batch.
//
// ── WHY SITELINK URLS ARE VALIDATED TWICE ──
//
// `finalUrl` here is user-supplied and is sent to Google as a real destination,
// so it passes `assertPublicHttpUrl` before it is persisted and again before the
// mutate. It is also, unlike the campaign's own landing page, frequently a URL
// nobody typed — the sitelink candidate generator proposes them from the crawl —
// so "we discovered it on their site" is not on its own a reason to trust it.
//
// ── APPROVAL IS EXPLICIT ──
//
// A generated asset is `approved: false` until a human says otherwise, and only
// approved assets are sent. The reference generates and attaches in one step,
// which is how a sitelink pointing at a 404 discovered during a crawl reached a
// live campaign. Nothing here is attached because it exists.
// ─────────────────────────────────────────────────────────────────────────────

const adAssetSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  pipelineId: { type: String, required: true, ref: "Pipeline", index: true },

  kind: { type: String, enum: AD_ASSET_KIND_VALUES, required: true },

  /** Display order within its kind. Google shows sitelinks in the order given. */
  position: { type: Number, required: true, default: 0 },

  /** Whether a human has approved sending this. Generated assets start false. */
  approved: { type: Boolean, required: true, default: false },

  /** True when a human edited the text, so regeneration never overwrites it. */
  edited: { type: Boolean, required: true, default: false },

  // ── sitelink ──────────────────────────────────────────────────────────────
  linkText: { type: String, default: undefined },
  description1: { type: String, default: undefined },
  description2: { type: String, default: undefined },
  /** Validated by `assertPublicHttpUrl` before persist and before the mutate. */
  finalUrl: { type: String, default: undefined },

  // ── callout ───────────────────────────────────────────────────────────────
  calloutText: { type: String, default: undefined },

  // ── structured snippet ────────────────────────────────────────────────────
  /** One of Google's own headers. Validated against the closed list in code. */
  snippetHeader: { type: String, default: undefined },
  snippetValues: { type: [String], default: undefined },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

adAssetSchema.index({ workspaceId: 1, pipelineId: 1, kind: 1, position: 1 });

export type AdAssetAttrs = InferSchemaType<typeof adAssetSchema>;

export const AdAsset =
  (mongoose.models.AdAsset as mongoose.Model<AdAssetAttrs>) ||
  mongoose.model<AdAssetAttrs>("AdAsset", adAssetSchema, "ad_assets");
