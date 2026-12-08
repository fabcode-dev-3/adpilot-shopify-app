// ─────────────────────────────────────────────────────────────────────────────
// THE SHOP DOMAIN GUARD. **PURE — no I/O, no clock, no network.**
//
// ── WHY THIS IS THE MOST SAFETY-CRITICAL FILE IN THE SHOPIFY INTEGRATION ──
//
// Google and Meta both authorize against a HOST THIS PROJECT HARD-CODES
// (`accounts.google.com`, `facebook.com`). Shopify does not: the consent screen
// lives on the MERCHANT'S OWN DOMAIN, and so does the token-exchange endpoint.
// So a value typed into a form decides which host this server sends an
// authorization code and an app secret to.
//
// That makes an unvalidated shop domain a server-side request forgery with a
// credential attached. `evil.example.com` as a shop would build
// `https://evil.example.com/admin/oauth/access_token` and POST
// `SHOPIFY_API_SECRET` to it. `lib/security/url.ts` exists for user-supplied
// URLs we FETCH, and it is the right tool for an arbitrary web address; it is
// the wrong tool here, because the answer is not "is this a safe public URL"
// but "is this a Shopify shop" — a far narrower question with an exact form.
//
// ── IT REFUSES, IT NEVER SANITISES ──
//
// The rule `lib/storage/s3.ts` follows for object keys, for the same reason: a
// rewritten value is a DIFFERENT value, and quietly repairing
// `evil.com#.myshopify.com` into something that passes is how a guard becomes
// the vulnerability. Every input either is a shop domain or is refused with a
// code.
//
// ── THE ONLY NORMALISATION IS CASE, AND IT IS NOT A REPAIR ──
//
// DNS is case-insensitive and Shopify's own dashboard shows the domain in mixed
// case, so `My-Store.myshopify.com` and `my-store.myshopify.com` are the same
// host — lowercasing loses nothing and cannot turn a refusal into a pass,
// because the character set allowed below has no uppercase letters in it either
// way. A test pins that: no input that fails lowercased passes un-lowercased.
// ─────────────────────────────────────────────────────────────────────────────

/** Shopify's permanent per-shop hostname suffix. Never a custom domain. */
export const SHOPIFY_DOMAIN_SUFFIX = ".myshopify.com";

/**
 * The subdomain's maximum length.
 *
 * A DNS label is 63 octets, which is the real ceiling. Shopify's own shop
 * handles are shorter, but the label limit is the one that is a fact about the
 * internet rather than a guess about a product, so it is the one used.
 */
export const MAX_SHOP_SUBDOMAIN_LENGTH = 63;

export type ShopDomainFailureCode =
  | "missing"
  | "not_a_string"
  | "wrong_suffix"
  | "bad_subdomain"
  | "too_long";

export type ShopDomainCheck =
  | { ok: true; domain: string; subdomain: string }
  | { ok: false; code: ShopDomainFailureCode; message: string };

/**
 * A shop subdomain: letters, digits and interior hyphens.
 *
 * ANCHORED AT BOTH ENDS, and that is the whole guard. An unanchored pattern
 * would accept `evil.example.com/x.myshopify.com` and `a.myshopify.com.evil.io`
 * alike — this project has four recorded instances of a pattern that could not
 * match what it was written for, and the opposite failure is the dangerous one
 * here. A leading or trailing hyphen is refused because it is not a legal DNS
 * label, and a dot inside is refused because a shop is ONE label.
 */
const SUBDOMAIN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Validate a `shop` value — from a form, or from Shopify's own callback query.
 *
 * BOTH SOURCES ARE UNTRUSTED. The callback's `shop` parameter arrives in a
 * browser redirect anybody can compose, so it is checked with exactly the same
 * function as the one a merchant types.
 */
export function checkShopDomain(input: unknown): ShopDomainCheck {
  if (input === null || input === undefined) {
    return { ok: false, code: "missing", message: "Enter your Shopify store domain." };
  }
  if (typeof input !== "string") {
    return { ok: false, code: "not_a_string", message: "Enter your Shopify store domain." };
  }

  let raw = input.trim().toLowerCase();
  if (raw.length === 0) {
    return { ok: false, code: "missing", message: "Enter your Shopify store domain." };
  }

  // A merchant pasting from the browser bar brings a scheme and a trailing
  // slash with them. Both are STRIPPED before validation rather than refused,
  // because neither carries any meaning a shop domain could disagree with —
  // and note this happens BEFORE the suffix and subdomain checks, so it cannot
  // launder anything past them. Anything else (a path, a port, a query, a
  // fragment, credentials) is left in place and is refused below.
  raw = raw.replace(/^https?:\/\//, "").replace(/\/+$/, "");

  if (!raw.endsWith(SHOPIFY_DOMAIN_SUFFIX)) {
    return {
      ok: false,
      code: "wrong_suffix",
      message:
        "That is not a Shopify store address. Use your permanent .myshopify.com domain — " +
        "a custom domain will not work here, even if it is the one your customers see.",
    };
  }

  const subdomain = raw.slice(0, -SHOPIFY_DOMAIN_SUFFIX.length);

  if (subdomain.length > MAX_SHOP_SUBDOMAIN_LENGTH) {
    return {
      ok: false,
      code: "too_long",
      message: "That store address is too long to be a Shopify domain.",
    };
  }

  if (!SUBDOMAIN.test(subdomain)) {
    return {
      ok: false,
      code: "bad_subdomain",
      message:
        "That store address is not a valid Shopify domain. It should look like " +
        "your-store.myshopify.com.",
    };
  }

  return { ok: true, domain: `${subdomain}${SHOPIFY_DOMAIN_SUFFIX}`, subdomain };
}

/**
 * The validated domain, or throw.
 *
 * For the places where a refusal is a bug rather than a merchant's typo — the
 * token exchange, which must never build a URL from an unchecked value.
 */
export class ShopDomainError extends Error {
  readonly code: ShopDomainFailureCode;
  constructor(code: ShopDomainFailureCode, message: string) {
    super(message);
    this.name = "ShopDomainError";
    this.code = code;
  }
}

export function assertShopDomain(input: unknown): string {
  const checked = checkShopDomain(input);
  if (!checked.ok) throw new ShopDomainError(checked.code, checked.message);
  return checked.domain;
}

/**
 * An admin URL on a validated shop.
 *
 * THE ONLY PLACE A SHOPIFY HOST IS BUILT. It takes the domain through
 * `assertShopDomain` itself rather than trusting its caller, so there is no
 * ordering a caller can get wrong — the same reasoning as
 * `deleteWorkspaceObjects` taking a workspace id rather than a prefix.
 */
export function shopAdminUrl(shopDomain: string, path: string): string {
  const domain = assertShopDomain(shopDomain);
  // ROOTED, AND NOT PROTOCOL-RELATIVE. `//evil.example.com/x` starts with a
  // slash, so a bare `startsWith("/")` admits it — and while concatenation
  // happens to keep the authority intact (`https://shop.myshopify.com//evil…`
  // parses with the shop as its host), that safety is an accident of URL
  // parsing rather than something this function guarantees. Refused outright,
  // because there is no legitimate `//` path and a guard that depends on a
  // parser's edge case is a guard nobody can check by reading it.
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new ShopDomainError(
      "bad_subdomain",
      "A shop path must start with a single slash.",
    );
  }
  // `new URL(path, origin)` would honour an ABSOLUTE path and silently drop the
  // origin — the same trap `appUrl` records. Concatenation after both halves
  // are checked cannot.
  return `https://${domain}${path}`;
}
