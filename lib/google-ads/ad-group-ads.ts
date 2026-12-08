import type { CampaignType } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// WHICH AD ONE AD GROUP CARRIES. **PURE.**
//
// Extracted from `assembleLaunchPlan` so every branch is reachable without a
// database, a connection or a Google call — the selection is the part that
// decides what a merchant's account actually receives, and it was previously a
// conditional buried in the middle of a function nothing can run in a test.
//
// ── TWO MODELS, NEVER MIXED ──
//
// GROUP-BASED: the campaign has per-ad-group copy, so each group carries its
// own ad and the campaign-level `AdCopy` is not consulted AT ALL. A group with
// no usable copy is reported MISSING rather than quietly given the shared one —
// falling back would be invisible, would succeed, and would put an ad about
// somebody else's theme in front of this group's searches.
//
// LEGACY: the campaign has no per-group copy, so its one `AdCopy` goes to every
// ad group. Unchanged, because that is what every build made before per-group
// copy existed still holds, and rewriting their structure at launch would send
// something other than what the merchant reviewed.
//
// ── "USABLE" MEANS BOTH FIELDS ──
//
// A row with headlines and no descriptions is not a Responsive Search Ad;
// Google refuses it, and the refusal would arrive as a validate-only failure
// naming the ad group in Google's words rather than ours. Checked here so the
// merchant is told which group and what to do.
// ─────────────────────────────────────────────────────────────────────────────

export interface AdGroupCopySource {
  headlines: readonly string[];
  descriptions: readonly string[];
}

export interface AdGroupAdSelection {
  headlines: string[];
  descriptions: string[];
  /** This group needed its own copy and has none usable. */
  missing: boolean;
}

export function selectAdGroupAd(input: {
  campaignType: CampaignType;
  /** The campaign has per-ad-group copy, so every group needs its own. */
  groupBased: boolean;
  /** This group's own row, when it has one. */
  own: AdGroupCopySource | null | undefined;
  /** The campaign-level copy. Read ONLY on the legacy path. */
  campaignCopy: AdGroupCopySource | null | undefined;
}): AdGroupAdSelection {
  // Shopping and Performance Max carry no RSA at all, so there is nothing to
  // select and nothing that can be missing.
  // An App campaign has ONE ad group and ONE app ad, written as the campaign's
  // copy. Per-ad-group copy is a Search concept, so groupBased is ignored.
  if (input.campaignType === "app") {
    return {
      headlines: [...(input.campaignCopy?.headlines ?? [])],
      descriptions: [...(input.campaignCopy?.descriptions ?? [])],
      missing: false,
    };
  }
  if (input.campaignType !== "rsa") {
    return { headlines: [], descriptions: [], missing: false };
  }

  if (input.groupBased) {
    const own = input.own;
    if (!own || own.headlines.length === 0 || own.descriptions.length === 0) {
      return { headlines: [], descriptions: [], missing: true };
    }
    return { headlines: [...own.headlines], descriptions: [...own.descriptions], missing: false };
  }

  return {
    headlines: [...(input.campaignCopy?.headlines ?? [])],
    descriptions: [...(input.campaignCopy?.descriptions ?? [])],
    missing: false,
  };
}
