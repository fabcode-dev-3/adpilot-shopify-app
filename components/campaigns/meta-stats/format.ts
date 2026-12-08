// Ported unchanged from the SaaS `components/campaigns/meta-stats/format.ts` (Phase 8).

import { minorUnitExponent } from "@/lib/meta-ads/budget";
import { formatMicros, formatNumber, formatPercent, NO_VALUE } from "@/components/ui/format";
import type { MetaMetricTile } from "@/lib/meta-ads/stats-view";

// PRESENTATION ONLY — no rule lives here. A `.ts` so it is testable (jiti
// cannot load `.tsx`).

export function formatTileValue(tile: Pick<MetaMetricTile, "value" | "kind">, currency: string | null): string {
  if (tile.value === null) return NO_VALUE;
  switch (tile.kind) {
    case "money":
      return formatMicros(tile.value, currency);
    case "percent":
      return formatPercent(tile.value, 2);
    case "multiple":
      return `${tile.value.toFixed(2)}×`;
    default:
      return formatNumber(tile.value);
  }
}

/** A fixed, unambiguous UTC timestamp — identical on server and browser. */
export function formatUtc(value: string | null): string {
  if (!value) return NO_VALUE;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return NO_VALUE;
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export const LOCAL_STATUS_LABEL: Readonly<Record<string, string>> = {
  enabled: "Active",
  paused: "Paused",
  removed: "Deleted or archived on Meta",
  unknown: "Not confirmed",
};

/**
 * The campaign's name as the merchant saved it. Campaigns launched before the
 * name fix carry a ` [meta <pipelineId>]` suffix on Meta; it is display-stripped
 * here, never rewritten on the account.
 */
export function metaCampaignDisplayName(stored: string): string {
  const stripped = stored.replace(/\s*\[meta [0-9a-f-]{36}\]\s*$/i, "").trim();
  return stripped || stored;
}

/** Minor units → the plain amount a merchant types ("250.00", "1500" for JPY). Null if unconvertible. */
export function minorUnitsToAmount(minorUnits: number, currencyCode: string): string | null {
  try {
    const exponent = minorUnitExponent(currencyCode);
    return (minorUnits / 10 ** exponent).toFixed(exponent);
  } catch {
    return null;
  }
}
