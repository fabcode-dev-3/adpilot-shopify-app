// Pure helpers shared by the connection cards and the Settings overview (Phase 6).
// Ported from ../adpilot-saas/components/pages/Workspace/ConnectionChrome.tsx — the
// decisions are unchanged; only the tone NAMES are Polaris's (`danger` → `critical`,
// `outline` → `neutral`). Kept free of "use client" so server pages can call them.

export type ConnectionTone = "critical" | "warning" | "success" | "neutral";

/**
 * The ONE mapping from a state machine's flags to a status colour, shared by the
 * connection cards and the settings overview so a status can never be green in one
 * place and amber in the other. `needsReconnect` (a dead credential) and
 * `needsAttention` (an outage, a missing choice) stay different colours: an outage
 * must not look like a dead credential, or a merchant re-authorizes something that was
 * never broken.
 */
export function connectionTone({
  needsReconnect,
  needsAttention,
  connected,
}: {
  needsReconnect: boolean;
  needsAttention: boolean;
  connected: boolean;
}): ConnectionTone {
  return needsReconnect ? "critical" : needsAttention ? "warning" : connected ? "success" : "neutral";
}

/** The Merchant Center block's colour, from `view.merchant.state`. */
export function merchantTone(state: string): ConnectionTone {
  return state === "connected" ? "success" : state === "error" || state === "revoked" ? "warning" : "neutral";
}

/** `1234567890` → `123-456-7890`, the form Google Ads itself shows. */
export function formatAdsCustomerId(customerId: string): string {
  return /^\d{10}$/.test(customerId)
    ? `${customerId.slice(0, 3)}-${customerId.slice(3, 6)}-${customerId.slice(6)}`
    : customerId;
}

/**
 * A timestamp rendered IDENTICALLY on the server and in the browser (no locale, no
 * zone guessing — a hydration mismatch would leave the panel's buttons dead). UTC, and
 * it says so.
 */
export function utcStamp(value: Date | string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "unknown";
  return `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 16)} UTC`;
}

export function utcDay(value: Date | string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "unknown";
  return date.toISOString().slice(0, 10);
}
