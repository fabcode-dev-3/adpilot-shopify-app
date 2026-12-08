// ─────────────────────────────────────────────────────────────────────────────
// The S4 refresh-token keeper's window (Phase 4). A leaf module on purpose: the daily
// cron route needs this number, and a route must never import `lib/shopify/credentials`
// (the credential boundary — `lib/shopify/boundary.test.ts`).
//
// The cron enqueues `shopify.token_refresh` for every installed shop whose 90-day
// refresh token expires within this window; the job refreshes under the per-shop lock.
// ─────────────────────────────────────────────────────────────────────────────

export const REFRESH_KEEPER_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
