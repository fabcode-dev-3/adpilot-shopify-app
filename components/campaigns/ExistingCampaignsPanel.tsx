"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { formatMicros, formatMinorUnits } from "@/components/ui/format";
import { isFiltering, matchesName, platformAllowed, type CampaignFilter } from "./campaign-filter";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { META_ADS_ENABLED } from "@/lib/ui/features";

// Existing campaigns on the connected ad accounts. READ-ONLY and TRANSIENT:
// each connected platform's list is fetched once when this panel opens (the
// merchant opened the Campaigns page to see them) and again on Refresh, held in
// this component's state and never stored. Only a platform with a chosen ad
// account is read. The server decides what is shown; nothing here changes
// anything on Google or Meta.
//
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/ExistingCampaignsPanel.tsx.
// Same state, cache, handlers and wording. Changed only where the conversion forces it:
//   · S3: no `workspaceId` prop; the route is `/api/campaigns/discover`, rows link to
//     `/app/campaigns/existing/{platform}/{id}`, and the in-memory cache key no longer
//     carries a workspace id (one installation per page, and the cache is per page load).
//   · Markup: Card + Link → `s-box` with an `s-link`, glyphs → `s-icon`, Alert → `s-banner`,
//     the metric `<dl>` → an `s-grid` of label/value stacks.

type Platform = "google" | "meta";
const WINDOWS = [7, 14, 30] as const;

interface Metrics {
  spendMicros: number | null;
  impressions: number | null;
  clicks: number | null;
  ctr: number | null;
  cpcMicros: number | null;
  conversions: number | null;
  costPerConversionMicros: number | null;
  roas: number | null;
}

interface Row {
  id: string;
  name: string;
  status: string;
  managedByAdsPilot: boolean;
  channelType?: string | null;
  objective?: string | null;
  effectiveStatus?: string | null;
  dailyBudgetMicros?: number | null;
  dailyBudgetMinorUnits?: number | null;
  lifetimeBudgetMinorUnits?: number | null;
  /** null = no row in the window — NOT a measured zero. */
  metrics?: Metrics | null;
}

interface Result {
  campaigns: Row[];
  currencyCode: string | null;
  truncated: boolean;
  note: string;
  days: number | null;
  metricsError: string | null;
}

// Module-level, so coming BACK from a campaign page reuses the list instead of
// spending another platform read. Two minutes: long enough to cover navigating
// around, short enough that a status change made elsewhere is not hidden for
// long. Held in memory only (never stored); Refresh always bypasses it.
const CACHE_MS = 2 * 60 * 1000;
const listCache = new Map<string, { at: number; result: Result }>();
const cacheKey = (platform: Platform, days: number) => `${platform}:${days}`;
// The clock lives out here, not in the component, so render stays pure.
const nowMs = () => Date.now();
const utcTime = (ms: number) => new Date(ms).toISOString().slice(11, 16) + " UTC";

const LABEL: Record<Platform, string> = { google: "Google Ads", meta: "Meta" };

function words(value: string | null | undefined): string {
  return value ? value.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase()) : "—";
}

const count = (n: number | null) => (n === null ? "—" : Math.round(n).toLocaleString("en-US"));

function metricItems(platform: Platform, m: Metrics, currency: string | null): [string, string][] {
  return [
    ["Spend", m.spendMicros === null ? "—" : formatMicros(m.spendMicros, currency)],
    ["Impressions", count(m.impressions)],
    ["Clicks", count(m.clicks)],
    ["CTR", m.ctr === null ? "—" : `${(m.ctr * 100).toFixed(2)}%`],
    ["CPC", m.cpcMicros === null ? "—" : formatMicros(m.cpcMicros, currency)],
    [platform === "google" ? "Conversions" : "Purchases", m.conversions === null ? "—" : String(Math.round(m.conversions * 100) / 100)],
    ["Cost / conv.", m.costPerConversionMicros === null ? "—" : formatMicros(m.costPerConversionMicros, currency)],
    ["ROAS", m.roas === null ? "—" : `${m.roas.toFixed(2)}×`],
  ];
}

function budget(platform: Platform, row: Row, currency: string | null): string {
  if (platform === "google") {
    return row.dailyBudgetMicros != null ? `${formatMicros(row.dailyBudgetMicros, currency)}/day` : "—";
  }
  if (row.dailyBudgetMinorUnits != null) return `${formatMinorUnits(row.dailyBudgetMinorUnits, currency)}/day`;
  if (row.lifetimeBudgetMinorUnits != null) return `${formatMinorUnits(row.lifetimeBudgetMinorUnits, currency)} lifetime`;
  return "Set on ad sets";
}

export function ExistingCampaignsPanel({
  googleReady,
  metaReady,
  filter,
}: {
  googleReady: boolean;
  metaReady: boolean;
  /** The Campaigns page search. Narrows what is LISTED; the read itself is unchanged. */
  filter?: CampaignFilter;
}) {
  const [results, setResults] = useState<Partial<Record<Platform, Result>>>({});
  const [errors, setErrors] = useState<Partial<Record<Platform, string>>>({});
  const [loading, setLoading] = useState<Platform | null>(null);
  const [readAt, setReadAt] = useState<Partial<Record<Platform, number>>>({});
  const [days, setDays] = useState<(typeof WINDOWS)[number]>(7);

  async function load(platform: Platform) {
    if (loading) return;
    await fetchPlatform(platform);
  }

  async function fetchPlatform(platform: Platform, force = true) {
    const key = cacheKey(platform, days);
    const hit = listCache.get(key);
    if (!force && hit && nowMs() - hit.at < CACHE_MS) {
      setResults((r) => ({ ...r, [platform]: hit.result }));
      setReadAt((t) => ({ ...t, [platform]: hit.at }));
      return;
    }
    setLoading(platform);
    setErrors((e) => ({ ...e, [platform]: undefined }));
    try {
      const response = await fetch(`/api/campaigns/discover`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ platform, days }),
      });
      const body = (await response.json().catch(() => null)) as (Partial<Result> & { error?: string }) | null;
      if (!response.ok || !body?.campaigns) {
        setErrors((e) => ({ ...e, [platform]: body?.error ?? "Could not read the campaigns." }));
        return;
      }
      const at = nowMs();
      listCache.set(key, { at, result: body as Result });
      setResults((r) => ({ ...r, [platform]: body as Result }));
      setReadAt((t) => ({ ...t, [platform]: at }));
    } catch {
      setErrors((e) => ({ ...e, [platform]: "Could not reach AutoAds AI. Nothing was changed." }));
    } finally {
      setLoading(null);
    }
  }

  // Runs once per mount (the ref also stops React's dev double-invoke from
  // spending two reads). Platforms load one after the other so the single
  // `loading` slot stays truthful.
  // An effect EVENT (React 19.2): it reads the current props and handler without making
  // the effect re-run.
  const loadOnMount = useEffectEvent(async () => {
    if (googleReady) await fetchPlatform("google", false);
    if (metaReady) await fetchPlatform("meta", false);
  });
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void loadOnMount();
  }, []);

  const platforms: { platform: Platform; ready: boolean }[] = [
    { platform: "google", ready: googleReady },
    { platform: "meta", ready: metaReady },
  ];

  return (
    <s-stack gap="base">
      <s-stack direction="inline" gap="small-200" alignItems="center">
        <s-button-group accessibilityLabel="Metrics window">
          {WINDOWS.map((d) => (
            <s-button
              key={d}
              slot="secondary-actions"
              variant={days === d ? "primary" : "secondary"}
              disabled={loading !== null}
              onClick={() => setDays(d)}
            >
              {d}d
            </s-button>
          ))}
        </s-button-group>
        {platforms.map(({ platform, ready }) => (
          <s-button
            key={platform}
            variant="secondary"
            disabled={!ready || loading !== null}
            loading={loading === platform}
            onClick={() => void load(platform)}
          >
            {results[platform] ? `Refresh ${LABEL[platform]}` : `Retry ${LABEL[platform]}`}
          </s-button>
        ))}
      </s-stack>
      {!googleReady && !metaReady ? (
        <s-text color="subdued">
          {META_ADS_ENABLED
            ? "Connect Google Ads or Meta and choose an ad account to see the campaigns already running on it."
            : "Connect Google Ads and choose an ad account to see the campaigns already running on it."}
        </s-text>
      ) : null}

      {platforms.map(({ platform }) => {
        const error = errors[platform];
        const result = results[platform];
        // A platform the filter excludes is not listed at all. Errors still show:
        // an unreadable account is a fact, not a search result.
        const shownRows = result ? result.campaigns.filter((row) => !filter || matchesName(row.name, filter.query)) : [];
        if (filter && !platformAllowed(platform, filter)) return null;
        return (
          <s-stack key={platform} gap="small-300">
            {error ? (
              <s-banner tone="critical" heading={`${LABEL[platform]} could not be read`}>
                <s-paragraph>{error} This is not a finding about the account — nothing was assumed.</s-paragraph>
                <AskAssistantButton />
              </s-banner>
            ) : null}
            {result?.metricsError ? (
              <s-banner tone="warning" heading="The list loaded, but metrics could not be read">
                <s-paragraph>
                  {result.metricsError} No figure is shown for any campaign below, and none was assumed.
                </s-paragraph>
                <AskAssistantButton />
              </s-banner>
            ) : null}
            {result ? (
              <s-stack gap="small-200">
                <s-heading>
                  {LABEL[platform]} · {shownRows.length}
                  {result.truncated ? "+" : ""} campaign{shownRows.length === 1 ? "" : "s"}
                  {filter && isFiltering(filter) && shownRows.length !== result.campaigns.length
                    ? ` of ${result.campaigns.length}`
                    : ""}
                </s-heading>
                {shownRows.length === 0 ? (
                  <s-text color="subdued">
                    {result.campaigns.length === 0
                      ? "This account has no active or paused campaigns."
                      : "No campaign on this account matches the search."}
                  </s-text>
                ) : (
                  <s-stack gap="small-300">
                    {shownRows.map((row) => (
                      <s-box key={row.id} padding="base" border="base" borderRadius="base">
                        <s-stack gap="small-200">
                          <s-grid gridTemplateColumns="auto minmax(0, 1fr) auto" gap="base" alignItems="center">
                            <s-icon type={platform === "google" ? "search" : "social-ad"} />
                            <s-stack gap="none">
                              <s-link href={`/app/campaigns/existing/${platform}/${row.id}`}>{row.name}</s-link>
                              <s-text color="subdued">
                                {[
                                  words(platform === "google" ? row.channelType : row.objective),
                                  budget(platform, row, result.currencyCode),
                                  ...(row.managedByAdsPilot ? ["Launched by AutoAds AI"] : []),
                                ].join(" · ")}
                              </s-text>
                            </s-stack>
                            <s-badge tone={row.status === "ENABLED" || row.status === "ACTIVE" ? "success" : "neutral"}>
                              {words(row.status)}
                            </s-badge>
                          </s-grid>
                          {result.days !== null && !result.metricsError ? (
                            row.metrics ? (
                              <s-grid gridTemplateColumns="repeat(auto-fit, minmax(110px, 1fr))" gap="small-200">
                                {metricItems(platform, row.metrics, result.currencyCode).map(([label, value]) => (
                                  <s-stack key={label} gap="none">
                                    <s-text color="subdued">{label}</s-text>
                                    <s-text>{value}</s-text>
                                  </s-stack>
                                ))}
                              </s-grid>
                            ) : (
                              <s-text color="subdued">
                                No data reported for the last {result.days} days — not a measured zero.
                              </s-text>
                            )
                          ) : null}
                        </s-stack>
                      </s-box>
                    ))}
                  </s-stack>
                )}
                {result.truncated ? (
                  <s-text color="subdued">Only the first campaigns are shown; this account has more.</s-text>
                ) : null}
                <s-text color="subdued">
                  {readAt[platform] ? `Read at ${utcTime(readAt[platform]!)}. ` : ""}
                  {result.note}
                  {result.days !== null
                    ? ` Metrics cover the last ${result.days} days, in the ad account's own timezone, and exclude today.`
                    : ""}
                </s-text>
              </s-stack>
            ) : null}
          </s-stack>
        );
      })}
    </s-stack>
  );
}
