import { sameSite } from "./sitelink-candidates";
import { validateAssets, type Asset, type AssetProblem } from "./ad-assets";

// ─────────────────────────────────────────────────────────────────────────────
// TURNING A STORED OR SUBMITTED ASSET ROW INTO THE VALIDATED UNION. **PURE.**
//
// `ad-assets.ts` validates a typed `Asset`. A row — off the wire or out of
// Mongo — is a flat bag where every field is optional, because the three kinds
// share one collection. This is the ONE place that narrows one into the other,
// so a route, the launch builder and the editor cannot each invent their own
// rules for "is this sitelink row complete".
//
// A row that cannot make a valid asset becomes NULL, never a partial one. The
// launch builder already follows that rule (`toPlanAsset`); this states it once
// for everyone else.
// ─────────────────────────────────────────────────────────────────────────────

export interface AssetRow {
  kind: string;
  linkText?: string | null;
  description1?: string | null;
  description2?: string | null;
  finalUrl?: string | null;
  calloutText?: string | null;
  snippetHeader?: string | null;
  snippetValues?: readonly string[] | null;
}

/** The typed asset this row describes, or null when it cannot make one. */
export function toAssetUnion(row: AssetRow): Asset | null {
  if (row.kind === "sitelink") {
    if (!row.linkText?.trim() || !row.finalUrl?.trim()) return null;
    return {
      kind: "sitelink",
      linkText: row.linkText.trim(),
      description1: row.description1?.trim() || null,
      description2: row.description2?.trim() || null,
      finalUrl: row.finalUrl.trim(),
    };
  }
  if (row.kind === "callout") {
    if (!row.calloutText?.trim()) return null;
    return { kind: "callout", calloutText: row.calloutText.trim() };
  }
  if (row.kind === "structured_snippet") {
    const values = (row.snippetValues ?? []).map((value) => value.trim()).filter(Boolean);
    if (!row.snippetHeader?.trim() || values.length === 0) return null;
    return { kind: "structured_snippet", snippetHeader: row.snippetHeader.trim(), snippetValues: values };
  }
  return null;
}

/**
 * Every problem with ONE submitted row.
 *
 * A row too incomplete to narrow is reported as an empty required field rather
 * than silently accepted — `validateAssets` can only judge an asset it can see,
 * so "cannot be narrowed" has to be its own answer.
 */
export function assetProblemsForRow(row: AssetRow): AssetProblem[] {
  const asset = toAssetUnion(row);
  if (!asset) {
    if (row.kind === "sitelink") {
      return [
        { kind: "sitelink", field: !row.linkText?.trim() ? "link text" : "URL", problem: "empty", index: 0 },
      ];
    }
    if (row.kind === "callout") {
      return [{ kind: "callout", field: "text", problem: "empty", index: 0 }];
    }
    return [
      {
        kind: "structured_snippet",
        field: "values",
        problem: "too_few",
        index: 0,
        count: (row.snippetValues ?? []).filter((v) => v.trim()).length,
        min: 3,
      },
    ];
  }
  return validateAssets([asset]);
}

/**
 * The reason a sitelink URL is refused, or null when it is acceptable.
 *
 * SHAPE AND SITE ONLY. `assertPublicHttpUrl` is the one implementation of "is
 * this a URL we may fetch", it does DNS and rejects private hosts, and a second
 * opinion here would be a weaker copy of it that some caller would trust. What
 * this adds is the question that guard does not answer: is the destination on
 * the advertiser's own site, which Google requires and rejects the asset over.
 */
export function sameSiteOrProblem(url: string, storeUrl: string | null): string | null {
  const trimmed = url.trim();
  if (!trimmed) return "A sitelink needs a destination.";

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return `"${trimmed}" is not a valid URL. Include the https:// prefix.`;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "A sitelink must be an http or https URL.";
  }
  if (!storeUrl) {
    // Nothing to compare against is NOT a reason to refuse. A workspace whose
    // site has not been crawled would otherwise be unable to add a sitelink at
    // all, and the launch path validates the URL again before it is sent.
    return null;
  }
  if (!sameSite(trimmed, storeUrl)) {
    return (
      `Google only accepts a sitelink on the advertiser's own site, and "${trimmed}" is not on ` +
      `${storeUrl}. A sitelink pointing elsewhere is rejected along with the whole ad.`
    );
  }
  return null;
}
