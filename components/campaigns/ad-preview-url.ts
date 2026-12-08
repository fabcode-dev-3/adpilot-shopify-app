// ─────────────────────────────────────────────────────────────────────────────
// WHAT A SEARCHER SEES WHERE THE URL GOES. **PURE.**
//
// Split out of `AdPreview.tsx` for the reason `keywords/helpers.ts` is split out
// of its panels: a `.tsx` module cannot be imported by a node test without a
// React runtime, so logic worth asserting does not live in one.
//
// A Google search ad shows the HOSTNAME and, at most, a short path — never the
// full URL and never the scheme. Getting this wrong makes the preview a picture
// of an ad nobody will see.
// ─────────────────────────────────────────────────────────────────────────────

/** The placeholder shown before a workspace has a website on file. */
export const PLACEHOLDER_HOST = "your-website.com";

/**
 * The hostname a searcher sees, `www.` removed.
 *
 * Falls back to a best-effort strip rather than throwing: this feeds a preview,
 * and a half-typed URL in a settings field must not blank the whole card.
 */
export function displayHost(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return PLACEHOLDER_HOST;
  try {
    return new URL(trimmed).hostname.replace(/^www\./, "") || PLACEHOLDER_HOST;
  } catch {
    const host = trimmed
      .replace(/^https?:\/\//i, "")
      .replace(/^www\./i, "")
      .split("/")[0]
      .trim();
    return host || PLACEHOLDER_HOST;
  }
}

/**
 * The path shown beside the host, or "" when there is nothing worth showing.
 *
 * A trailing slash and a bare "/" are both nothing: rendering them puts a stray
 * mark in the preview that no real ad displays.
 */
export function displayPath(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  try {
    const path = new URL(trimmed).pathname.replace(/\/+$/, "");
    return path && path !== "/" ? path : "";
  } catch {
    return "";
  }
}
