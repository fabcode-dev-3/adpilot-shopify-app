"use client";

import { useState } from "react";
import {
  AD_GROUP_PRIORITIES,
  selectedAdGroupCount,
  summarizeAdGroups,
} from "@/lib/keywords/ad-group-summary";
import type { KeywordRow } from "./types";
import {
  formatBid,
  funnelLabel,
  polarisBadgeTone,
  priorityLabel,
  priorityTone,
  verdictLabel,
  verdictTone,
} from "./helpers";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/keywords/
// AdGroupsPanel.tsx. Same props, exports, state, counts and copy. Changed only where the
// conversion forces it: the lucide check-square "buttons" are `s-checkbox`es (same
// accessible labels; a busy row shows an `s-spinner` instead), the expander is an
// `s-button` with a chevron icon, the landing page is an `s-link` (still OUTSIDE the
// expand control), and the SaaS's line-through on an excluded / unticked keyword is a
// critical / subdued text colour, because Polaris has no strike-through.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// AD GROUPS — a port of the reference's panel, not a new design.
//
// The grouping KEY is the classifier's own `adGroupName`, assigned during
// analysis in the same call that assigns the verdict and the score. Bucketing
// rows by that field is not a second taxonomy: it is displaying the one the
// server already decided, which is what the launch builds from.
//
// ── WHY THE COUNTS ARE "N INCLUDED, N REVIEW" AND NOT "N KEYWORDS" ──
//
// A group's size is not what a merchant is deciding. What is in the campaign and
// what is being held back are two different numbers, and a single total hides
// the one they act on. `included` counts `enabled` — the field the launch reads —
// so the number here and the set that ships cannot disagree.
//
// ── THE LANDING PAGE IS IN THE ALWAYS-VISIBLE ROW ──
//
// Straight from the reference, with its reason: it is the one thing on this card
// a merchant wants to click and check, and hiding it behind the expander meant a
// wrong URL could sit unnoticed on every group but the one opened.
// ─────────────────────────────────────────────────────────────────────────────

/** Which page an ad group's ad actually opens, and why. */
export type AdGroupUrlSource = "landing_page" | "group" | "campaign";

/**
 * Why the ad opens where it does. Stated beside the URL rather than in a
 * tooltip: a merchant whose ad group falls back to a campaign-wide page needs to
 * see that, and a reason you have to hover for is one most people never read.
 */
const FINAL_URL_NOTE: Record<AdGroupUrlSource, string> = {
  landing_page: "your campaign's Landing Page URL — it overrides every ad group's own page",
  group: "this ad group's own page, matched from your store",
  campaign: "the campaign default — no page on your store matched this ad group's theme",
};

export { UNGROUPED } from "@/lib/keywords/ad-group-summary";

export function AdGroupsPanel({
  rows,
  campaignLandingPage,
  busyIds,
  disabled,
  onToggleGroup,
  onToggleKeyword,
}: {
  rows: KeywordRow[];
  campaignLandingPage: string | null;
  busyIds: ReadonlySet<string>;
  disabled: boolean;
  onToggleGroup: (ids: string[], enabled: boolean) => void;
  onToggleKeyword: (row: KeywordRow, enabled: boolean) => void;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const toggleExpand = (name: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  // THE GROUPS ARE WHATEVER THE CLASSIFICATION PRODUCED. Bucketing, counting
  // and the selected tally all come from one pure function, so this component
  // renders and decides nothing — and the number of cards is never a constant.
  const groups = summarizeAdGroups(rows);
  if (groups.length === 0) return null;

  const selectedGroupCount = selectedAdGroupCount(groups);

  return (
    <s-box padding="base" border="base" borderRadius="base">
      <s-stack gap="base">
        <s-stack direction="inline" gap="small-200" alignItems="center" justifyContent="space-between">
          <s-stack direction="inline" gap="small-300" alignItems="center">
            <s-icon type="layout-columns-3" />
            <s-heading>Ad Groups</s-heading>
          </s-stack>
          <s-text color="subdued">
            {`${selectedGroupCount} of ${groups.length} selected for campaign`}
          </s-text>
        </s-stack>

        <s-stack gap="small-200">
          {groups.map((group) => {
            const { name, keywords: kws } = group;
            const isOpen = expanded.has(name);
            const isSelected = group.selected;
            const groupBusy = group.toggleableIds.some((id) => busyIds.has(id));

            // The campaign's own page overrides every group's, so when one is set
            // that is what the ad opens and the note says so.
            const finalUrl =
              campaignLandingPage ?? kws.find((k) => k.landingPageUrl)?.landingPageUrl ?? null;
            const source: AdGroupUrlSource = campaignLandingPage
              ? "landing_page"
              : kws.some((k) => k.landingPageUrl)
                ? "group"
                : "campaign";

            return (
              <s-box key={name} border="base" borderRadius="base">
                <s-box padding="small" background="subdued">
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    {groupBusy ? (
                      <s-spinner size="base" accessibilityLabel={`Saving ${name}`} />
                    ) : (
                      <s-checkbox
                        accessibilityLabel={isSelected ? `Deselect ${name}` : `Select ${name}`}
                        checked={isSelected}
                        disabled={disabled || group.toggleableIds.length === 0}
                        onChange={() => onToggleGroup(group.toggleableIds, !isSelected)}
                      />
                    )}

                    <s-stack gap="small-300">
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        <s-text type="strong">{name}</s-text>
                        {/* The real counts for THIS group. `included` is what is in
                            the campaign, `review` what is held back but still
                            addable, `excluded` the classifier's own refusals — three
                            different decisions, so a single total would hide the one
                            a merchant acts on. Each is omitted when it is zero. */}
                        <s-text color="subdued">
                          {`${group.included} included`}
                          {group.review > 0 ? `, ${group.review} review` : ""}
                          {group.excluded > 0 ? `, ${group.excluded} excluded` : ""}
                        </s-text>
                      </s-stack>

                      {finalUrl ? (
                        <s-text color="subdued">
                          {"Ad opens: "}
                          <s-link href={finalUrl} target="_blank">
                            {finalUrl}
                          </s-link>
                          {` — ${FINAL_URL_NOTE[source]}`}
                        </s-text>
                      ) : null}
                    </s-stack>

                    <s-stack direction="inline" gap="small-300" alignItems="center">
                      {AD_GROUP_PRIORITIES.map((p) => {
                        const count = group.priorityCounts[p];
                        if (!count) return null;
                        return (
                          <s-badge key={p} tone={polarisBadgeTone(priorityTone(p))}>
                            {`${count} ${priorityLabel(p)}`}
                          </s-badge>
                        );
                      })}
                      <s-button
                        variant="tertiary"
                        icon={isOpen ? "chevron-down" : "chevron-right"}
                        accessibilityLabel={isOpen ? `Collapse ${name}` : `Expand ${name}`}
                        onClick={() => toggleExpand(name)}
                      />
                    </s-stack>
                  </s-stack>
                </s-box>

                {isOpen ? (
                  <s-box padding="small">
                    <s-stack gap="small-200">
                      {kws.map((kw) => (
                        <s-stack key={kw._id} gap="small-300">
                          <s-stack direction="inline" gap="small-200" alignItems="center">
                            {/* Add or remove the keyword WITHOUT leaving the group —
                                this is where a merchant reviewing a group's reserve
                                keywords actually is. */}
                            {busyIds.has(kw._id) ? (
                              <s-spinner size="base" accessibilityLabel={`Saving ${kw.text}`} />
                            ) : (
                              <s-checkbox
                                accessibilityLabel={kw.enabled ? `Remove ${kw.text}` : `Add ${kw.text}`}
                                checked={kw.enabled}
                                disabled={disabled}
                                onChange={() => onToggleKeyword(kw, !kw.enabled)}
                              />
                            )}
                            <s-text
                              tone={kw.verdict === "exclude" ? "critical" : undefined}
                              color={!kw.enabled && kw.verdict === "include" ? "subdued" : undefined}
                            >
                              {kw.text}
                            </s-text>
                            <s-badge tone={polarisBadgeTone(verdictTone(kw.verdict))}>
                              {verdictLabel(kw.verdict)}
                            </s-badge>
                            {kw.priorityLabel ? (
                              <s-badge tone={polarisBadgeTone(priorityTone(kw.priorityLabel))}>
                                {priorityLabel(kw.priorityLabel)}
                              </s-badge>
                            ) : null}
                            {kw.funnelStage ? (
                              <s-badge tone="neutral">{funnelLabel(kw.funnelStage)}</s-badge>
                            ) : null}
                            {kw.topOfPageBidHighMicros != null ? (
                              <s-text color="subdued">{formatBid(kw.topOfPageBidHighMicros)}</s-text>
                            ) : null}
                          </s-stack>
                          {kw.excludeReason ? (
                            <s-text tone={kw.verdict === "review" ? "warning" : "critical"}>
                              {kw.excludeReason}
                            </s-text>
                          ) : null}
                        </s-stack>
                      ))}
                    </s-stack>
                  </s-box>
                ) : null}
              </s-box>
            );
          })}
        </s-stack>
      </s-stack>
    </s-box>
  );
}
