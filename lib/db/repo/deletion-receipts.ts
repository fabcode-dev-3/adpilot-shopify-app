import { createHmac } from "node:crypto";
import { connectMongo } from "../mongo";
import { DeletionReceipt } from "../models";

/**
 * HMAC of the shop domain with OAUTH_STATE_SECRET: lets an operator check "was shop X
 * erased?" without the receipt naming any shop (S5). Throws if the secret is missing,
 * because an unkeyed hash of a public domain would be identifying.
 */
export function shopReceiptHash(shopDomain: string, secret = process.env.OAUTH_STATE_SECRET ?? ""): string {
  if (secret.trim().length < 16) {
    throw new Error("OAUTH_STATE_SECRET (16+ chars) is required to write a deletion receipt.");
  }
  return createHmac("sha256", secret).update(shopDomain.toLowerCase(), "utf8").digest("hex");
}

export async function writeDeletionReceipt(input: {
  shopDomain: string;
  trigger: "shop_redact" | "backstop";
  counts: Record<string, number>;
  pendingSteps: readonly string[];
  now: Date;
}): Promise<void> {
  await connectMongo();
  await DeletionReceipt.create({
    shopHash: shopReceiptHash(input.shopDomain),
    trigger: input.trigger,
    counts: input.counts,
    pendingSteps: [...input.pendingSteps],
    completedAt: input.now,
  });
}

export async function findDeletionReceipts(shopDomain: string) {
  await connectMongo();
  return DeletionReceipt.find({ shopHash: shopReceiptHash(shopDomain) }).sort({ completedAt: -1 }).lean();
}
