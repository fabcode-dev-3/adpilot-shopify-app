// ─────────────────────────────────────────────────────────────────────────────
// "IS THIS VERDICT STILL ABOUT THIS COPY?" **PURE.**
//
// A stored policy verdict describes the text that was reviewed. Edit a headline
// and the verdict is still there, still green, and no longer true — and nothing
// in the document says so, because a save has no reason to know a review ever
// happened. The fix is not to clear the verdict on every save (which destroys
// the evidence of what was checked) but to record WHAT WAS REVIEWED and compare.
//
// So a review stores the fingerprint of the copy it judged, and a reader
// fingerprints the copy as it stands now. Equal means the verdict still
// describes the text. Different means it does not, and that is knowable rather
// than guessed.
//
// ── WHY FNV-1a AND NOT `node:crypto` ──
//
// This has to be importable from a `"use client"` component, so the badge that
// says "out of date" is computed from the same function the server uses rather
// than from a second rule that can drift. `node:crypto` is not available there.
// Nothing here is a security boundary: the input is our own text and the only
// question is whether two strings differ, so a collision costs a stale badge —
// not an authorization.
//
// ── WHAT COUNTS AS A CHANGE, AND WHAT DOES NOT ──
//
// ORDER IS PART OF THE IDENTITY: Google assembles an RSA from the assets in the
// order given, and moving headline 12 to position 1 is a real change to the ad.
// CASE AND WHITESPACE ARE NOT: they are normalised away, because "Free Shipping"
// becoming "Free  shipping" is a typo fix nobody needs re-reviewed, and a
// reviewer asked to look again at it learns to stop looking.
//
// The length is appended to the digest. A 32-bit hash collides about once in
// four billion; pinning the length too makes a collision need both — which
// costs nothing and removes the one failure mode that would silently pass a
// stale review as current.
// ─────────────────────────────────────────────────────────────────────────────

/** Separates lines within one field. Not a character ad copy can contain. */
const LINE = "";
/** Separates the headline block from the description block. */
const FIELD = "";

/** Case and whitespace are noise; everything else is the text. */
function normalizeLine(line: string): string {
  return line.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Length-prefixed, so the separator cannot be forged.
 *
 * Without this, two headlines `["a", "b"]` and one headline containing the
 * joiner `["ab"]` produce the identical string and therefore the identical
 * fingerprint — so an edit between those two shapes would read as "no change"
 * and a stale review would show as current. A control character is not text any
 * merchant means to type and Google's SYMBOLS policy would refuse it, but
 * "the validator upstream probably catches it" is not a reason for this
 * function to be forgeable.
 */
function encodeLines(lines: readonly string[]): string {
  return lines
    .map(normalizeLine)
    .map((line) => `${line.length}:${line}`)
    .join(LINE);
}

/**
 * FNV-1a, 32-bit, over UTF-16 code units.
 *
 * `>>> 0` after the multiply keeps it unsigned — without it JavaScript's signed
 * 32-bit coercion makes the value negative half the time and `toString(16)`
 * emits a leading "-", which still compares correctly but reads like a bug.
 */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * The identity of one ad's text: digest plus normalised length.
 *
 * Deterministic and dependency-free, so the same copy fingerprints identically
 * on the server, in the browser and in a test.
 */
export function adCopyFingerprint(
  headlines: readonly string[],
  descriptions: readonly string[],
): string {
  const text = [encodeLines(headlines), encodeLines(descriptions)].join(FIELD);
  return `${fnv1a(text).toString(16)}-${text.length}`;
}

/**
 * The identity of one META ad's creative (Step 6h).
 *
 * The same primitives as `adCopyFingerprint` — same normalisation, same
 * length-prefixing, same digest — rather than a second hash in the Meta layer,
 * so the property that makes a stale review detectable is defined once.
 *
 * FOUR FIELDS, NOT TWO ARRAYS. A Meta ad has one of each, and the CALL TO
 * ACTION is in here on purpose: the button is part of what was reviewed, the
 * reviewer checks it against the copy, and a merchant who switches "Shop now"
 * to "Book now" has changed what the ad asks a reader to do. Leaving it out
 * would let that edit keep a verdict that never saw it.
 *
 * THE IMAGE IS NOT. It is chosen on its own screen and carries its own
 * warnings, and folding it in would mark the written review stale every time
 * somebody swapped a picture — which is how a freshness signal stops being
 * read.
 */
export function metaCreativeFingerprint(creative: {
  primaryText: string;
  headline: string;
  description: string;
  callToAction: string;
}): string {
  const text = [
    encodeLines([creative.primaryText]),
    encodeLines([creative.headline]),
    encodeLines([creative.description]),
    encodeLines([creative.callToAction]),
  ].join(FIELD);
  return `${fnv1a(text).toString(16)}-${text.length}`;
}

/** One extension, as the fingerprint sees it. Shape mirrors `AdAsset`. */
export interface FingerprintableAsset {
  kind: string;
  linkText?: string | null;
  description1?: string | null;
  description2?: string | null;
  /** INCLUDED: a sitelink pointing somewhere else is a different asset. */
  finalUrl?: string | null;
  calloutText?: string | null;
  /** INCLUDED: the header is half of what a structured snippet says. */
  snippetHeader?: string | null;
  snippetValues?: readonly string[] | null;
}

/**
 * The identity of the campaign's extensions.
 *
 * SORTED before hashing, unlike the RSA's. Google shows sitelinks in the order
 * given, so their order is part of the ad — but this fingerprint answers "is
 * the reviewed set still the set?", and an approval toggling one asset off and
 * on again would otherwise read as a change. Ordering churn in a list a
 * merchant reorders freely is not a reason to re-review every callout.
 *
 * The URL and the snippet header are part of the identity: a sitelink whose
 * destination changed is a different sitelink, whatever its label says.
 */
export function assetPolicyFingerprint(assets: readonly FingerprintableAsset[]): string {
  const rows = assets
    .map((asset) =>
      [
        asset.kind,
        asset.linkText ?? "",
        asset.description1 ?? "",
        asset.description2 ?? "",
        asset.finalUrl ?? "",
        asset.calloutText ?? "",
        asset.snippetHeader ?? "",
        (asset.snippetValues ?? []).join(","),
      ]
        .map(normalizeLine)
        .join(""),
    )
    .sort();
  const text = encodeLines(rows);
  return `${fnv1a(text).toString(16)}-${text.length}`;
}

export interface FingerprintableCopy {
  headlines: readonly string[];
  descriptions: readonly string[];
  /** The fingerprint written by the last review. Absent means none has run. */
  reviewFingerprint?: string | null;
}

/**
 * The same three states for the campaign's extensions.
 *
 * Separate from `reviewFreshness` because the two are reviewed by different
 * calls and can legitimately disagree — a merchant who edits a sitelink has
 * stale ASSETS and perfectly current ad copy, and collapsing them would send
 * them re-reviewing fifteen headlines nothing touched.
 */
export function assetReviewFreshness(
  assets: readonly FingerprintableAsset[],
  storedFingerprint: string | null | undefined,
): ReviewFreshness {
  const stored = storedFingerprint?.trim();
  if (!stored) return "unreviewed";
  return stored === assetPolicyFingerprint(assets) ? "current" : "stale";
}

/**
 * `unreviewed` — nothing has judged this copy. It is NOT a finding: per the
 *   standing rule, copy nobody has looked at is not copy that failed.
 * `current`    — the stored verdict describes exactly this text.
 * `stale`      — a verdict exists and the text has changed since.
 *
 * Three values rather than a boolean because the two false cases need different
 * words on screen and, later, potentially different treatment at launch.
 * Collapsing them is how "never checked" comes to read as "checked and fine".
 */
export type ReviewFreshness = "unreviewed" | "current" | "stale";

export function reviewFreshness(copy: FingerprintableCopy): ReviewFreshness {
  const stored = copy.reviewFingerprint?.trim();
  if (!stored) return "unreviewed";
  return stored === adCopyFingerprint(copy.headlines, copy.descriptions) ? "current" : "stale";
}

/** True only when a review exists AND still describes the current text. */
export function isReviewCurrent(copy: FingerprintableCopy): boolean {
  return reviewFreshness(copy) === "current";
}
