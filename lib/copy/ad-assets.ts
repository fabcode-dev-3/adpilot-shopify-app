import type { AdAssetKind } from "../domain/vocabulary";
import { charLength, collapseWhitespace, truncateChars } from "./rsa";

// ─────────────────────────────────────────────────────────────────────────────
// AD EXTENSIONS — sitelinks, callouts and structured snippets. **PURE.**
//
// Google calls all three "assets" and attaches them with a `campaignAsset`
// carrying a `fieldType`, so they share a transport. They do NOT share a shape,
// and this module keeps the shapes apart:
//
//   sitelink            link text (25) + up to two descriptions (35 each) + URL
//   callout             one string (25)
//   structured snippet  a header from GOOGLE'S OWN CLOSED LIST + 3–10 values (25)
//
// ── WHY THE SNIPPET HEADER LIST IS A CLOSED SET AND NOT FREE TEXT ──
//
// Google publishes a fixed list of snippet headers per language and rejects
// anything else. A merchant typing "Our Services" gets a rejected mutate for the
// WHOLE batch — one bad snippet takes the campaign, the ad groups, the keywords
// and the ads with it. A generated one is worse: a model asked for "a header"
// will happily invent a plausible one. So the header is picked from a list and
// validated again before the mutate.
//
// ── CHARACTER LIMITS ARE CODE POINTS ──
//
// Same rule as `lib/copy/rsa.ts` (decision D38) and for the same reason: Google
// counts a character as a code point, while `"".length` counts UTF-16 units, so
// an emoji counts 2 and Devanagari is mis-measured. Measuring in `.length`
// silently OVER-truncates copy for a merchant advertising in Hindi.
//
// ── AND THE SAME SPLIT BETWEEN VALIDATE AND PREPARE ──
//
// `validateAssets` REFUSES and never edits — it guards merchant-authored text.
// `prepareGenerated` fixes and REPORTS what it fixed, for text this app
// generated. Neither ever invents an asset to reach a minimum: a structured
// snippet needs three values, and padding it with a fourth we made up would put
// a claim in front of a searcher that nobody wrote.
// ─────────────────────────────────────────────────────────────────────────────

export const MAX_SITELINK_TEXT = 25;
export const MAX_SITELINK_DESCRIPTION = 35;
export const MAX_CALLOUT = 25;
export const MAX_SNIPPET_VALUE = 25;

/**
 * How many sitelinks a campaign carries.
 *
 * FOUR, matching `google-adsPilot` and matching what Google's own campaign-level
 * editor offers. This was 8 — the number Google will ACCEPT on a campaign — and
 * the two are different questions. Sitelinks are served in pairs from a set
 * Google chooses, so beyond four the merchant is writing copy that will
 * essentially never appear, and the AI generator would spend a model call and
 * four candidate URLs producing it.
 *
 * Lowering a cap cannot invalidate stored data here: an existing row is never
 * re-validated on read, and `validateAssets` reports "too many" as a problem to
 * fix rather than deleting anything.
 */
export const MAX_SITELINKS = 4;
/** Below this Google will not show sitelinks at all — a real threshold, not taste. */
export const MIN_SITELINKS_TO_SERVE = 4;
export const MAX_CALLOUTS = 10;
export const MIN_CALLOUTS_TO_SERVE = 4;
export const MIN_SNIPPET_VALUES = 3;
export const MAX_SNIPPET_VALUES = 10;
/**
 * How many structured-snippet groups a campaign carries.
 *
 * THREE, matching `google-adsPilot`. Google picks ONE group to show beside an
 * ad, so a fourth group is a header that will not be seen — and every extra
 * group is more of the catalogue's vocabulary spent on headers rather than on
 * values that differ.
 */
export const MAX_SNIPPET_SETS = 3;

/**
 * Google's structured-snippet headers (English).
 *
 * Written out rather than fetched. It is a small, stable, published list, and a
 * live read would put a network call between a merchant and a dropdown — for a
 * value that has not changed in years and whose failure mode, if we got it
 * wrong, is a rejected mutate rather than a wrong campaign.
 */
export const SNIPPET_HEADERS: readonly string[] = [
  "Amenities",
  "Brands",
  "Courses",
  "Degree programs",
  "Destinations",
  "Featured hotels",
  "Insurance coverage",
  "Models",
  "Neighborhoods",
  "Service catalog",
  "Shows",
  "Styles",
  "Types",
];

export function isValidSnippetHeader(header: string | null | undefined): boolean {
  return typeof header === "string" && SNIPPET_HEADERS.includes(header.trim());
}

// ── the shapes, as this app holds them ──────────────────────────────────────

export interface SitelinkAsset {
  kind: "sitelink";
  linkText: string;
  description1?: string | null;
  description2?: string | null;
  /** Validated by `assertPublicHttpUrl` before persist AND before the mutate. */
  finalUrl: string;
}

export interface CalloutAsset {
  kind: "callout";
  calloutText: string;
}

export interface SnippetAsset {
  kind: "structured_snippet";
  snippetHeader: string;
  snippetValues: string[];
}

export type Asset = SitelinkAsset | CalloutAsset | SnippetAsset;

export type AssetProblem =
  | { kind: AdAssetKind; field: string; problem: "empty"; index: number }
  | { kind: AdAssetKind; field: string; problem: "too_long"; index: number; length: number; max: number }
  | { kind: "sitelink"; field: "description"; problem: "orphan_description"; index: number }
  | { kind: "structured_snippet"; field: "header"; problem: "unknown_header"; index: number; header: string }
  | { kind: "structured_snippet"; field: "values"; problem: "too_few"; index: number; count: number; min: number }
  | { kind: AdAssetKind; field: "set"; problem: "too_many"; count: number; max: number };

/**
 * The sentence a merchant reads for a problem.
 *
 * One wording, imported by both the form and the refused launch, so the sentence
 * shown while editing and the sentence given when a launch is refused are the
 * same string — the rule `describeProblem` in `rsa.ts` already establishes.
 */
export function describeAssetProblem(problem: AssetProblem): string {
  switch (problem.problem) {
    case "empty":
      return `A ${label(problem.kind)}'s ${problem.field} cannot be blank.`;
    case "too_long":
      return (
        `This ${label(problem.kind)}'s ${problem.field} is ${problem.length} characters and ` +
        `Google's limit is ${problem.max}. Counted the way Google counts it, in characters ` +
        "rather than bytes."
      );
    case "orphan_description":
      return (
        "A sitelink's second description cannot be filled in while the first is blank — " +
        "Google shows them in order, so it would show nothing."
      );
    case "unknown_header":
      return (
        `"${problem.header}" is not one of Google's structured snippet headers, and Google ` +
        `rejects the whole ad when it is not. Pick one of: ${SNIPPET_HEADERS.join(", ")}.`
      );
    case "too_few":
      return (
        `A structured snippet needs at least ${problem.min} values and this one has ` +
        `${problem.count}. Nothing is added to make up the difference — a value we invented ` +
        "would be a claim in front of a searcher that nobody wrote."
      );
    case "too_many":
      return `Google accepts at most ${problem.max} ${label(problem.kind)}s on a campaign, and this has ${problem.count}.`;
  }
}

function label(kind: AdAssetKind): string {
  switch (kind) {
    case "sitelink":
      return "sitelink";
    case "callout":
      return "callout";
    case "structured_snippet":
      return "structured snippet";
  }
}

/**
 * Validates merchant-approved assets. REFUSES, never edits.
 *
 * Returns every problem rather than the first, so a form shows all of them at
 * once and a merchant fixes them in one pass instead of discovering them one
 * rejected save at a time.
 */
export function validateAssets(assets: readonly Asset[]): AssetProblem[] {
  const problems: AssetProblem[] = [];

  const counts = { sitelink: 0, callout: 0, structured_snippet: 0 };

  assets.forEach((asset, index) => {
    counts[asset.kind] += 1;

    if (asset.kind === "sitelink") {
      check(problems, "sitelink", "link text", asset.linkText, MAX_SITELINK_TEXT, index);
      const first = (asset.description1 ?? "").trim();
      const second = (asset.description2 ?? "").trim();
      if (first) {
        check(problems, "sitelink", "first description", first, MAX_SITELINK_DESCRIPTION, index);
      }
      if (second) {
        check(problems, "sitelink", "second description", second, MAX_SITELINK_DESCRIPTION, index);
        if (!first) {
          problems.push({
            kind: "sitelink",
            field: "description",
            problem: "orphan_description",
            index,
          });
        }
      }
      // The URL is NOT validated here. `assertPublicHttpUrl` is the one
      // implementation of "is this a URL we may fetch and send", it needs to
      // reject private hosts and redirects, and a second opinion in this pure
      // module would be a weaker copy of it that some caller would trust.
      if (!asset.finalUrl.trim()) {
        problems.push({ kind: "sitelink", field: "URL", problem: "empty", index });
      }
      return;
    }

    if (asset.kind === "callout") {
      check(problems, "callout", "text", asset.calloutText, MAX_CALLOUT, index);
      return;
    }

    if (!isValidSnippetHeader(asset.snippetHeader)) {
      problems.push({
        kind: "structured_snippet",
        field: "header",
        problem: "unknown_header",
        index,
        header: asset.snippetHeader,
      });
    }
    const values = asset.snippetValues.filter((value) => value.trim().length > 0);
    if (values.length < MIN_SNIPPET_VALUES) {
      problems.push({
        kind: "structured_snippet",
        field: "values",
        problem: "too_few",
        index,
        count: values.length,
        min: MIN_SNIPPET_VALUES,
      });
    }
    values.forEach((value) => {
      check(problems, "structured_snippet", "value", value, MAX_SNIPPET_VALUE, index);
    });
  });

  if (counts.sitelink > MAX_SITELINKS) {
    problems.push({ kind: "sitelink", field: "set", problem: "too_many", count: counts.sitelink, max: MAX_SITELINKS });
  }
  if (counts.callout > MAX_CALLOUTS) {
    problems.push({ kind: "callout", field: "set", problem: "too_many", count: counts.callout, max: MAX_CALLOUTS });
  }
  if (counts.structured_snippet > MAX_SNIPPET_SETS) {
    problems.push({
      kind: "structured_snippet",
      field: "set",
      problem: "too_many",
      count: counts.structured_snippet,
      max: MAX_SNIPPET_SETS,
    });
  }

  return problems;
}

function check(
  problems: AssetProblem[],
  kind: AdAssetKind,
  field: string,
  text: string,
  max: number,
  index: number,
): void {
  const trimmed = text.trim();
  if (!trimmed) {
    problems.push({ kind, field, problem: "empty", index });
    return;
  }
  const length = charLength(trimmed);
  if (length > max) {
    problems.push({ kind, field, problem: "too_long", index, length, max });
  }
}

export interface PreparedAssets {
  assets: Asset[];
  /** What was truncated, and from what. REPORTED — never a silent clamp. */
  truncated: { kind: AdAssetKind; field: string; from: string; to: string }[];
  /** Assets dropped entirely, with why. */
  dropped: { kind: AdAssetKind; reason: string }[];
}

/**
 * Prepares GENERATED assets: fixes what can be fixed, drops what cannot, and
 * reports both.
 *
 * The split from `validateAssets` is decision D38's, applied one level out. This
 * app generated these strings, so trimming one to fit is correcting our own
 * output rather than editing a merchant's words — but it is still REPORTED,
 * because a headline the merchant approves should be the headline that runs.
 *
 * NOTHING IS INVENTED. A snippet with two values is dropped, not padded; a
 * sitelink with no URL is dropped, not pointed at the home page.
 */
export function prepareGeneratedAssets(assets: readonly Asset[]): PreparedAssets {
  const out: Asset[] = [];
  const truncated: PreparedAssets["truncated"] = [];
  const dropped: PreparedAssets["dropped"] = [];

  const fit = (kind: AdAssetKind, field: string, text: string, max: number): string => {
    const clean = collapseWhitespace(text);
    if (charLength(clean) <= max) return clean;
    const cut = truncateChars(clean, max);
    truncated.push({ kind, field, from: clean, to: cut });
    return cut;
  };

  for (const asset of assets) {
    if (asset.kind === "sitelink") {
      const linkText = fit("sitelink", "link text", asset.linkText, MAX_SITELINK_TEXT);
      if (!linkText || !asset.finalUrl.trim()) {
        dropped.push({
          kind: "sitelink",
          reason: "A generated sitelink with no link text or no destination was dropped rather than guessed at.",
        });
        continue;
      }
      const first = (asset.description1 ?? "").trim()
        ? fit("sitelink", "first description", asset.description1!, MAX_SITELINK_DESCRIPTION)
        : null;
      // A second description with no first is dropped rather than promoted:
      // promoting it would silently reorder text somebody wrote in an order.
      const second =
        first && (asset.description2 ?? "").trim()
          ? fit("sitelink", "second description", asset.description2!, MAX_SITELINK_DESCRIPTION)
          : null;
      out.push({ kind: "sitelink", linkText, description1: first, description2: second, finalUrl: asset.finalUrl.trim() });
      continue;
    }

    if (asset.kind === "callout") {
      const text = fit("callout", "text", asset.calloutText, MAX_CALLOUT);
      if (!text) {
        dropped.push({ kind: "callout", reason: "An empty generated callout was dropped." });
        continue;
      }
      out.push({ kind: "callout", calloutText: text });
      continue;
    }

    if (!isValidSnippetHeader(asset.snippetHeader)) {
      dropped.push({
        kind: "structured_snippet",
        reason:
          `"${asset.snippetHeader}" is not one of Google's snippet headers, so this snippet was ` +
          "dropped. Google rejects the whole ad rather than just the snippet.",
      });
      continue;
    }
    const values = asset.snippetValues
      .map((value) => fit("structured_snippet", "value", value, MAX_SNIPPET_VALUE))
      .filter((value) => value.length > 0);
    if (values.length < MIN_SNIPPET_VALUES) {
      dropped.push({
        kind: "structured_snippet",
        reason:
          `A "${asset.snippetHeader}" snippet came back with ${values.length} usable values and ` +
          `Google needs ${MIN_SNIPPET_VALUES}. Nothing was added to make it up.`,
      });
      continue;
    }
    out.push({
      kind: "structured_snippet",
      snippetHeader: asset.snippetHeader.trim(),
      snippetValues: values.slice(0, MAX_SNIPPET_VALUES),
    });
  }

  return { assets: out, truncated, dropped };
}

/**
 * Whether there are enough of each kind for Google to actually show them.
 *
 * ADVISORY, and it BLOCKS NOTHING. Three sitelinks is not an error — Google
 * simply will not serve them, which is worth telling a merchant who spent time
 * writing three. Presenting it as a launch failure would be wrong: the campaign
 * is perfectly valid without any extensions at all.
 */
export function assetServingAdvice(assets: readonly Asset[]): string[] {
  const advice: string[] = [];
  const sitelinks = assets.filter((a) => a.kind === "sitelink").length;
  const callouts = assets.filter((a) => a.kind === "callout").length;

  if (sitelinks > 0 && sitelinks < MIN_SITELINKS_TO_SERVE) {
    advice.push(
      `You have ${sitelinks} sitelink${sitelinks === 1 ? "" : "s"}. Google needs at least ` +
        `${MIN_SITELINKS_TO_SERVE} before it shows any of them, so these will not appear yet. ` +
        "The campaign is fine either way.",
    );
  }
  if (callouts > 0 && callouts < MIN_CALLOUTS_TO_SERVE) {
    advice.push(
      `You have ${callouts} callout${callouts === 1 ? "" : "s"}. Google needs at least ` +
        `${MIN_CALLOUTS_TO_SERVE} before it shows any of them.`,
    );
  }
  return advice;
}

/**
 * One asset as the `assetOperation` create payload plus its campaign field type.
 *
 * The `fieldType` is what tells Google what KIND of extension a generic asset is,
 * and it is returned alongside rather than baked in because the asset and the
 * link between it and the campaign are two separate operations in the batch.
 */
export function assetPayload(asset: Asset): {
  asset: Record<string, unknown>;
  fieldType: string;
} {
  switch (asset.kind) {
    case "sitelink":
      return {
        fieldType: "SITELINK",
        asset: {
          sitelinkAsset: {
            linkText: asset.linkText,
            ...(asset.description1 ? { description1: asset.description1 } : {}),
            ...(asset.description2 ? { description2: asset.description2 } : {}),
          },
          finalUrls: [asset.finalUrl],
        },
      };
    case "callout":
      return {
        fieldType: "CALLOUT",
        asset: { calloutAsset: { calloutText: asset.calloutText } },
      };
    case "structured_snippet":
      return {
        fieldType: "STRUCTURED_SNIPPET",
        asset: {
          structuredSnippetAsset: {
            header: asset.snippetHeader,
            values: asset.snippetValues,
          },
        },
      };
  }
}
