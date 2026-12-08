"use client";

import { charLength, MAX_DESCRIPTION_CHARS, MAX_HEADLINE_CHARS } from "@/lib/copy/rsa";
import { displayHost, displayPath } from "./ad-preview-url";

// ─────────────────────────────────────────────────────────────────────────────
// Ported from the SaaS `components/campaigns/AdPreview.tsx` (Phase 7). Same props, same
// selection of lines and the same wording; only the markup is redrawn as a Polaris ad mockup
// (CLAUDE.md §9: `s-box` + `s-text`, no hand-styled HTML).
//
// HOW THIS AD WILL LOOK ON GOOGLE.
//
// ── WHY A PREVIEW IS WORTH BUILDING AT ALL ──
//
// A Responsive Search Ad is not written the way it is shown. The merchant types
// fifteen headlines and four descriptions; Google assembles THREE headlines and
// TWO descriptions per impression and picks which. Without a preview, someone
// writing "Shop Now" fifteen times has no way to see that their ad reads as
// "Shop Now | Shop Now | Shop Now" — which is the single most common thing that
// makes an otherwise valid ad set perform badly.
//
// ── IT IS A PREVIEW, NOT A PROMISE, AND IT SAYS SO ──
//
// Google chooses the combination per auction, per device, and may pin, reorder
// or drop assets. This shows ONE plausible combination — the first three and the
// first two — and labels it as an example. Presenting it as "what your ad will
// look like" would be a claim this app cannot make, and the kind of confident
// guess the rest of this codebase refuses.
//
// PURE PRESENTATION. It takes the text on screen, holds no state of its own and
// makes no request, so it cannot disagree with the editor beside it.
// ─────────────────────────────────────────────────────────────────────────────

/** How many of each Google actually assembles into one rendered ad. */
const SHOWN_HEADLINES = 3;
const SHOWN_DESCRIPTIONS = 2;

export function AdPreview({
  headlines,
  descriptions,
  websiteUrl,
  landingPageUrl,
}: {
  headlines: string[];
  descriptions: string[];
  websiteUrl: string | null;
  landingPageUrl?: string | null;
}) {
  // Only lines that would actually be sent, and only ones Google would accept —
  // a preview that rendered an over-long headline would show the merchant
  // something that cannot run.
  const usableHeadlines = headlines
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && charLength(line) <= MAX_HEADLINE_CHARS);
  const usableDescriptions = descriptions
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && charLength(line) <= MAX_DESCRIPTION_CHARS);

  const shownHeadlines = usableHeadlines.slice(0, SHOWN_HEADLINES);
  const shownDescriptions = usableDescriptions.slice(0, SHOWN_DESCRIPTIONS);
  const host = displayHost(landingPageUrl || websiteUrl);
  const path = displayPath(landingPageUrl);

  const empty = shownHeadlines.length === 0 && shownDescriptions.length === 0;

  return (
    <s-stack gap="small-300">
      <s-stack direction="inline" justifyContent="space-between" gap="small-300" alignItems="baseline">
        <s-text type="strong">Preview</s-text>
        <s-text color="subdued">One possible combination</s-text>
      </s-stack>

      <s-box padding="base" border="base" borderRadius="base" background="subdued">
        {empty ? (
          <s-text color="subdued">Your ad will appear here as you write it.</s-text>
        ) : (
          <s-stack gap="small-200">
            {/* The "Sponsored" label and the bare hostname are how a search ad
                actually renders — the full URL is never shown to a searcher. */}
            <s-text type="strong">Sponsored</s-text>
            <s-text>
              {host}
              {path ? <s-text color="subdued">{path}</s-text> : null}
            </s-text>

            <s-heading>
              {shownHeadlines.length > 0 ? (
                shownHeadlines.join("  |  ")
              ) : (
                <s-text color="subdued">Your headlines appear here</s-text>
              )}
            </s-heading>

            <s-paragraph>
              {shownDescriptions.length > 0 ? (
                shownDescriptions.join(" ")
              ) : (
                <s-text color="subdued">Your descriptions appear here</s-text>
              )}
            </s-paragraph>
          </s-stack>
        )}
      </s-box>

      <s-paragraph color="subdued">
        Google assembles {SHOWN_HEADLINES} of your headlines and {SHOWN_DESCRIPTIONS} of your
        descriptions for each search, and chooses the combination itself. This is an example, not
        what every searcher will see — which is why each line has to stand on its own.
      </s-paragraph>
    </s-stack>
  );
}
