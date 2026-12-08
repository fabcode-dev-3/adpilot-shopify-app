import { existsSync } from "node:fs";
import { resolveDatabaseName, EXPECTED_DB_NAME } from "../lib/db/db-name";

// ─────────────────────────────────────────────────────────────────────────────
// Report whether this environment is configured, WITHOUT PRINTING A SECRET.
// Ported from ../adpilot-saas/scripts/check-env.ts and adapted to the Shopify app
// (CLAUDE.md §7).
//
// A secret that reaches a terminal reaches a scrollback buffer, a screen share and an AI
// transcript. So a secret is reported only as PRESENT / ABSENT plus its length. Only
// non-secret configuration is printed in full, and the database check prints only the
// database NAME, never the rest of MONGO_URI.
//
// Phase 1 scope. Two SaaS checks come back when their modules are ported:
//   · the TOKEN_ENCRYPTION_KEYS keyring structure (lib/crypto/envelope.ts, Phase 2);
//   · the Google redirect-URI shape (lib/oauth/redirect-uri.ts, Phase 3/6).
//
//   npm run env:check
// ─────────────────────────────────────────────────────────────────────────────

const SECRET_KEYS = [
  "SHOPIFY_API_SECRET",
  "OAUTH_STATE_SECRET",
  "TOKEN_ENCRYPTION_KEYS",
  "CRON_SECRET",
  "MONGO_URI",
  "REDIS_URL",
  "FIRECRAWL_API_KEY",
  "ANTHROPIC_API_KEY",
  "REPLICATE_API_TOKEN",
  "DATAFORSEO_PASSWORD",
  "CLOUDINARY_API_SECRET",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "GOOGLE_ADS_DEVELOPER_TOKEN",
  "META_APP_SECRET",
] as const;

const NON_SECRET_KEYS = [
  "SHOPIFY_API_KEY",
  "SHOPIFY_APP_URL",
  "SCOPES",
  "SHOPIFY_API_VERSION",
  "MONGO_DB_NAME",
  "STORAGE_PROJECT_PREFIX",
  "ASSISTANT_USE_HAIKU",
  "DATAFORSEO_LOGIN",
  "DATAFORSEO_LOCATION_CODE",
  "DATAFORSEO_LANGUAGE_CODE",
  "DATAFORSEO_BID_CURRENCY_MULTIPLIER",
  "CLOUDINARY_CLOUD_NAME",
  "CLOUDINARY_API_KEY",
  "GOOGLE_OAUTH_CLIENT_ID",
  "GOOGLE_OAUTH_REDIRECT_URI",
  "GOOGLE_ADS_API_VERSION",
  "META_APP_ID",
  "META_API_VERSION",
  "META_OAUTH_REDIRECT_URI",
  "AI_COST_CEILING_DAILY_USD",
  "AI_COST_CEILING_MONTHLY_USD",
] as const;

/**
 * Variables that MUST NOT EXIST here (CLAUDE.md §7). Per-merchant credentials and sandbox
 * flags are single-tenant assumptions: a credential in .env is shared by every installed
 * shop. The NextAuth / Resend / Shopify-code-grant keys belong to the SaaS's login and
 * Shopify connect flows, which this app does not have (S4, S13).
 */
const FORBIDDEN_KEYS = [
  "SHOPIFY_ACCESS_TOKEN",
  "SHOPIFY_SHOP_DOMAIN",
  "SHOPIFY_STORE_DOMAIN",
  "SHOPIFY_OAUTH_REDIRECT_URI",
  "GOOGLE_ADS_REFRESH_TOKEN",
  "GOOGLE_ADS_CUSTOMER_ID",
  "GOOGLE_ADS_LOGIN_CUSTOMER_ID",
  "GOOGLE_ADS_MERCHANT_ID",
  "GOOGLE_MERCHANT_REFRESH_TOKEN",
  "GOOGLE_ADS_CLIENT_ID",
  "GOOGLE_ADS_CLIENT_SECRET",
  "META_ACCESS_TOKEN",
  "META_TEST_AD_ACCOUNT_ID",
  "META_TEST_PAGE_ID",
  "META_TEST_PIXEL_ID",
  "GOOGLE_ADS_SANDBOX",
  "META_SANDBOX",
  "NEXTAUTH_SECRET",
  "NEXTAUTH_URL",
  "AUTH_SECRET",
  "AUTH_URL",
  "AUTH_TRUST_HOST",
  "RESEND_API_KEY",
  "EMAIL_FROM_ADDRESS",
] as const;

console.info("\n── env:check ─────────────────────────────────────────────────");

let loaded = false;
for (const file of [".env", ".env.local"]) {
  if (existsSync(file)) {
    process.loadEnvFile(file);
    console.info(`[env] loaded ${file}`);
    loaded = true;
  }
}
if (!loaded) console.info("[env] no .env or .env.local found; checking the process environment only.");

let problems = 0;
const val = (k: string) => (process.env[k] ?? "").trim();

console.info("\nFORBIDDEN variables (per-merchant credentials, sandbox flags, SaaS-only auth):");
const present = FORBIDDEN_KEYS.filter((k) => val(k).length > 0);
if (present.length === 0) console.info("  none present — correct");
for (const key of present) {
  console.error(`  ✖ ${key} IS SET — remove it (CLAUDE.md §7).`);
  problems += 1;
}

console.info("\nSecrets (presence only — no value is printed):");
for (const key of SECRET_KEYS) {
  const n = val(key).length;
  console.info(`  ${key.padEnd(28)} ${n === 0 ? "absent" : `present, ${n} chars${n < 16 ? " — SHORT" : ""}`}`);
}

console.info("\nNon-secret configuration:");
for (const key of NON_SECRET_KEYS) {
  console.info(`  ${key.padEnd(34)} ${val(key) || "absent"}`);
}

console.info("\nDATABASE NAME GUARD:");
const db = resolveDatabaseName({ uri: process.env.MONGO_URI, envDbName: process.env.MONGO_DB_NAME });
if (db.ok) {
  console.info(`  ✔ resolved database name: "${db.name}" (expected "${EXPECTED_DB_NAME}")`);
} else {
  console.error(`  ✖ STOPPED (${db.code})`);
  console.error(`    ${db.message}`);
  problems += 1;
}

console.info("\nSHOPIFY APP:");
if (!val("SHOPIFY_API_KEY") || !val("SHOPIFY_API_SECRET")) {
  // `shopify app dev` injects both into the web process; a standalone script or a deployed
  // app needs them in the environment.
  console.info("  ⚠ SHOPIFY_API_KEY / SHOPIFY_API_SECRET not set here (the Shopify CLI injects them in dev).");
} else {
  console.info("  ✔ SHOPIFY_API_KEY and SHOPIFY_API_SECRET are set");
}

console.info("\n─────────────────────────────────────────────────────────────");
console.info(problems === 0 ? "RESULT: no blocking problem found." : `RESULT: ${problems} problem(s).`);
console.info("No database connection was opened. No secret value was printed.\n");
process.exit(problems === 0 ? 0 : 1);
