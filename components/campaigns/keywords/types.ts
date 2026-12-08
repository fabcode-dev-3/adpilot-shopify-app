import type {
  KeywordFunnelStage,
  KeywordMatchType,
  KeywordPriority,
  KeywordVerdict,
} from "@/lib/domain/vocabulary";

// Ported unchanged from ../adpilot-saas/components/campaigns/keywords/types.ts (Phase 7).

/**
 * A keyword row as the Keywords step holds it.
 *
 * Every analysis field is NULLABLE and every one of them means "not measured"
 * when null — never zero, never "Unknown". The shape mirrors the stored model
 * rather than flattening it, so nothing has to be re-derived on the way in.
 */
export interface KeywordRow {
  _id: string;
  text: string;
  matchType: KeywordMatchType;
  source: string;
  isSeed?: boolean;
  enabled: boolean;

  avgMonthlySearches: number | null;
  competition: string | null;
  competitionIndex: number | null;
  topOfPageBidLowMicros: number | null;
  topOfPageBidHighMicros: number | null;
  trend3m: string | null;
  trendYoy: string | null;

  verdict: KeywordVerdict | null;
  priorityScore: number | null;
  priorityLabel: KeywordPriority | null;
  funnelStage: KeywordFunnelStage | null;
  excludeReason: string | null;
  adGroupName: string | null;
  /** The page this keyword resolved to, when the store matched one. */
  landingPageUrl: string | null;
}

/** The campaign settings the research panel shows and the analyzer reads. */
export interface ResearchSettings {
  budgetDailyMicros: number;
  bidCapMicros: number | null;
  targetCplMicros: number | null;
  aovMicros: number | null;
  targetRoas: number | null;
  targetMarketName: string | null;
  /** The geo target the settings grid edits. */
  locationCode: number | null;
  productCategory: string | null;
  currencyCode: string | null;
  objective: string;
  /** The campaign's own page, shown as the fallback for a group without one. */
  landingPageUrl?: string | null;
  /** What the account has actually delivered, from stored reports. */
  history?: {
    conversions?: number | null;
    measuredConversionRatePct?: number | null;
    measuredCplMicros?: number | null;
  } | null;
}

/**
 * Build a table row from either shape the two sources produce.
 *
 * THERE ARE TWO, AND THAT IS THE WHOLE POINT OF THIS FUNCTION. The server page
 * reads Mongo through the repository and gets `_id`; the API route returns
 * `serializeDocs`, which renames `_id` to `id` — the project's API convention,
 * applied to every route. So the rows this table is seeded with and the rows it
 * re-reads after an edit do NOT have the same key for the identifier.
 *
 * Found in the browser: adding keywords and then ticking "select all" in the
 * same visit posted `{"ids":[null,null]}` and the selection failed with a 400.
 * It only looked correct in testing because a page RELOAD re-seeds from the
 * server page, which does use `_id` — so every path that reloaded first worked,
 * and only the one a merchant actually takes did not.
 *
 * Normalizing in one place is what stops that being re-learned per call site.
 */
export function toKeywordRow(raw: Record<string, unknown>): KeywordRow {
  const id = raw._id ?? raw.id;
  return {
    _id: String(id ?? ""),
    text: String(raw.text ?? ""),
    matchType: raw.matchType as KeywordRow["matchType"],
    source: String(raw.source ?? ""),
    isSeed: raw.isSeed === true,
    enabled: raw.enabled === true,
    avgMonthlySearches: (raw.avgMonthlySearches as number | null) ?? null,
    competition: (raw.competition as string | null) ?? null,
    competitionIndex: (raw.competitionIndex as number | null) ?? null,
    topOfPageBidLowMicros: (raw.topOfPageBidLowMicros as number | null) ?? null,
    topOfPageBidHighMicros: (raw.topOfPageBidHighMicros as number | null) ?? null,
    trend3m: (raw.trend3m as string | null) ?? null,
    trendYoy: (raw.trendYoy as string | null) ?? null,
    verdict: (raw.verdict as KeywordRow["verdict"]) ?? null,
    priorityScore: (raw.priorityScore as number | null) ?? null,
    priorityLabel: (raw.priorityLabel as KeywordRow["priorityLabel"]) ?? null,
    funnelStage: (raw.funnelStage as KeywordRow["funnelStage"]) ?? null,
    excludeReason: (raw.excludeReason as string | null) ?? null,
    adGroupName: (raw.adGroupName as string | null) ?? null,
    landingPageUrl: (raw.landingPageUrl as string | null) ?? null,
  };
}
