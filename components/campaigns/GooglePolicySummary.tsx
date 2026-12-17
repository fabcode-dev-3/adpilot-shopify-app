"use client";

import { POLICY_STATUS_VIEW } from "./PolicyReviewPanel";
import type { PolicyStatus } from "@/lib/domain/vocabulary";
import type { ReviewFreshness } from "@/lib/copy/copy-fingerprint";

// ─────────────────────────────────────────────────────────────────────────────
// Ported from the SaaS `components/campaigns/GooglePolicySummary.tsx` (Phase 7). Same exports
// (`GooglePolicySummary`, `PolicyReviewEntry`) and props; the card is an `s-section`, each row
// an `s-box`, and the badge tone comes from `POLICY_STATUS_VIEW` (already a Polaris tone).
//
// A LAUNCHED GOOGLE CAMPAIGN'S POLICY REVIEW, AS A SUMMARY.
//
// A CLIENT COMPONENT ONLY BECAUSE `POLICY_STATUS_VIEW` LIVES IN ONE. The labels
// are that map's, not a second copy — two maps is how one screen calls
// `manual_review` "Needs your judgement" and another "Failed".
//
// ── ADPILOT'S REVIEW, NOT GOOGLE'S, AND IT SAYS SO ──
//
// Every verdict here is the stored result of AutoAds AI's own pre-launch review of
// the copy against the business's site. Google's ad review (approved,
// disapproved, limited) is never read back by this app, so none is shown —
// rendering our verdict under Google's name would be inventing provenance.
// ─────────────────────────────────────────────────────────────────────────────

export interface PolicyReviewEntry {
  /** The ad group's name, or null for a campaign-level ad. */
  groupName: string | null;
  status: PolicyStatus;
  freshness: ReviewFreshness;
}

export function GooglePolicySummary({
  adCopyHref,
  entries,
}: {
  adCopyHref: string;
  entries: PolicyReviewEntry[];
}) {
  return (
    <s-section heading="Policy review">
      <s-stack gap="small-300">
        <s-paragraph color="subdued">
          AutoAds AI&apos;s own review of this campaign&apos;s ad copy against your website. Google reviews every ad
          itself after launch — check Google Ads for its approval status, which AutoAds AI does not read back.
        </s-paragraph>
        {entries.length === 0 ? (
          <s-text color="subdued">No ad copy is stored for this campaign, so there is nothing to review.</s-text>
        ) : (
          entries.map((entry, i) => {
            const view = POLICY_STATUS_VIEW[entry.status];
            return (
              <s-box key={entry.groupName ?? i} padding="small-300" border="base" borderRadius="base">
                <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-300">
                  <s-text type="strong">{entry.groupName ?? "Responsive search ad"}</s-text>
                  <s-stack direction="inline" alignItems="center" gap="small-200">
                    {entry.freshness === "stale" ? (
                      <s-text tone="warning">Copy changed since this review</s-text>
                    ) : null}
                    <s-badge tone={view.tone}>{view.label}</s-badge>
                  </s-stack>
                </s-stack>
              </s-box>
            );
          })
        )}
        <s-box>
          <s-button href={adCopyHref}>Open ad copy review</s-button>
        </s-box>
      </s-stack>
    </s-section>
  );
}
