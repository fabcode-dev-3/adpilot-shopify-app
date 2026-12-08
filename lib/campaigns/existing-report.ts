import { buildStatsAdvice } from "../google-ads/stats/advice";
import { resolveWindow } from "../google-ads/stats/window";
import { summarize } from "../google-ads/stats/summary";
import { analyzeMetaCampaign, META_ANALYSIS_WINDOW_DAYS } from "../meta-ads/analysis";
import { buildFactSheet, fallbackSummary } from "../meta-ads/analysis-summary";
import { buildMetaStatsView, type InsightRowInput, type SyncInput } from "../meta-ads/stats-view";
import { META_INSIGHT_FIELDS, normalizeInsightRow, addDaysToKey, todayInTimeZone } from "../meta-ads/insights";
import { budgetMicros, generateSummary, type AnalysisRunPorts } from "../meta-ads/analysis-run";
import type { MetaApiResult, MetaAdAccount, MetaCampaignBudget, MetaObjectStatus } from "../meta-ads/api";
import type { CampaignObjective } from "../domain/vocabulary";
import { metaAdSetBreakdown, metaDailySeries, type BreakdownRow, type DetailDay, type ExistingCampaignMetrics } from "./existing-metrics";
import type { LiveGoogleCampaign } from "../google-ads/external-controls";
import type { GoogleReportInputs } from "../google-ads/account-campaigns";

// ─────────────────────────────────────────────────────────────────────────────
// AN ON-DEMAND REPORT FOR A CAMPAIGN ADPILOT DID NOT CREATE.
//
// The SAME rules a launched campaign gets, run over a live read instead of saved
// rows, and then FORGOTTEN:
//
//   · Google → `buildStatsAdvice` over a `summarize()`d window (the Stats page's
//     own arithmetic and thresholds). Rules only — a launched Google campaign has
//     no written summary either, so there is none here.
//   · Meta   → `analyzeMetaCampaign` over a `buildMetaStatsView` of the live rows,
//     plus the grounded written summary (`generateSummary`: the model may only put
//     the fact sheet's own numbers in words, advice wording is refused, and a
//     failed check falls back to a fixed template).
//
// NOTHING IS STORED — not the rows, not the findings, not the summary. A saved
// report would be platform-authored figures about a campaign this workspace did
// not launch, which §3.5.2 does not permit; a launched campaign's bounded
// aggregates are the PERSIST rows.
//
// A FAILED READ IS NEVER A FINDING. Missing inputs make a check SKIPPED with a
// reason that quotes what it needed; they never become "nothing to report".
//
// RECOMMENDATIONS ARE ADVICE. Nothing here changes a campaign. Acting on one goes
// through the manual controls, behind their own confirmation.
// ─────────────────────────────────────────────────────────────────────────────

export interface ReportFinding {
  id: string;
  severity: string;
  title: string;
  reason: string;
  suggestedAction: string;
  /** The figures behind it, already rendered. */
  evidence: { label: string; value: string }[];
}

export interface ExistingReport {
  platform: "google" | "meta";
  windowLabel: string;
  currencyCode: string | null;
  /** What this campaign's figures say, in words (fixed template or grounded AI text). */
  summary: string;
  summarySource: "ai" | "fixed";
  summaryNote: string | null;
  findings: ReportFinding[];
  skipped: { check: string; reason: string }[];
  caveats: string[];
  indicators: { tone: "working_well" | "needs_attention"; text: string }[];
  /** Stated, not hidden: what the report took from the user rather than from the account. */
  assumptions: string[];
  /**
   * The figures the rules read, returned so a caller (the Assistant) need not read
   * them a second time. Meta only; transient like the rest of the report.
   */
  figures?: { totals: ExistingCampaignMetrics; series: DetailDay[]; breakdown: BreakdownRow[] };
}

export type ReportResult =
  | { ok: true; report: ExistingReport }
  | { ok: false; code: string; message: string; httpStatus: number };

function refuse(code: string, message: string, httpStatus = 409): ReportResult {
  return { ok: false, code, message, httpStatus };
}

const money = (micros: number | null | undefined, currency: string | null) =>
  micros === null || micros === undefined ? "not reported" : `${(micros / 1_000_000).toFixed(2)}${currency ? ` ${currency}` : ""}`;

// ── Google ──────────────────────────────────────────────────────────────────

export interface GoogleReportPorts {
  now: () => Date;
  findConnection: (workspaceId: string) => Promise<{ customerId?: string | null; timeZone?: string | null; currencyCode?: string | null } | null>;
  readCampaign: (workspaceId: string, customerId: string, campaignId: string) => Promise<
    { ok: true; campaign: LiveGoogleCampaign | null } | { ok: false; message: string; code: string }
  >;
  readInputs: (input: Parameters<typeof import("../google-ads/account-campaigns").readGoogleReportInputs>[0]) => Promise<GoogleReportInputs>;
}

export async function buildGoogleExistingReport(
  workspaceId: string,
  campaignId: string,
  options: { objective: CampaignObjective; days: number },
  ports: GoogleReportPorts,
): Promise<ReportResult> {
  if (!/^\d{1,20}$/.test(campaignId)) return refuse("bad_id", "That campaign id is not usable.", 400);
  const connection = await ports.findConnection(workspaceId);
  if (!connection?.customerId) return refuse("no_connection", "Connect a Google Ads account first.");

  const live = await ports.readCampaign(workspaceId, connection.customerId, campaignId);
  if (!live.ok) return refuse(live.code, `${live.message} Nothing was assumed.`, 502);
  if (!live.campaign) return refuse("not_found", "That campaign was not found on the connected account.", 404);

  const window = resolveWindow({ now: ports.now(), timeZone: connection.timeZone, days: options.days });
  const inputs = await ports.readInputs({ workspaceId, customerId: connection.customerId, campaignId, window });
  if (!inputs.ok) return refuse(inputs.code, `${inputs.message} No report was produced, and no conclusion was drawn.`, 502);

  const view = summarize({ window, rows: inputs.daily });
  const advice = buildStatsAdvice({
    summary: view,
    keywords: inputs.keywords,
    objective: options.objective,
    targetCostMicros: null,
    targetRoas: null,
    budgetDailyMicros: live.campaign.budgetShared ? null : live.campaign.budgetMicros,
    currencyCode: connection.currencyCode ?? null,
  });

  const currency = connection.currencyCode ?? null;
  const t = view.totals;
  const caveats: string[] = [];
  if (!view.coverage.complete) {
    caveats.push(
      `Only ${view.coverage.daysWithData} of the last ${view.coverage.days} days returned figures — days with no row are not read as zero spend.`,
    );
  }
  if (inputs.keywords === null) caveats.push("Keyword figures could not be read, so keyword checks were skipped.");
  if (window.timeZoneFallback) caveats.push("The account's time zone could not be read, so days were counted in UTC.");

  const summary =
    view.coverage.daysWithData === 0
      ? "Google returned no figures for this campaign in the window, so there is nothing to summarise."
      : `Over the ${window.days} complete days to ${window.to}, this campaign spent ${money(t.costMicros ?? null, currency)}, ` +
        `with ${t.clicks ?? "no recorded"} clicks and ${t.conversions ?? "no recorded"} Google-reported conversions.`;

  return {
    ok: true,
    report: {
      platform: "google",
      windowLabel: window.label,
      currencyCode: currency,
      summary,
      summarySource: "fixed",
      summaryNote: null,
      findings: advice.findings.map((f) => ({
        id: f.id,
        severity: f.severity,
        title: f.title,
        reason: f.reason,
        suggestedAction: f.suggestedAction,
        evidence: f.metrics.map((m) => ({ label: m.label, value: m.value })),
      })),
      skipped: advice.skipped,
      caveats,
      indicators: [],
      assumptions: [
        `Judged as a ${options.objective.replace("_", " ")} campaign — that is your answer, not something read from the account.`,
        "No target cost or target return is known for this campaign, so the checks that need one are skipped.",
      ],
    },
  };
}

// ── Meta ────────────────────────────────────────────────────────────────────

export interface MetaReportPorts {
  now: () => Date;
  findConnection: (workspaceId: string) => Promise<{ accessTokenEnc?: unknown; adAccountId?: string | null } | null>;
  readStatus: (workspaceId: string, metaCampaignId: string) => Promise<MetaApiResult<MetaObjectStatus>>;
  readAccount: (workspaceId: string, adAccountId: string) => Promise<MetaApiResult<MetaAdAccount>>;
  readBudget: (workspaceId: string, metaCampaignId: string) => Promise<MetaApiResult<MetaCampaignBudget>>;
  readInsights: (options: {
    workspaceId: string;
    metaCampaignId: string;
    level: "campaign" | "adset";
    daily: boolean;
    datePreset: "last_7d";
    fields: string;
  }) => Promise<MetaApiResult<{ rows: unknown[]; truncated: boolean }>>;
  summarize: AnalysisRunPorts["summarize"];
}

const normalizeAccount = (id: unknown): string | null =>
  typeof id === "string" && /^(act_)?\d{1,30}$/.test(id) ? id.replace(/^act_/, "") : null;

export async function buildMetaExistingReport(
  workspaceId: string,
  metaCampaignId: string,
  ports: MetaReportPorts,
  /** `withSummary: false` skips the model call (the Assistant writes its own answer). */
  options: { withSummary?: boolean } = {},
): Promise<ReportResult> {
  const withSummary = options.withSummary !== false;
  if (!/^\d{1,32}$/.test(metaCampaignId)) return refuse("bad_id", "That campaign id is not usable.", 400);
  const connection = await ports.findConnection(workspaceId);
  if (!connection?.accessTokenEnc || !connection.adAccountId) {
    return refuse("no_connection", "Connect Meta and choose an ad account first.");
  }

  // Ownership first: a campaign id is global on Meta, so it must belong to the
  // connected ad account before any figure is read.
  const owner = await ports.readStatus(workspaceId, metaCampaignId);
  if (!owner.ok) return refuse(owner.classified.code, `${owner.message} Nothing was assumed.`, 502);
  const a = normalizeAccount(owner.value.accountId);
  const b = normalizeAccount(connection.adAccountId);
  if (a === null || b === null || a !== b) {
    return refuse("account_mismatch", "That campaign is not on the connected ad account.", 404);
  }

  const now = ports.now();
  const [account, budget, daily, window, adSets] = await Promise.all([
    ports.readAccount(workspaceId, connection.adAccountId),
    ports.readBudget(workspaceId, metaCampaignId),
    ports.readInsights({ workspaceId, metaCampaignId, level: "campaign", daily: true, datePreset: "last_7d", fields: META_INSIGHT_FIELDS.campaign }),
    ports.readInsights({ workspaceId, metaCampaignId, level: "campaign", daily: false, datePreset: "last_7d", fields: META_INSIGHT_FIELDS.campaign }),
    ports.readInsights({ workspaceId, metaCampaignId, level: "adset", daily: true, datePreset: "last_7d", fields: META_INSIGHT_FIELDS.adset }),
  ]);

  // The campaign's own daily figures are the report's backbone: without them
  // nothing is judged, and that is said rather than defaulted.
  if (!daily.ok) return refuse(daily.classified.code, `${daily.message} No report was produced, and no conclusion was drawn.`, 502);

  const failures: { part: string; code: string }[] = [];
  if (!window.ok) failures.push({ part: "window_7d", code: window.classified.code });
  if (!adSets.ok) failures.push({ part: "daily_adset", code: adSets.classified.code });
  if (!account.ok) failures.push({ part: "account", code: account.classified.code });

  const rows: InsightRowInput[] = [];
  const addRows = (raw: unknown[], level: "campaign" | "adset", grain: "day" | "window") => {
    for (const r of raw) {
      const n = normalizeInsightRow(r, level);
      if (!n) continue;
      if (grain === "day" && n.dateStart !== n.dateStop) continue;
      rows.push({
        level,
        grain,
        objectId: n.objectId,
        objectName: n.objectName,
        parentId: n.parentId,
        parentName: n.parentName,
        periodKey: grain === "window" ? `last_${META_ANALYSIS_WINDOW_DAYS}d` : n.dateStart,
        since: n.dateStart,
        until: n.dateStop,
        spendMicros: n.spendMicros,
        impressions: n.impressions,
        reach: n.reach,
        clicks: n.clicks,
        linkClicks: n.linkClicks,
        purchases: n.purchases,
        purchaseValueMicros: n.purchaseValueMicros,
        purchaseActionType: n.purchaseActionType,
      } as InsightRowInput);
    }
  };
  addRows(daily.value.rows, "campaign", "day");
  if (window.ok) addRows(window.value.rows, "campaign", "window");
  if (adSets.ok) addRows(adSets.value.rows, "adset", "day");

  const currency = account.ok ? account.value.currencyCode : null;
  const timeZone = account.ok ? account.value.timeZone : null;
  const windowRow = rows.find((r) => r.grain === "window");
  const latestDay = rows.filter((r) => r.grain === "day").map((r) => r.since).sort().pop();
  const yesterday = timeZone ? todayInTimeZone(now, timeZone) : null;
  const until = windowRow?.until ?? latestDay ?? (yesterday ? addDaysToKey(yesterday, -1) : null);

  const sync: SyncInput = {
    attemptedAt: now,
    fetchedAt: until ? now : null,
    outcome: failures.length > 0 ? "partial" : "complete",
    failures,
    truncated: daily.value.truncated,
    until,
    currencyCode: currency,
    timeZone,
    effectiveStatus: typeof owner.value.effectiveStatus === "string" ? owner.value.effectiveStatus : null,
  };
  const view = buildMetaStatsView({ days: META_ANALYSIS_WINDOW_DAYS, sync, rows, now });

  // Only a campaign-level daily budget is known; an ad-set-level budget is not
  // guessed at, and the rule that needs it is skipped with that reason.
  const liveBudget = budget.ok ? budget.value.dailyBudgetMinorUnits : null;
  const analysis = analyzeMetaCampaign({
    workspaceId,
    campaignId: metaCampaignId,
    view,
    dailyBudgetMicros: liveBudget !== null && currency ? budgetMicros(liveBudget, currency) : null,
    targetCpaMicros: null,
  });

  const sheet = buildFactSheet(view, analysis);
  let summary: string;
  let summarySource: "ai" | "fixed" = "fixed";
  let summaryNote: string | null = null;
  if (withSummary && view.state === "ready" && !view.noDelivery && sheet.facts.length > 0) {
    const generated = await generateSummary(workspaceId, sheet, ports.summarize);
    summary = generated.summary;
    summarySource = generated.source === "ai" ? "ai" : "fixed";
    summaryNote = generated.note;
  } else {
    summary = fallbackSummary(sheet);
  }

  const tileValue = (key: string) => view.tiles.find((t) => t.key === key)?.value ?? null;
  const figures = {
    totals: {
      spendMicros: tileValue("spend"),
      impressions: tileValue("impressions"),
      clicks: tileValue("clicks"),
      ctr: tileValue("ctr"),
      cpcMicros: tileValue("cpc"),
      conversions: tileValue("conversions"),
      costPerConversionMicros: tileValue("cpa"),
      roas: tileValue("roas"),
    } satisfies ExistingCampaignMetrics,
    series: metaDailySeries(daily.value.rows),
    breakdown: adSets.ok ? metaAdSetBreakdown(adSets.value.rows) : [],
  };

  const assumptions = [
    "No target cost per purchase is known for this campaign, so the checks that need one are skipped.",
  ];
  if (liveBudget === null) assumptions.push("This campaign's budget is not set at campaign level, so budget checks are skipped.");

  return {
    ok: true,
    report: {
      platform: "meta",
      windowLabel: view.since && view.until ? `The last ${META_ANALYSIS_WINDOW_DAYS} days (${view.since} to ${view.until}), in the ad account's timezone.` : `The last ${META_ANALYSIS_WINDOW_DAYS} days.`,
      currencyCode: currency,
      summary,
      summarySource,
      summaryNote,
      findings: analysis.recommendations.map((r) => ({
        id: r.fingerprint,
        severity: r.confidence === "high" ? "warning" : "opportunity",
        title: r.title,
        reason: r.rationale,
        suggestedAction: r.proposedChange
          ? `Daily budget ${(r.proposedChange.fromMicros / 1_000_000).toFixed(2)} → ${(r.proposedChange.toMicros / 1_000_000).toFixed(2)}${currency ? ` ${currency}` : ""} (advice only — apply it with the budget control).`
          : "Review this in Meta Ads Manager (advice only).",
        evidence: [
          { label: "Confidence", value: `${r.confidence} — ${r.confidenceReason}` },
          ...Object.entries(r.metrics).map(([label, value]) => ({ label, value: value === null ? "not reported" : String(Math.round(value * 100) / 100) })),
        ],
      })),
      skipped: analysis.skipped.map((s) => ({ check: s.rule.replace(/_/g, " "), reason: s.reason })),
      caveats: analysis.caveats,
      indicators: analysis.indicators,
      assumptions,
      figures,
    },
  };
}
