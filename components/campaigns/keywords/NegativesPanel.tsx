"use client";

import { useState } from "react";
import { matchTypeLabel } from "./helpers";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/keywords/
// NegativesPanel.tsx. Same props, same split, same copy. Changed only where the
// conversion forces it: the toggle is an `s-button` (chevron icon) instead of a raw
// button with lucide icons, rows are `s-box`es, badges are `s-badge`.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// NEGATIVE KEYWORDS — a port of the reference's panel.
//
// SPLIT BY LEVEL, because the two are different criteria in Google and a merchant
// reviewing them is deciding different things. A campaign-level negative blocks
// the whole campaign; an ad-group-level one blocks a single group and is usually
// there to stop two groups competing for the same query. Listing them together
// reads as one list with a column nobody checks.
//
// ── THE REASON TRAVELS WITH EVERY ROW ──
//
// A generated negative is the model's proposal, and a merchant who cannot see
// why cannot disagree with it. That matters more here than on the positive side:
// a wrong negative is SILENT — the keyword it blocks still exists, still reads
// as enabled, and simply never serves.
// ─────────────────────────────────────────────────────────────────────────────

export interface NegativeRow {
  _id: string;
  text: string;
  matchType: string;
  level: "campaign" | "ad_group";
  adGroupName?: string | null;
  source: string;
  reason?: string | null;
}

/**
 * NORMALISED, not cast. The server page seeds `_id`, but the negatives API goes through
 * `serializeDoc`, which returns `id`. Casting the API reply left every row's `_id` undefined
 * after a reload, so React warned "Each child in a list should have a unique key" and the
 * rows could not be told apart. Same defect as `toKeywordRow`; the row is rebuilt so the
 * `_id` is always present, from either shape.
 */
export function toNegativeRow(raw: Record<string, unknown>): NegativeRow {
  const id = raw._id ?? raw.id;
  return {
    _id: String(id ?? ""),
    text: String(raw.text ?? ""),
    matchType: String(raw.matchType ?? ""),
    level: raw.level === "campaign" ? "campaign" : "ad_group",
    adGroupName: typeof raw.adGroupName === "string" ? raw.adGroupName : null,
    source: String(raw.source ?? ""),
    reason: typeof raw.reason === "string" ? raw.reason : null,
  };
}

export function NegativesPanel({ negatives }: { negatives: NegativeRow[] }) {
  const [open, setOpen] = useState(false);

  // Nothing to review yet — the panel does not announce its own emptiness.
  if (negatives.length === 0) return null;

  const campaignLevel = negatives.filter((n) => n.level === "campaign");
  const adGroupLevel = negatives.filter((n) => n.level !== "campaign");

  return (
    <s-box padding="base" border="base" borderRadius="base">
      <s-stack gap="base">
        <s-box>
          <s-button
            variant="tertiary"
            icon={open ? "chevron-down" : "chevron-right"}
            onClick={() => setOpen((v) => !v)}
          >
            {`Negative Keywords (${negatives.length})`}
          </s-button>
        </s-box>

        {open ? (
          <s-stack gap="base">
            <NegativeGroup title="Campaign-level" rows={campaignLevel} />
            <NegativeGroup title="Ad Group-level" rows={adGroupLevel} showGroup />
          </s-stack>
        ) : null}
      </s-stack>
    </s-box>
  );
}

function NegativeGroup({
  title,
  rows,
  showGroup,
}: {
  title: string;
  rows: NegativeRow[];
  showGroup?: boolean;
}) {
  if (rows.length === 0) return null;
  return (
    <s-stack gap="small-200">
      <s-text color="subdued" type="strong">
        {`${title} (${rows.length})`}
      </s-text>
      <s-stack gap="small-300">
        {rows.map((negative) => (
          <s-box key={negative._id} padding="small" background="subdued" borderRadius="base">
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-text type="strong">{negative.text}</s-text>
              <s-badge tone="neutral">{matchTypeLabel(negative.matchType)}</s-badge>
              {showGroup && negative.adGroupName ? (
                <s-text color="subdued">{negative.adGroupName}</s-text>
              ) : null}
              {/* Stated, never inferred: a negative the merchant typed is not the
                  model's proposal and must not read as one. */}
              <s-badge tone={negative.source === "manual" ? "neutral" : "info"}>
                {negative.source === "manual" ? "Yours" : "Suggested"}
              </s-badge>
              {negative.reason ? <s-text color="subdued">{negative.reason}</s-text> : null}
            </s-stack>
          </s-box>
        ))}
      </s-stack>
    </s-stack>
  );
}
