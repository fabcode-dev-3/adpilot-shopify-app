import { SHOPIFY_DOMAIN_SUFFIX, checkShopDomain, shopAdminUrl } from "./shop-domain";

// ─────────────────────────────────────────────────────────────────────────────
// THE LANDING PAGE'S "OPEN ADPILOT IN MY STORE" FIELD (NEW; user request 2026-12-10).
//
// A visitor types their store address; this turns it into the one place the app can be
// opened: their own Shopify admin, `https://{shop}.myshopify.com/admin/apps/{client_id}`
// (the same return path the OAuth callbacks already use, proved live in Phase 0b). Nothing
// here grants access — the admin asks the visitor to sign in to Shopify, and the app
// verifies a Shopify session token on every load (CLAUDE.md §3).
//
// PURE: no I/O, no environment, no DOM.
//
// WHAT IT ACCEPTS (anything a merchant plausibly pastes):
//   · `my-store`                                   (the handle)
//   · `my-store.myshopify.com`
//   · `https://my-store.myshopify.com/admin/...`   (any scheme, path, query or fragment)
//   · `https://admin.shopify.com/store/my-store/...`  (the new admin address)
// WHAT IT REFUSES, WITH A REASON: a custom domain (`shop.example.com`) — it cannot be
// mapped to a store, and guessing would send the visitor to the wrong place — and anything
// that is not a plausible store handle. The result is ALWAYS rebuilt from a validated
// handle, so no part of the input ever reaches the URL except that handle.
//
// APP STORE NOTE (requirement 2.3.1): Shopify forbids asking for a store address during
// INSTALLATION. This field is only for OPENING an already-installed app, the page says so,
// and `LANDING_STORE_ENTRY=off` removes it without any other change.
// ─────────────────────────────────────────────────────────────────────────────

export type StoreEntryCheck =
  | { ok: true; handle: string; domain: string }
  | { ok: false; message: string };

const CUSTOM_DOMAIN_HELP =
  "That looks like a custom domain. Use your Shopify address instead — it ends in .myshopify.com " +
  "(Shopify admin → Settings → Domains).";

const NOT_A_STORE =
  "Enter your store address, for example my-store.myshopify.com, or just my-store.";

const ADMIN_STORE_PATH = /^admin\.shopify\.com\/store\/([^/?#]+)/;

/** The client id is public (it is in the page's `<meta>`), but is validated before it builds a URL. */
const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function parseStoreInput(input: unknown): StoreEntryCheck {
  if (typeof input !== "string") return { ok: false, message: NOT_A_STORE };
  let text = input.trim().toLowerCase();
  if (!text || text.length > 300) return { ok: false, message: NOT_A_STORE };

  // Drop a scheme, then everything after the host/path we care about.
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");

  const adminStore = ADMIN_STORE_PATH.exec(text);
  // The host is what precedes the first `/`, `?` or `#`; credentials (`user@host`) are refused.
  const host = adminStore ? "" : text.split(/[/?#]/, 1)[0];
  if (host.includes("@") || host.includes(":")) return { ok: false, message: NOT_A_STORE };

  let handle: string;
  if (adminStore) handle = adminStore[1];
  else if (host.endsWith(SHOPIFY_DOMAIN_SUFFIX)) handle = host.slice(0, -SHOPIFY_DOMAIN_SUFFIX.length);
  else if (host.includes(".")) return { ok: false, message: CUSTOM_DOMAIN_HELP };
  else handle = host;

  const checked = checkShopDomain(`${handle}${SHOPIFY_DOMAIN_SUFFIX}`);
  if (!checked.ok) return { ok: false, message: NOT_A_STORE };
  return { ok: true, handle: checked.subdomain, domain: checked.domain };
}

/** Where the app opens for a validated store: its Shopify admin, at this app. */
export function storeAppUrl(domain: string, clientId: string): string {
  if (!CLIENT_ID.test(clientId)) throw new Error("The Shopify client id is not usable in an admin URL.");
  return shopAdminUrl(domain, `/admin/apps/${clientId}`);
}
