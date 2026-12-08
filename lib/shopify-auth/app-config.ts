// The app's own Shopify configuration. Read on every call, never at module scope (a
// module-scope env read throws at import time in routes that never need it — SaaS note).

/** Latest stable Admin API on 2026-12-04 (PHASE0_REPORT F4). Review quarterly. */
export const DEFAULT_SHOPIFY_API_VERSION = "2026-10";

export interface ShopifyAppConfig {
  apiKey: string;
  apiSecret: string;
  apiVersion: string;
}

export class ShopifyAppNotConfiguredError extends Error {
  constructor(missing: string) {
    super(`Shopify app is not configured: ${missing} is not set.`);
    this.name = "ShopifyAppNotConfiguredError";
  }
}

export function loadShopifyAppConfig(env: NodeJS.ProcessEnv = process.env): ShopifyAppConfig {
  const apiKey = (env.SHOPIFY_API_KEY ?? "").trim();
  const apiSecret = (env.SHOPIFY_API_SECRET ?? "").trim();
  if (!apiKey) throw new ShopifyAppNotConfiguredError("SHOPIFY_API_KEY");
  if (!apiSecret) throw new ShopifyAppNotConfiguredError("SHOPIFY_API_SECRET");
  const apiVersion = (env.SHOPIFY_API_VERSION ?? "").trim() || DEFAULT_SHOPIFY_API_VERSION;
  return { apiKey, apiSecret, apiVersion };
}
