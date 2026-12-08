// ─────────────────────────────────────────────────────────────────────────────
// GEO TARGETING, AND THE ABSENCE OF A DEFAULT.
//
// THIS MODULE EXISTS BECAUSE OF ONE OF THE WORST BUGS IN EITHER REFERENCE
// PROJECT, and it is worth stating in full because the fix is "delete the
// fallback", which looks like a regression until you know why.
//
// `google-adsPilot`'s launch path ended its location resolution with:
//
//     input.locationCode ?? DATAFORSEO_LOCATION_CODE ?? 2840
//
// and its launch route never passed a location for Search. So EVERY Search
// campaign it launched was geo-targeted at whatever country that environment
// variable named — or at 2840 (the United States) — **regardless of the target
// market the merchant actually chose**. A merchant in India selecting India got
// a campaign serving in the US, and nothing in the app said otherwise: the
// launch succeeded, the campaign was created, and the geo criterion was simply
// the wrong one.
//
// A silently wrong geo target is the most expensive kind of wrong in this
// product. It does not fail; it spends.
//
// SO THERE IS NO DEFAULT HERE, AT ANY LAYER. `requireGeoTarget` RAISES. A
// campaign with no chosen market cannot be launched, which is the correct
// outcome: the merchant picks, or nothing happens. In a multi-tenant app the
// argument is even stronger — an env-var default would be ONE country applied
// to every tenant.
//
// THE CODES BELOW ARE A CONVENIENCE LIST FOR A PICKER, NOT A SOURCE OF TRUTH.
// Google's `geo_target_constant` ids are Google's data; these are the handful
// this product offers, each verified against Google's published geo-targets
// table at the time of writing, and a code not in this list is still perfectly
// valid to pass. `isKnownGeoTarget` therefore does NOT gate a launch — it only
// decides whether we can show a name next to a number.
// ─────────────────────────────────────────────────────────────────────────────

export class GeoTargetRequiredError extends Error {
  constructor(context: string) {
    super(
      `No target market was chosen for this ${context} campaign, so it was not launched. ` +
        "A geo target is never defaulted — a campaign serving in the wrong country does " +
        "not fail, it spends. Choose a target market and launch again.",
    );
    this.name = "GeoTargetRequiredError";
  }
}

/**
 * The chosen market, or a raised error. NEVER A DEFAULT.
 *
 * Accepts a number or a numeric string, because a form posts strings and
 * coercing at the boundary is better than a `Number()` at each call site — but
 * an empty string, a zero, a negative and a non-integer are all REFUSED rather
 * than coerced to something plausible.
 */
export function requireGeoTarget(
  code: number | string | null | undefined,
  context: string,
): number {
  const parsed = typeof code === "string" ? Number(code.trim()) : code;

  if (
    parsed === null ||
    parsed === undefined ||
    !Number.isInteger(parsed) ||
    parsed <= 0
  ) {
    throw new GeoTargetRequiredError(context);
  }

  return parsed;
}

/** The non-throwing form, for a validation summary that lists every problem. */
export function isValidGeoTarget(code: number | string | null | undefined): boolean {
  try {
    requireGeoTarget(code, "check");
    return true;
  } catch {
    return false;
  }
}

/**
 * The `geo_target_constant` resource name Google expects in a campaign
 * criterion. Built here so the one string format lives in one place.
 */
export function geoTargetResourceName(code: number): string {
  return `geoTargetConstants/${requireGeoTarget(code, "criterion")}`;
}

export interface GeoTargetOption {
  code: number;
  name: string;
  /** ISO 3166-1 alpha-2, for a flag or a currency hint. */
  countryCode: string;
}

/**
 * The markets this product offers in its picker.
 *
 * A CONVENIENCE LIST, not a gate — see the header. Country level only, and
 * deliberately not exhaustive: a 100,000-row copy of Google's geo-targets table
 * would be a Google-data dump with no product requirement (§3.5.1 rule 3), and
 * the merchant who needs Wolverhampton specifically is better served by a code
 * entry field than by us shipping a stale mirror of Google's table.
 *
 * The set matches `google-adsPilot/lib/google-ads/target-markets.ts` exactly, so
 * a market offered there is offered here and resolves to the same constant. Every
 * id is WRITTEN OUT rather than computed from `2000 + the ISO 3166-1 numeric
 * code`, so a wrong entry is a visible wrong number and not an arithmetic
 * assumption about a country nobody checked.
 */
export const GEO_TARGET_OPTIONS: readonly GeoTargetOption[] = [
  // The five this product is most often run for, then the rest alphabetically —
  // the order the picker renders, so the list IS the ordering and a component
  // cannot re-sort it into a different one.
  { code: 2840, name: "United States", countryCode: "US" },
  { code: 2826, name: "United Kingdom", countryCode: "GB" },
  { code: 2124, name: "Canada", countryCode: "CA" },
  { code: 2036, name: "Australia", countryCode: "AU" },
  { code: 2356, name: "India", countryCode: "IN" },

  { code: 2032, name: "Argentina", countryCode: "AR" },
  { code: 2040, name: "Austria", countryCode: "AT" },
  { code: 2050, name: "Bangladesh", countryCode: "BD" },
  { code: 2056, name: "Belgium", countryCode: "BE" },
  { code: 2076, name: "Brazil", countryCode: "BR" },
  { code: 2152, name: "Chile", countryCode: "CL" },
  { code: 2170, name: "Colombia", countryCode: "CO" },
  { code: 2203, name: "Czechia", countryCode: "CZ" },
  { code: 2208, name: "Denmark", countryCode: "DK" },
  { code: 2818, name: "Egypt", countryCode: "EG" },
  { code: 2246, name: "Finland", countryCode: "FI" },
  { code: 2250, name: "France", countryCode: "FR" },
  { code: 2276, name: "Germany", countryCode: "DE" },
  { code: 2300, name: "Greece", countryCode: "GR" },
  { code: 2344, name: "Hong Kong", countryCode: "HK" },
  { code: 2348, name: "Hungary", countryCode: "HU" },
  { code: 2360, name: "Indonesia", countryCode: "ID" },
  { code: 2372, name: "Ireland", countryCode: "IE" },
  { code: 2376, name: "Israel", countryCode: "IL" },
  { code: 2380, name: "Italy", countryCode: "IT" },
  { code: 2392, name: "Japan", countryCode: "JP" },
  { code: 2404, name: "Kenya", countryCode: "KE" },
  { code: 2458, name: "Malaysia", countryCode: "MY" },
  { code: 2484, name: "Mexico", countryCode: "MX" },
  { code: 2528, name: "Netherlands", countryCode: "NL" },
  { code: 2554, name: "New Zealand", countryCode: "NZ" },
  { code: 2566, name: "Nigeria", countryCode: "NG" },
  { code: 2578, name: "Norway", countryCode: "NO" },
  { code: 2586, name: "Pakistan", countryCode: "PK" },
  { code: 2604, name: "Peru", countryCode: "PE" },
  { code: 2608, name: "Philippines", countryCode: "PH" },
  { code: 2616, name: "Poland", countryCode: "PL" },
  { code: 2620, name: "Portugal", countryCode: "PT" },
  { code: 2682, name: "Saudi Arabia", countryCode: "SA" },
  { code: 2702, name: "Singapore", countryCode: "SG" },
  { code: 2710, name: "South Africa", countryCode: "ZA" },
  { code: 2410, name: "South Korea", countryCode: "KR" },
  { code: 2724, name: "Spain", countryCode: "ES" },
  { code: 2144, name: "Sri Lanka", countryCode: "LK" },
  { code: 2752, name: "Sweden", countryCode: "SE" },
  { code: 2756, name: "Switzerland", countryCode: "CH" },
  { code: 2158, name: "Taiwan", countryCode: "TW" },
  { code: 2764, name: "Thailand", countryCode: "TH" },
  { code: 2792, name: "Turkey", countryCode: "TR" },
  { code: 2784, name: "United Arab Emirates", countryCode: "AE" },
  { code: 2704, name: "Vietnam", countryCode: "VN" },
];


/**
 * The ISO 3166-1 alpha-2 country code for a chosen market, or null.
 *
 * ADDED IN STEP 6c, AND IT IS WHY `GEO_TARGET_OPTIONS` CARRIES `countryCode`.
 * Meta targets by country code where Google targets by `geo_target_constant`
 * id, so without this the merchant would have to choose a market twice, from
 * two pickers that could disagree. One picker, one stored `locationCode`, and
 * each platform derives what it needs at its own transport boundary.
 *
 * NULL for a code outside the offered list — the same honesty as
 * `geoTargetName`. A Meta launch cannot proceed on a market whose country we
 * cannot name, and the launch gate refuses it with that reason rather than
 * guessing a country.
 */
export function countryCodeForGeoTarget(code: number): string | null {
  return GEO_TARGET_OPTIONS.find((option) => option.code === code)?.countryCode ?? null;
}

export function isKnownGeoTarget(code: number): boolean {
  return GEO_TARGET_OPTIONS.some((option) => option.code === code);
}

/**
 * A display name for a code, or null.
 *
 * NULL RATHER THAN THE NUMBER-AS-A-NAME, and rather than "Unknown". A caller
 * that gets null renders the code itself, which is truthful; rendering
 * "Unknown" next to a working target would suggest something is wrong when
 * nothing is.
 */
export function geoTargetName(code: number): string | null {
  return GEO_TARGET_OPTIONS.find((option) => option.code === code)?.name ?? null;
}

// ─────────────────────────────────────────────────────────────────────────────
// RESOLVING A MARKET THE MERCHANT NAMED, rather than one they picked.
//
// The picker stores a `locationCode`, so most of this app never needs a name at
// all. Two paths do: the keyword classifier prompt quotes the market as a NAME
// ("searchers in India"), and a Keyword Planner CSV is exported per market and
// the merchant tells us which one it was. Both hand us text.
//
// THE FALLBACK IS `null`, NOT THE UNITED STATES. The reference resolves an
// unrecognised market to `US` on the grounds that a geo target is required to
// create a campaign so there is no "decline" option — but that reasoning belongs
// to the launch path, which in this project already refuses rather than guessing
// (`requireGeoTarget`). Applying a US default HERE would put it back one layer
// up, where it would be even harder to see: a merchant who typed "Untied
// Kingdom" would get a campaign serving in America and no message about it.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Spellings a merchant may type or a stored value may carry. Aliases can never
 * shadow a real market name or code — the lookup is built name-first.
 */
const MARKET_ALIASES: Readonly<Record<string, string>> = {
  usa: "US",
  uk: "GB",
  uae: "AE",
  "united states of america": "US",
  "great britain": "GB",
  korea: "KR",
  "republic of korea": "KR",
  "czech republic": "CZ",
  holland: "NL",
  "viet nam": "VN",
};

const MARKET_LOOKUP: Readonly<Record<string, string>> = (() => {
  const map: Record<string, string> = {};
  for (const option of GEO_TARGET_OPTIONS) {
    map[option.name.toLowerCase()] = option.countryCode;
    map[option.countryCode.toLowerCase()] = option.countryCode;
  }
  for (const [alias, code] of Object.entries(MARKET_ALIASES)) {
    if (!(alias in map)) map[alias] = code;
  }
  return map;
})();

/** A market name, alpha-2 code or known alias → ISO alpha-2, or null. */
export function resolveCountryCode(market: string | null | undefined): string | null {
  if (typeof market !== "string") return null;
  const key = market.trim().toLowerCase();
  if (!key) return null;
  return MARKET_LOOKUP[key] ?? null;
}

/** ISO alpha-2 → the geo target constant id, or null for a country we do not offer. */
export function geoTargetForCountryCode(countryCode: string | null | undefined): number | null {
  if (typeof countryCode !== "string") return null;
  const code = countryCode.trim().toUpperCase();
  return GEO_TARGET_OPTIONS.find((option) => option.countryCode === code)?.code ?? null;
}

/** Market name / code / alias → the geo target constant, in one call. Null-safe. */
export function resolveGeoTarget(market: string | null | undefined): number | null {
  return geoTargetForCountryCode(resolveCountryCode(market));
}

/**
 * ISO alpha-2 → its flag emoji, built from the two regional indicator symbols
 * (`US` → U+1F1FA U+1F1F8). Derived, so there is no flag table to keep in step
 * with the market list, and a code that is not two letters yields "" rather than
 * mojibake.
 */
export function countryFlagEmoji(countryCode: string | null | undefined): string {
  const code = countryCode?.trim().toUpperCase() ?? "";
  if (!/^[A-Z]{2}$/.test(code)) return "";
  const REGIONAL_INDICATOR_A = 0x1f1e6;
  return String.fromCodePoint(
    ...[...code].map((c) => REGIONAL_INDICATOR_A + c.charCodeAt(0) - 65),
  );
}
