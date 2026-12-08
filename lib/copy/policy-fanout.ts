// ─────────────────────────────────────────────────────────────────────────────
// RUNNING THE POLICY REVIEW ACROSS AN ARBITRARY NUMBER OF AD GROUPS. **PURE.**
//
// A campaign may have up to `MAX_AD_GROUPS_PER_LAUNCH` (20) ad groups, and each
// one is its own model call. Firing twenty at once would meter twenty requests
// into a per-workspace rate limit sized for a handful and lose most of them to
// a limiter this app set itself — a self-inflicted failure that looks to the
// merchant like the provider being down.
//
// So the fan-out is BOUNDED rather than unbounded. Still parallel, still one
// call per group; what changes is that at most `REVIEW_CONCURRENCY` are in
// flight, which keeps a twenty-group campaign inside the same allowance a
// four-group one uses.
//
// ── ONE GROUP'S FAILURE DOES NOT FAIL THE OTHERS ──
//
// The same rule the cron fan-out follows: count, classify and report. A
// provider hiccup on group three must not discard the four verdicts that did
// come back, because those cost real money and are perfectly usable.
// `Promise.all` — the obvious way to write this — rejects on the first failure
// and abandons the rest, which is exactly the forbidden behaviour.
// ─────────────────────────────────────────────────────────────────────────────

/** How many reviews are in flight at once. See the header. */
export const REVIEW_CONCURRENCY = 4;

export interface ReviewableAsset {
  kind: string;
  linkText?: string | null;
  description1?: string | null;
  description2?: string | null;
  calloutText?: string | null;
  snippetHeader?: string | null;
  snippetValues?: readonly string[] | null;
}

/**
 * The campaign's extensions, as text a copy reviewer can read.
 *
 * The reviewer's prompt is built for an RSA — a list of headlines and a list of
 * descriptions — and an extension is neither. Rather than write a second
 * reviewer with its own prompt, its own parser and its own drift, the assets
 * are FLATTENED into the two slots by length: the short labels a merchant sees
 * as links and callouts go in the headline slot, and a sitelink's supporting
 * sentences go in the description slot.
 *
 * The policy rules being applied are the ones that matter here — a fabricated
 * superlative in a callout is exactly as disapprovable as one in a headline —
 * so judging them with the same reviewer is the point rather than a compromise.
 * What it deliberately does NOT do is check lengths: those are Google's asset
 * limits, already enforced when each asset was saved.
 */
export function flattenCampaignAssets(assets: readonly ReviewableAsset[]): {
  headlines: string[];
  descriptions: string[];
} {
  const headlines: string[] = [];
  const descriptions: string[] = [];

  for (const asset of assets) {
    if (asset.linkText?.trim()) headlines.push(asset.linkText.trim());
    if (asset.calloutText?.trim()) headlines.push(asset.calloutText.trim());
    if (asset.snippetHeader?.trim()) {
      const values = (asset.snippetValues ?? []).map((value) => value.trim()).filter(Boolean);
      headlines.push(
        values.length > 0 ? `${asset.snippetHeader.trim()}: ${values.join(", ")}` : asset.snippetHeader.trim(),
      );
    }
    if (asset.description1?.trim()) descriptions.push(asset.description1.trim());
    if (asset.description2?.trim()) descriptions.push(asset.description2.trim());
  }

  return { headlines, descriptions };
}

/** The three extension kinds, as the flattened slots trace back to them. */
export type AssetSlotKind = "sitelink" | "callout" | "structured_snippet";

/**
 * WHICH EXTENSION EACH FLATTENED SLOT CAME FROM.
 *
 * `flattenCampaignAssets` throws away the one thing a merchant needs to act on
 * a finding: whether slot 6 was a sitelink, a callout or a snippet. The
 * reviewer then reports "headline 6", and there is nothing in the stored
 * verdict that says where to go and edit it.
 *
 * ── IT MUST WALK THE ASSETS IN THE SAME ORDER, AND THAT IS THE RISK ──
 *
 * This is a SECOND function over the same list, so the two can drift — and if
 * they do, every label is confidently wrong. They are deliberately adjacent in
 * this file, in the same order, with the same guards, so a change to one is
 * made with the other on screen. The alternative, threading the kind through
 * the flattening itself, would change a function the review path depends on.
 *
 * ── IT IS ONLY VALID FOR THE ASSET SET THAT WAS REVIEWED ──
 *
 * The indices in a stored verdict address the list as it stood when the review
 * ran. Hand this the CURRENT assets against an older verdict and slot 6 may be
 * a different extension entirely. The caller must only use it when the stored
 * fingerprint still matches — `assetReviewFreshness(...) === "current"` — which
 * is exactly the check that already exists for this.
 */
export function campaignAssetSlots(assets: readonly ReviewableAsset[]): {
  headlines: AssetSlotKind[];
  descriptions: AssetSlotKind[];
} {
  const headlines: AssetSlotKind[] = [];
  const descriptions: AssetSlotKind[] = [];

  for (const asset of assets) {
    if (asset.linkText?.trim()) headlines.push("sitelink");
    if (asset.calloutText?.trim()) headlines.push("callout");
    if (asset.snippetHeader?.trim()) headlines.push("structured_snippet");
    if (asset.description1?.trim()) descriptions.push("sitelink");
    if (asset.description2?.trim()) descriptions.push("sitelink");
  }

  return { headlines, descriptions };
}

export interface FanOutOutcome<T> {
  /** Every task that produced a result, in the order the tasks were given. */
  results: (T | null)[];
  /** How many tasks produced a result. */
  completed: number;
  /** How many did not. Never silently zero — the caller reports it. */
  failed: number;
}

/**
 * Run `task` over every item, at most `limit` at a time, never rejecting.
 *
 * A task that throws or returns null counts as failed and leaves `null` at its
 * index, so a caller can always line results up against the inputs.
 */
export async function boundedFanOut<I, T>(
  items: readonly I[],
  task: (item: I, index: number) => Promise<T | null>,
  limit: number = REVIEW_CONCURRENCY,
): Promise<FanOutOutcome<T>> {
  const results: (T | null)[] = new Array(items.length).fill(null);
  let completed = 0;
  let failed = 0;
  let next = 0;

  const worker = async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      try {
        const value = await task(items[index], index);
        results[index] = value;
        if (value === null) failed += 1;
        else completed += 1;
      } catch {
        // SWALLOWED DELIBERATELY, and counted. The task itself is responsible
        // for turning a provider refusal into a reported reason; an exception
        // reaching here is a bug in that task, and losing the OTHER groups'
        // verdicts to it would make one bug cost a whole campaign's review.
        results[index] = null;
        failed += 1;
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker()),
  );

  return { results, completed, failed };
}
