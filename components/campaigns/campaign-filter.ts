// Ported unchanged from the SaaS (Phase 7).
// PURE: the search / platform filter on the Campaigns page. Lives in a .ts file so
// it is testable, and is read from the URL so a filtered view can be shared or
// bookmarked and works without any client state.

export type PlatformFilter = "all" | "google" | "meta";

export interface CampaignFilter {
  query: string;
  platform: PlatformFilter;
}

const first = (value: string | string[] | undefined): string =>
  (Array.isArray(value) ? value[0] : value) ?? "";

/** Reads `?q=` and `?platform=` from the page's search params. Anything unknown is "no filter". */
export function readCampaignFilter(
  params: Record<string, string | string[] | undefined>,
): CampaignFilter {
  const platform = first(params.platform);
  return {
    query: first(params.q).trim().slice(0, 100),
    platform: platform === "google" || platform === "meta" ? platform : "all",
  };
}

export const isFiltering = (filter: CampaignFilter): boolean =>
  filter.query.length > 0 || filter.platform !== "all";

/** Case-insensitive substring match on the campaign's name. An empty query matches everything. */
export function matchesName(name: string | null | undefined, query: string): boolean {
  const q = query.trim().toLowerCase();
  return q.length === 0 || (name ?? "").toLowerCase().includes(q);
}

export function platformAllowed(platform: "google" | "meta", filter: CampaignFilter): boolean {
  return filter.platform === "all" || filter.platform === platform;
}

/** Keeps the rows of an allowed platform whose name matches. */
export function filterRows<T extends { name: string | null | undefined; platform: "google" | "meta" }>(
  rows: readonly T[],
  filter: CampaignFilter,
): T[] {
  return rows.filter((row) => platformAllowed(row.platform, filter) && matchesName(row.name, filter.query));
}
