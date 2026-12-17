import type { PageSearchParams } from "../shopify-auth/page";

// ─────────────────────────────────────────────────────────────────────────────
// What a Google/Meta OAuth callback reported, shown once on the page it returned to
// (Phase 6, S7). NEW in this app: the SaaS callbacks set the same `connect=` / `meta=`
// query values but no page displayed them; inside the Shopify admin a silent failure
// would leave the merchant guessing, so they are surfaced.
//
// ONLY OUR OWN SENTENCES. The callback's `reason=` parameter is deliberately ignored:
// anyone can put text in a URL, and this banner must never echo it.
// ─────────────────────────────────────────────────────────────────────────────

export interface ConnectOutcome {
  tone: "success" | "info" | "warning" | "critical";
  heading: string;
  body: string;
}

function first(value: string | string[] | undefined): string | null {
  return typeof value === "string" ? value : Array.isArray(value) ? (value[0] ?? null) : null;
}

const GOOGLE: Record<string, ConnectOutcome> = {
  granted: { tone: "success", heading: "Google Ads authorized", body: "Choose which Ads account this store should use." },
  merchant_granted: {
    tone: "success",
    heading: "Merchant Center access granted",
    body: "Choose the Merchant Center account in the Google Ads section below.",
  },
  cancelled: { tone: "info", heading: "Google connection cancelled", body: "Nothing was changed." },
  invalid: {
    tone: "warning",
    heading: "That Google connection could not be completed",
    body: "The link had expired, was already used, or was opened in a different browser. Nothing was changed. Select Connect again.",
  },
  failed: {
    tone: "critical",
    heading: "Google did not complete the connection",
    body: "Nothing was changed. Try again; if it keeps failing, check that you approved every permission Google asked for.",
  },
  misconfigured: {
    tone: "critical",
    heading: "Google connections are not set up for this app yet",
    body: "AutoAds AI's Google sign-in is not fully configured. Nothing was changed.",
  },
};

const META: Record<string, ConnectOutcome> = {
  connected: { tone: "success", heading: "Meta connected", body: "Load your Meta assets below to choose the ad account and Page." },
  insufficient_scope: {
    tone: "warning",
    heading: "Meta connected without every permission",
    body: "Some permissions AutoAds AI needs were switched off on Meta's screen. Reconnect and leave them on.",
  },
  cancelled: { tone: "info", heading: "Meta connection cancelled", body: "Nothing was changed." },
  failed: {
    tone: "critical",
    heading: "Meta did not complete the connection",
    body: "The link may have expired or been opened in a different browser. Nothing was changed. Select Connect again.",
  },
  not_configured: {
    tone: "critical",
    heading: "Meta connections are not set up for this app yet",
    body: "AutoAds AI's Meta sign-in is not fully configured. Nothing was changed.",
  },
};

export function connectOutcome(sp: PageSearchParams): ConnectOutcome | null {
  const google = first(sp.connect);
  if (google && Object.hasOwn(GOOGLE, google)) return GOOGLE[google];
  const meta = first(sp.meta);
  if (meta && Object.hasOwn(META, meta)) return META[meta];
  return null;
}
