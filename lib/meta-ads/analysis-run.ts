import { analyzeMetaCampaign, META_ANALYSIS_WINDOW_DAYS, type MetaAnalysis } from "./analysis";
import {
  buildFactSheet,
  buildSummaryPrompt,
  checkSummaryReply,
  factsFingerprint,
  fallbackSummary,
  SUMMARY_SYSTEM_PROMPT,
  type FactSheet,
} from "./analysis-summary";
import { loadMetaStatsView } from "./stats-view-load";
import { minorUnitExponent } from "./budget";
import { callAnthropicJson, parseJsonReply, type AiResult } from "../ai/anthropic";
import {
  findMetaAnalysis,
  saveMetaAnalysis,
  syncMetaRecommendations,
  type MetaAnalysisWrite,
} from "../db/repo/meta-recommendations";

// ─────────────────────────────────────────────────────────────────────────────
// RUN THE ANALYSIS for one campaign, from SAVED figures, after a refresh.
//
// Reads the database only; writes recommendations and one analysis snapshot.
// The only external call is the optional AI summary, and it is skipped when the
// fact sheet has not changed since the last one (an unchanged sheet reuses the
// stored summary rather than paying again). NOTHING here touches Meta.
// ─────────────────────────────────────────────────────────────────────────────

export interface AnalysisRunPorts {
  now: () => Date;
  loadView: typeof loadMetaStatsView;
  findPrevious: typeof findMetaAnalysis;
  syncRecommendations: typeof syncMetaRecommendations;
  saveAnalysis: typeof saveMetaAnalysis;
  /** The model call. Given the system prompt and the fact-sheet prompt only. */
  summarize: (workspaceId: string, system: string, prompt: string) => Promise<AiResult<unknown>>;
}

export function defaultAnalysisRunPorts(): AnalysisRunPorts {
  return {
    now: () => new Date(),
    loadView: loadMetaStatsView,
    findPrevious: findMetaAnalysis,
    syncRecommendations: syncMetaRecommendations,
    saveAnalysis: saveMetaAnalysis,
    summarize: (workspaceId, system, prompt) =>
      callAnthropicJson(
        { workspaceId, system, maxOutputTokens: 400, subject: "campaign summary" },
        prompt,
        (text) => parseJsonReply(text),
      ),
  };
}

/** The daily budget we sent, in micros — or null if the currency cannot be converted. */
export function budgetMicros(minorUnits: number, currencyCode: string): number | null {
  try {
    return Math.round((minorUnits / 10 ** minorUnitExponent(currencyCode)) * 1_000_000);
  } catch {
    return null;
  }
}

/**
 * The written summary for one fact sheet: the model's reply if it passes
 * `checkSummaryReply`, otherwise the fixed template from the SAME sheet. Shared by
 * the saved analysis above and the on-demand report for existing campaigns, so
 * there is exactly one place that decides whether model text may be shown.
 */
export async function generateSummary(
  workspaceId: string,
  sheet: FactSheet,
  summarize: AnalysisRunPorts["summarize"],
): Promise<{ summary: string; source: "ai" | "fallback"; note: string | null }> {
  const fallback = fallbackSummary(sheet);
  const reply = await summarize(workspaceId, SUMMARY_SYSTEM_PROMPT, buildSummaryPrompt(sheet));
  if (!reply.ok) {
    return { summary: fallback, source: "fallback", note: "The written summary could not be generated, so a fixed summary of the figures is shown." };
  }
  const checked = checkSummaryReply(reply.value, sheet);
  if (!checked.ok) {
    return { summary: fallback, source: "fallback", note: `The written summary was not used because ${checked.reason}.` };
  }
  return { summary: checked.summary, source: "ai", note: null };
}

export async function runMetaCampaignAnalysis(
  workspaceId: string,
  campaignId: string,
  ports: AnalysisRunPorts = defaultAnalysisRunPorts(),
): Promise<{ ok: boolean; analysis: MetaAnalysis | null }> {
  const loaded = await ports.loadView(workspaceId, campaignId, META_ANALYSIS_WINDOW_DAYS);
  if (!loaded) return { ok: false, analysis: null };
  const { campaign, view } = loaded;
  const now = ports.now();

  const analysis = analyzeMetaCampaign({
    workspaceId,
    campaignId: campaign._id,
    view,
    dailyBudgetMicros: budgetMicros(campaign.budgetDailyMinorUnits, campaign.currencyCode),
    // This project stores no target cost per purchase for Meta; rules that need
    // one are SKIPPED with that reason rather than run against a guess.
    targetCpaMicros: null,
  });

  await ports.syncRecommendations(workspaceId, {
    campaignId: campaign._id,
    metaPipelineId: campaign.metaPipelineId,
    windowSince: analysis.window.since,
    windowUntil: analysis.window.until,
    currencyCode: view.currencyCode,
    generated: analysis.recommendations,
    now,
  });

  // ── the summary: the model only on a NEW fact sheet with delivery ─────
  const sheet = buildFactSheet(view, analysis);
  const fingerprint = factsFingerprint(sheet);
  const previous = await ports.findPrevious(workspaceId, campaign._id);
  let summary = fallbackSummary(sheet);
  let summarySource: "ai" | "fallback" = "fallback";
  let summaryNote: string | null = null;

  if (previous?.factsFingerprint === fingerprint && previous.summary) {
    summary = previous.summary;
    summarySource = (previous.summarySource as "ai" | "fallback" | null) ?? "fallback";
    summaryNote = previous.summaryNote ?? null;
  } else if (view.state === "ready" && !view.noDelivery && sheet.facts.length > 0) {
    const generated = await generateSummary(workspaceId, sheet, ports.summarize);
    summary = generated.summary;
    summarySource = generated.source;
    summaryNote = generated.note;
  }

  await ports.saveAnalysis(workspaceId, campaign._id, {
    metaPipelineId: campaign.metaPipelineId,
    generatedAt: now,
    windowSince: analysis.window.since,
    windowUntil: analysis.window.until,
    figuresFetchedAt: view.fetchedAt ? new Date(view.fetchedAt) : null,
    caveats: analysis.caveats,
    indicators: analysis.indicators,
    skipped: analysis.skipped,
    summary,
    summarySource,
    summaryNote,
    factsFingerprint: fingerprint,
  } as MetaAnalysisWrite);

  return { ok: true, analysis };
}
