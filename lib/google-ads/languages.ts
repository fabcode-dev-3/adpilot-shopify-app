// ─────────────────────────────────────────────────────────────────────────────
// LANGUAGE TARGETING. **PURE — no network, no credential, no `process.env`.**
//
// A Google Ads campaign with no language criterion targets EVERY language, and
// that is a real and expensive default rather than a neutral one: a merchant in
// Mumbai running English ad copy will be shown to searchers whose Google
// interface is set to Marathi, Tamil or Hindi, whose queries matched a
// broad-match keyword, and who will bounce off English copy they did not ask
// for. The reference sends no language criterion at all, so every campaign it
// has ever created is in that state.
//
// ── SO WHY IS IT NOT REQUIRED, THE WAY THE GEO TARGET IS? ──
//
// Because the two failures are not the same size. A missing geo target sends a
// campaign to the WRONG COUNTRY — money spent on people who cannot buy — and the
// reference shipped a silent env-var default that did exactly that, which is why
// `requireGeoTarget` refuses. A missing language target is over-broad, not wrong:
// the ads still serve to the right country, and the wasted spend is a fraction of
// it. Refusing a launch over it would block merchants for a setting most of them
// have never heard of.
//
// The answer is therefore: DEFAULTED, and the default is STATED. `defaultLanguages`
// derives a sensible set from the chosen market, `describeLanguageChoice` gives
// the sentence the review screen shows, and the merchant can change it. What this
// module never does is stay silent — an unset language is reported as "all
// languages" with what that means, not omitted from the summary.
//
// ── THE IDS ──
//
// `language_constant` ids are Google's own and are stable. Every one is written
// out rather than derived from a locale string, for the same reason the geo
// constants are: a wrong entry should be a visible wrong number.
// ─────────────────────────────────────────────────────────────────────────────

export interface LanguageOption {
  /** Google `language_constant` id. */
  code: number;
  /** English name, as Google lists it. */
  name: string;
  /** ISO 639-1, for matching a crawl's detected page language. */
  iso: string;
}

/**
 * The languages this product offers.
 *
 * Chosen to cover the offered markets rather than to mirror Google's full list:
 * every language below is the majority or a major commercial language of at least
 * one market in `GEO_TARGET_OPTIONS`, which is the only set a merchant here can
 * target. A language with no reachable market would be a picker entry that cannot
 * do anything.
 */
export const LANGUAGE_OPTIONS: readonly LanguageOption[] = [
  { code: 1000, name: "English", iso: "en" },
  { code: 1001, name: "German", iso: "de" },
  { code: 1002, name: "French", iso: "fr" },
  { code: 1003, name: "Spanish", iso: "es" },
  { code: 1004, name: "Italian", iso: "it" },
  { code: 1005, name: "Japanese", iso: "ja" },
  { code: 1009, name: "Danish", iso: "da" },
  { code: 1010, name: "Dutch", iso: "nl" },
  { code: 1011, name: "Finnish", iso: "fi" },
  { code: 1012, name: "Korean", iso: "ko" },
  { code: 1013, name: "Norwegian", iso: "no" },
  { code: 1014, name: "Portuguese", iso: "pt" },
  { code: 1015, name: "Swedish", iso: "sv" },
  { code: 1017, name: "Chinese (simplified)", iso: "zh" },
  { code: 1018, name: "Chinese (traditional)", iso: "zh-TW" },
  { code: 1019, name: "Arabic", iso: "ar" },
  { code: 1020, name: "Bulgarian", iso: "bg" },
  { code: 1021, name: "Czech", iso: "cs" },
  { code: 1022, name: "Greek", iso: "el" },
  { code: 1023, name: "Hindi", iso: "hi" },
  { code: 1024, name: "Hungarian", iso: "hu" },
  { code: 1025, name: "Indonesian", iso: "id" },
  { code: 1027, name: "Hebrew", iso: "he" },
  { code: 1028, name: "Polish", iso: "pl" },
  { code: 1030, name: "Romanian", iso: "ro" },
  { code: 1031, name: "Russian", iso: "ru" },
  { code: 1032, name: "Slovak", iso: "sk" },
  { code: 1033, name: "Slovenian", iso: "sl" },
  { code: 1034, name: "Serbian", iso: "sr" },
  { code: 1035, name: "Ukrainian", iso: "uk" },
  { code: 1036, name: "Turkish", iso: "tr" },
  { code: 1037, name: "Catalan", iso: "ca" },
  { code: 1038, name: "Croatian", iso: "hr" },
  { code: 1039, name: "Vietnamese", iso: "vi" },
  { code: 1040, name: "Urdu", iso: "ur" },
  { code: 1041, name: "Filipino", iso: "tl" },
  { code: 1042, name: "Icelandic", iso: "is" },
  { code: 1043, name: "Latvian", iso: "lv" },
  { code: 1044, name: "Lithuanian", iso: "lt" },
  { code: 1056, name: "Bengali", iso: "bn" },
  { code: 1064, name: "Malay", iso: "ms" },
  { code: 1072, name: "Tamil", iso: "ta" },
  { code: 1075, name: "Thai", iso: "th" },
  { code: 1086, name: "Marathi", iso: "mr" },
  { code: 1098, name: "Telugu", iso: "te" },
  { code: 1102, name: "Gujarati", iso: "gu" },
  { code: 1110, name: "Kannada", iso: "kn" },
  { code: 1130, name: "Malayalam", iso: "ml" },
  { code: 1131, name: "Punjabi", iso: "pa" },
];

const BY_CODE = new Map(LANGUAGE_OPTIONS.map((l) => [l.code, l]));
const BY_ISO = new Map(LANGUAGE_OPTIONS.map((l) => [l.iso.toLowerCase(), l]));

export function isKnownLanguage(code: number): boolean {
  return BY_CODE.has(code);
}

/** A display name, or null. Null rather than "Unknown" — see `geoTargetName`. */
export function languageName(code: number): string | null {
  return BY_CODE.get(code)?.name ?? null;
}

/** ISO 639-1 (or a `zh-TW`-style tag) → the Google constant id, or null. */
export function languageForIso(iso: string | null | undefined): number | null {
  if (typeof iso !== "string") return null;
  const key = iso.trim().toLowerCase();
  if (!key) return null;
  return BY_ISO.get(key)?.code ?? BY_ISO.get(key.split("-")[0])?.code ?? null;
}

/**
 * The languages a market's searchers plausibly use, most common first.
 *
 * A SUGGESTION FOR THE PICKER AND NOTHING ELSE. It is not applied silently: the
 * wizard shows the derived set with the market it came from, and `languageCodes`
 * stays whatever the merchant leaves it as. An unlisted market yields English
 * alone, which is stated rather than presented as a finding about that country.
 *
 * India lists ENGLISH FIRST deliberately even though Hindi has more speakers:
 * this decides which languages a merchant's *existing English ad copy* should be
 * shown against, not which language the country speaks. Offering Hindi as the
 * lead suggestion would invite a merchant to target searchers their copy cannot
 * address — the exact over-broad serving this module exists to narrow.
 */
export function defaultLanguages(countryCode: string | null | undefined): number[] {
  const code = countryCode?.trim().toUpperCase() ?? "";
  const byCountry: Readonly<Record<string, readonly string[]>> = {
    US: ["en", "es"],
    GB: ["en"],
    CA: ["en", "fr"],
    AU: ["en"],
    NZ: ["en"],
    IE: ["en"],
    IN: ["en", "hi", "mr", "ta", "te", "gu", "kn", "ml", "bn", "pa"],
    PK: ["en", "ur"],
    BD: ["bn", "en"],
    LK: ["en", "ta"],
    SG: ["en", "zh", "ms", "ta"],
    MY: ["ms", "en", "zh"],
    ID: ["id", "en"],
    PH: ["en", "tl"],
    TH: ["th", "en"],
    VN: ["vi", "en"],
    JP: ["ja"],
    KR: ["ko"],
    TW: ["zh-TW"],
    HK: ["zh-TW", "en"],
    DE: ["de"],
    AT: ["de"],
    CH: ["de", "fr", "it"],
    FR: ["fr"],
    BE: ["nl", "fr"],
    NL: ["nl"],
    IT: ["it"],
    ES: ["es", "ca"],
    PT: ["pt"],
    BR: ["pt"],
    MX: ["es"],
    AR: ["es"],
    CL: ["es"],
    CO: ["es"],
    PE: ["es"],
    SE: ["sv"],
    NO: ["no"],
    DK: ["da"],
    FI: ["fi"],
    PL: ["pl"],
    CZ: ["cs"],
    HU: ["hu"],
    GR: ["el"],
    TR: ["tr"],
    IL: ["he", "ar", "en"],
    SA: ["ar", "en"],
    AE: ["ar", "en"],
    EG: ["ar", "en"],
    ZA: ["en"],
    NG: ["en"],
    KE: ["en"],
  };
  const isos = byCountry[code] ?? ["en"];
  return isos.map((iso) => languageForIso(iso)).filter((c): c is number => c !== null);
}

/**
 * Keeps only the ids this product recognises, deduped, in the order given.
 *
 * Unrecognised ids are DROPPED AND COUNTED rather than passed through. Passing
 * one through would mean sending Google a `language_constant` we cannot name in
 * a review summary — so the merchant would be shown a campaign targeting "1234"
 * and could neither confirm nor correct it.
 */
export function normalizeLanguages(codes: readonly unknown[] | null | undefined): {
  codes: number[];
  dropped: number;
} {
  if (!Array.isArray(codes)) return { codes: [], dropped: 0 };
  const out: number[] = [];
  const seen = new Set<number>();
  let dropped = 0;
  for (const raw of codes) {
    if (typeof raw !== "number" || !Number.isInteger(raw) || !isKnownLanguage(raw)) {
      dropped += 1;
      continue;
    }
    if (seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return { codes: out, dropped };
}

/** The `language_constant` resource name for a campaign criterion. */
export function languageResourceName(code: number): string {
  if (!isKnownLanguage(code)) {
    throw new Error(
      `${code} is not a language this app offers, so it cannot be sent as a campaign ` +
        "criterion. Choose a language from the picker, or leave the field empty to " +
        "target all languages.",
    );
  }
  return `languageConstants/${code}`;
}

/**
 * The sentence the review screen shows about language targeting.
 *
 * AN EMPTY SET IS DESCRIBED, NOT OMITTED. "All languages" is a real and
 * consequential setting, and a review screen that simply has no language row when
 * none is chosen tells the merchant nothing about what will happen.
 */
export function describeLanguageChoice(codes: readonly number[]): string {
  if (codes.length === 0) {
    return (
      "All languages. Your ads can be shown to searchers whichever language their " +
      "Google interface is set to — including people who will not be able to read " +
      "your ad copy. Choose one or more languages to narrow this."
    );
  }
  const names = codes.map((c) => languageName(c) ?? String(c));
  return names.length === 1
    ? `${names[0]} only.`
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}.`;
}
