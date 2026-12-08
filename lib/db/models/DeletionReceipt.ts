import mongoose, { Schema, type InferSchemaType } from "mongoose";

// ─────────────────────────────────────────────────────────────────────────────
// What remains after a shop's data is erased (S5). NEW in the Shopify app.
//
// NON-IDENTIFYING BY CONSTRUCTION: no shop domain, no workspace id, no name. `shopHash` is
// an HMAC-SHA256 of the shop domain keyed with the app's OAUTH_STATE_SECRET, so the
// operator can answer "was shop X erased, and when?" by recomputing the HMAC for X, but
// the receipt alone reveals nothing about which shop it was.
//
// `counts` records how many documents each collection lost, as plain numbers.
// Not workspace-owned (it has no workspaceId), so the cascade never deletes it.
// ─────────────────────────────────────────────────────────────────────────────

const deletionReceiptSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  shopHash: { type: String, required: true, index: true },
  /** `shop_redact` (Shopify's webhook) or `backstop` (our 25-day sweep). */
  trigger: { type: String, enum: ["shop_redact", "backstop"], required: true },
  counts: { type: Schema.Types.Mixed, required: true },
  /** Steps that could not run yet (e.g. a store not yet ported). Empty means complete. */
  pendingSteps: { type: [String], default: [] },
  completedAt: { type: Date, required: true, default: Date.now },
});

export type DeletionReceiptAttrs = InferSchemaType<typeof deletionReceiptSchema>;

export const DeletionReceipt =
  (mongoose.models.DeletionReceipt as mongoose.Model<DeletionReceiptAttrs>) ||
  mongoose.model<DeletionReceiptAttrs>("DeletionReceipt", deletionReceiptSchema, "deletion_receipts");
