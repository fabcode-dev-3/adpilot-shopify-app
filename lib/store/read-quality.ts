// ─────────────────────────────────────────────────────────────────────────────
// How USEFUL a finished website read was — PURE. No I/O, no "@/" value imports.
//
// Added after Shopify's app review (2026-12-18, requirement 2.1.1): a reviewer's
// read of a fresh development store finished with "Pages 1, Items 0" and then looked
// stuck on "Unfinished". The read had not failed; the store's storefront returned a
// single page with nothing on it (a development store's storefront is behind a
// password page until the merchant removes it), and the next step then asked the
// merchant to say what the store sells, with no explanation of why.
//
// This module only DESCRIBES that outcome so the screen can say it in words. It does
// not change what is stored, what activates, or any business rule.
// ─────────────────────────────────────────────────────────────────────────────

export interface ReadQualityInput {
  pageCount: number | null | undefined;
  productCount: number | null | undefined;
  /** The first page read, when known. Only the URL and a short markdown head are used. */
  firstPage?: { url?: string | null; markdown?: string | null } | null;
}

export interface ReadQuality {
  /** One page or fewer, and no products or services found. */
  thin: boolean;
  /** The page looks like Shopify's storefront password page. A hint, never a certainty. */
  passwordProtected: boolean;
}

const PASSWORD_PATH = /\/password\/?(?:[?#].*)?$/i;
const PASSWORD_WORDS =
  /(?:enter\s+store\s+using\s+password|this\s+store\s+is\s+password\s+protected|enter\s+using\s+password|opening\s+soon)/i;

/** How much of a page is searched for the password wording. Bounded on purpose. */
const HEAD_CHARS = 2_000;

export function assessReadQuality(input: ReadQualityInput): ReadQuality {
  // Unknown is not thin: a row with no recorded counts says nothing either way.
  if (input.pageCount == null || input.productCount == null) {
    return { thin: false, passwordProtected: false };
  }

  const thin = input.pageCount <= 1 && input.productCount === 0;
  if (!thin) return { thin: false, passwordProtected: false };

  const url = (input.firstPage?.url ?? "").trim();
  const head = (input.firstPage?.markdown ?? "").slice(0, HEAD_CHARS);
  const passwordProtected = PASSWORD_PATH.test(url) || PASSWORD_WORDS.test(head);
  return { thin, passwordProtected };
}

/** OUR sentence for a thin read. One implementation, used by the route and the panel. */
export function thinReadMessage(quality: ReadQuality): string {
  return quality.passwordProtected
    ? "Your storefront is behind a password page, so only that page could be read and no " +
        "products were found. Remove the storefront password in Shopify (Online Store → " +
        "Preferences) and read the website again, or describe what the store sells below."
    : "Only 1 page was read and no products were found on it. This usually means the " +
        "storefront is empty, password-protected or still being set up. Describe what the " +
        "store sells below to continue, or fix the storefront and read the website again.";
}
