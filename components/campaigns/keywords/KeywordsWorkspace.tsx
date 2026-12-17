"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { ConfirmModal } from "@/components/polaris/ConfirmModal";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import { useToast } from "@/components/polaris/useToast";
import { useUnsavedChangesWarning } from "@/components/polaris/useUnsavedChangesWarning";
import { clearRunMarker, hasRunMarker, markRunStarted, subscribeRunMarker } from "@/lib/ui/run-marker";
import {
  allSelected as allRowsSelected,
  applySelection,
  continueBlockedReason,
  inclusionUpdatesFor,
  launchableIds,
  processingCount,
  selectedGroupCount,
  selectedUnanalyzedIds,
  selectionCounts,
} from "@/lib/keywords/selection";
import {
  analysisProgress,
  describeAnalysisProgress,
} from "@/lib/keywords/analysis-progress";
import { adGroupPlanPayload } from "@/lib/keywords/ad-group-payload";
import {
  analysisStalledFailure,
  readAnalysisFailure,
  type AnalysisFailure,
} from "@/lib/keywords/analysis-failure";
import { AdGroupsPanel } from "./AdGroupsPanel";
import { KeywordResearchPanel } from "./KeywordResearchPanel";
import { CancelRunControl } from "./CancelRunControl";
import { BudgetCheckPanel } from "./BudgetCheckPanel";
import { NegativesPanel, toNegativeRow, type NegativeRow } from "./NegativesPanel";
import { KeywordsTable } from "./KeywordsTable";
import { toKeywordRow, type KeywordRow, type ResearchSettings } from "./types";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/keywords/
// KeywordsWorkspace.tsx. Every request, the analysis loop, cancel, selection, the
// ad-group save on Continue, the run marker, the server watch, the unsaved-changes guard
// and the toasts are the SaaS's, unchanged. Changed only where the conversion forces it:
//   · no `workspaceId` prop (S3): requests go to `/api/pipelines/${pipelineId}/…` and
//     Continue goes to `/app/pipelines/${pipelineId}/ad-copy`;
//   · `PageHeader` → this component renders the `s-page` itself (heading, a
//     `breadcrumb-actions` link to the last breadcrumb that has an href, Continue in
//     `primary-action`, Cancel in `secondary-actions`); the description and the
//     "N keywords will be sent" line are paragraphs at the top of the page;
//   · `Alert` → `ProblemBanner` / `s-banner`, `Modal` → `ConfirmModal`, `Badge` →
//     `s-badge`, `Card` → `s-section`, `EmptyState` → an `s-box` with a heading;
//   · the SaaS's STICKY bottom bar with the second Continue is a plain bar at the end of
//     the results section: Polaris has no sticky positioning (and no `style`). Same
//     handler, same gate, same text.
//   · the unused `fileRef` (the file input lives in the research panel) is dropped.
// Phase 9: "Ask the assistant what this means" (`AskAssistantButton`) is on every warning and
// critical banner, as the SaaS's AlertExtras put it on every danger/warning Alert (the
// ProblemBanners carry it themselves).
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// THE KEYWORDS STEP, end to end: get keywords in, analyze them, decide which
// ones launch, hand the decision to the ad-group planner.
//
// EVERY REQUEST THIS FILE MAKES GOES TO A ROUTE THAT ALREADY EXISTED. Manual
// entry posts to `keywords/manual`, the CSV to `keywords/import`, analysis to
// `keywords/analyze`, grouping to `ad-groups`. Nothing here parses a CSV,
// normalizes a keyword, scores anything or decides a funnel stage — those live
// in `lib/keywords/*` and are the source of truth. This component is the part
// that was missing.
//
// ── ANALYSIS IS A LOOP, BECAUSE THE ROUTE IS A CLAIM ──
//
// `POST keywords/analyze` claims up to forty unclassified rows, classifies them
// and returns `{ done }`. It is built that way so a five-hundred-keyword import
// cannot become one request that dies at a gateway timeout with nothing written.
// The caller's job is to keep asking until `done` — and to SHOW the progress,
// because a merchant watching a spinner for ninety seconds with no number
// moving will reload the page, which releases the claim and starts again.
// ─────────────────────────────────────────────────────────────────────────────

/** Enough batches for 5,000 keywords at 40 a batch, and a hard stop. */
const MAX_ANALYZE_BATCHES = 200;

type Busy = "idle" | "manual" | "csv" | "analyze" | "group" | "continue";

export function KeywordsWorkspace({
  pipelineId,
  settings,
  initialRows,
  initialNegatives,
  locked,
  header,
}: {
  pipelineId: string;
  settings: ResearchSettings;
  initialRows: KeywordRow[];
  /** Read on the server, like the rows — no fetch on mount. */
  initialNegatives: NegativeRow[];
  locked: boolean;
  /**
   * The page's own header, rendered here rather than by the page.
   *
   * Only so the Continue action can live on the title row — it reads client
   * state the server cannot see. The content is still decided by the page.
   */
  header: {
    breadcrumbs: { label: string; href?: string }[];
    title: string;
    description: string;
  };
}) {
  const router = useRouter();
  const base = `/api/pipelines/${pipelineId}`;

  const [rows, setRows] = useState<KeywordRow[]>(initialRows);
  const [busy, setBusy] = useState<Busy>("idle");
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The analyze route answers a refusal with a classified `code` and
  // `retryable`; held as the whole verdict rather than flattened to a string so
  // the banner can tell a spending ceiling from a dropped connection.
  const [failure, setFailure] = useState<AnalysisFailure | null>(null);
  // `elapsedMs` IS PART OF THE STATE, stamped when a batch lands rather than
  // read from the clock during render. The run's start time lives in a ref and
  // is only ever read inside the analyze loop.
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
    elapsedMs: number;
  } | null>(null);
  const analyzeStartedAt = useRef<number>(0);
  // The in-flight CSV upload / analysis request, so the merchant can cancel it.
  // `cancelled` is read by the analyze loop between batches.
  const inflight = useRef<AbortController | null>(null);
  const cancelled = useRef(false);
  // A manual save in flight (reported by the research panel) and the hook that stops it.
  const [manualSaving, setManualSaving] = useState(false);
  const manualCancelRef = useRef<(() => void) | null>(null);

  const [negatives, setNegatives] = useState<NegativeRow[]>(initialNegatives);

  const counts = useMemo(() => selectionCounts(rows), [rows]);
  const allChecked = useMemo(() => allRowsSelected(rows), [rows]);
  const disabled = locked || busy !== "idle";

  /** Re-read the server's version of the table. The server is the truth. */
  const refresh = useCallback(async () => {
    const res = await fetch(`${base}/keywords`, { cache: "no-store" });
    if (!res.ok) return;
    const body = (await res.json()) as { keywords?: Record<string, unknown>[] };
    // NORMALIZED, not cast. The API returns `id`; the server page seeds `_id`.
    // See `toKeywordRow` for the 400 this caused.
    setRows((body.keywords ?? []).map(toKeywordRow));
  }, [base]);

  /** The stored negatives. Generated by the analysis, edited through its route. */
  const loadNegatives = useCallback(async () => {
    const res = await fetch(`${base}/negatives`, { cache: "no-store" });
    if (!res.ok) return;
    const body = (await res.json()) as { negatives?: Record<string, unknown>[] };
    // NORMALIZED, not cast: the API returns `id`, the server page seeds `_id` (see `toNegativeRow`).
    setNegatives((body.negatives ?? []).map(toNegativeRow));
  }, [base]);

  function reset() {
    setError(null);
    setNotice(null);
    setFailure(null);
  }

  async function readError(res: Response, fallback: string): Promise<string> {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    return body?.error ?? fallback;
  }

  // ── Keyword Planner CSV ───────────────────────────────────────────────────
  //
  // Posted as a FILE to the existing import route, which runs
  // `parsePlannerCsv`. The encoding, the delimiter and the two header shapes
  // Keyword Planner exports are that parser's problem and are already solved
  // there; reading the file here would be a second, worse copy of it.
  async function submitCsv(file: File): Promise<void | "cancelled"> {
    reset();
    setBusy("csv");
    cancelled.current = false;
    const controller = new AbortController();
    inflight.current = controller;
    try {
      const form = new FormData();
      form.set("file", file);
      const res = await fetch(`${base}/keywords/import`, { method: "POST", body: form, signal: controller.signal });
      if (!res.ok) {
        // The parser's own sentence names the exact Keyword Planner menu path
        // that produces a valid file. It is shown verbatim.
        setError(await readError(res, "That CSV could not be imported."));
        return;
      }
      const body = (await res.json()) as {
        written: number;
        parsed?: number;
        skippedRows?: number;
        truncated?: boolean;
        message?: string;
        duplicates?: unknown[];
        rejected?: unknown[];
        excluded?: unknown[];
      };
      await refresh();
      setNotice(body.message ?? describeIngest("imported", body));
      router.refresh();
    } catch (err) {
      if (!cancelled.current) throw err;
      // The request was dropped, but the server may already have received the
      // file — so the table is re-read rather than assumed unchanged.
      await refresh();
      router.refresh();
      setNotice(
        "Upload cancelled. If the file had already reached AutoAds AI, its keywords may still appear in the table below.",
      );
      return "cancelled";
    } finally {
      inflight.current = null;
      setBusy("idle");
    }
  }

  /** Stop the upload, manual save or analysis in progress. The header control asks the merchant first. */
  function cancelWork() {
    cancelled.current = true;
    inflight.current?.abort();
    manualCancelRef.current?.();
  }

  // ── the ad group plan ─────────────────────────────────────────────────────
  //
  // THE ANALYSIS NAMES THE GROUPS; THIS IS WHERE THEY BECOME ROWS.
  //
  // `GET /ad-groups` returns what `planAdGroups` produced — the same
  // `groupKeywordsForLaunch` the launch itself calls — so the plan that gets
  // stored is provably the plan the server computed. The client adds no
  // grouping rule of its own.
  //
  // IT RUNS ON CONTINUE, NOT ON ANALYSIS: the grouping buckets ENABLED keywords,
  // so it depends on the ticks. Continue is the moment their selection is final.
  //
  // Returns whether the plan was saved, so the caller does not advance a step
  // that did not finish.
  async function saveAdGroupPlan(): Promise<boolean> {
    const read = await fetch(`${base}/ad-groups`, { cache: "no-store" });
    if (!read.ok) {
      setError(await readError(read, "The ad groups could not be read back."));
      return false;
    }
    const body = (await read.json().catch(() => null)) as {
      proposal?: {
        groups?: { name: string; finalUrl?: string | null; keywords?: { _id: string }[] }[];
      };
    } | null;

    // Unanalyzed keywords are kept OUT of the ad groups: the server's grouping
    // would otherwise fold them into whichever group they resemble, which is a
    // placement nobody scored. A group left empty by this is dropped by the payload.
    const unanalyzed = new Set(selectedUnanalyzedIds(rows));
    const payload = adGroupPlanPayload(
      (body?.proposal?.groups ?? []).map((group) => ({
        name: group.name,
        finalUrl: group.finalUrl ?? null,
        keywords: (group.keywords ?? []).filter((k) => !unanalyzed.has(k._id)),
      })),
    );

    // NOTHING TO SAVE IS NOT A FAILURE, and it must not write an empty plan:
    // `replaceAdGroupPlan` treats an empty list as "clear it", which would
    // delete groups — and their ad copy — that a previous run had stored.
    if (payload.groups.length === 0) return true;

    const saved = await fetch(`${base}/ad-groups`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!saved.ok) {
      setError(await readError(saved, "The ad groups could not be saved."));
      return false;
    }
    return true;
  }

  // Continue asks first when the merchant has ticked keywords nothing has scored.
  const [confirmingUnanalyzed, setConfirmingUnanalyzed] = useState(false);
  const toast = useToast();
  // AN ANALYSIS RUN LIVES IN THIS PAGE. Leaving mid-run stops it, so leaving asks
  // first; and if the page WAS left, a marker survives so the next visit can offer
  // to resume. (Keywords already analyzed are kept either way.)
  const runMarkerKey = `analyze:${pipelineId}`;
  useUnsavedChangesWarning(
    busy === "analyze",
    "Keyword analysis is still running and stops if you leave this page. Keywords already analyzed are kept. Leave anyway?",
  );
  // A RUN STARTED BEFORE A RELOAD MAY STILL BE WORKING. Rows claimed by a batch carry
  // the verdict `processing`, so when this page is idle and some exist, say so and
  // keep reading the table until they settle. Bounded: a claim older than the stale
  // window is released by the next run, so after ~6 minutes this stops watching and
  // the interrupted-run banner takes over.
  const processing = processingCount(rows);
  const [stoppedWatching, setStoppedWatching] = useState(false);
  const watchingServer = busy === "idle" && processing > 0 && !stoppedWatching;
  useEffect(() => {
    if (!watchingServer) return;
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - startedAt > 6 * 60_000) {
        clearInterval(timer);
        setStoppedWatching(true);
        return;
      }
      void refresh();
    }, 4_000);
    return () => clearInterval(timer);
  }, [watchingServer, refresh]);
  // Tell the merchant when a watched run ends (refs only — no state set here).
  const wasWatching = useRef(false);
  useEffect(() => {
    if (watchingServer) {
      wasWatching.current = true;
    } else if (wasWatching.current && processing === 0 && busy === "idle") {
      wasWatching.current = false;
      toast.notify({ tone: "success", title: "Keyword analysis finished", message: "The run that was in progress has completed." });
      router.refresh();
    }
  }, [watchingServer, processing, busy, toast, router]);
  const interrupted = useSyncExternalStore(
    subscribeRunMarker,
    () => hasRunMarker(runMarkerKey),
    () => false,
  );
  const unanalyzedSelected = selectedUnanalyzedIds(rows).length;

  function requestContinue() {
    if (unanalyzedSelected > 0) setConfirmingUnanalyzed(true);
    else void continueToAdCopy();
  }

  async function continueToAdCopy() {
    if (busy !== "idle") return;
    setBusy("continue");
    setError(null);
    try {
      if (!(await saveAdGroupPlan())) return;
      router.push(`/app/pipelines/${pipelineId}/ad-copy`);
    } finally {
      setBusy("idle");
    }
  }

  // ── analysis ──────────────────────────────────────────────────────────────
  async function analyze() {
    reset();
    setBusy("analyze");
    // SEEDED FROM THE TABLE, BEFORE THE FIRST REQUEST GOES OUT, so the count
    // appears on the press rather than ~25 seconds later when batch one lands.
    // Counted over what is already classified, not from zero — re-running on a
    // half-finished set must not claim the finished half is still to do.
    const seeded = { done: counts.total - counts.unclassified, total: counts.total };
    // Keywords classified by THIS run, SUMMED FROM THE ROUTE'S OWN PER-BATCH
    // COUNT rather than differenced against the seed.
    let classifiedHere = 0;
    analyzeStartedAt.current = Date.now();
    cancelled.current = false;
    markRunStarted(runMarkerKey);
    setProgress({ ...seeded, elapsedMs: 0 });
    try {
      for (let batch = 0; batch < MAX_ANALYZE_BATCHES; batch += 1) {
        if (cancelled.current) throw new DOMException("cancelled", "AbortError");
        const controller = new AbortController();
        inflight.current = controller;
        const res = await fetch(`${base}/keywords/analyze`, { method: "POST", signal: controller.signal });
        if (!res.ok) {
          // THE ROUTE'S OWN VERDICT, not a status code. It already classified
          // this — a cost ceiling is `retryable: false` and a dropped
          // connection is not, and the merchant needs to be told which.
          const body = (await res.json().catch(() => null)) as unknown;
          setFailure(
            readAnalysisFailure({ status: res.status, body, classified: classifiedHere }),
          );
          // COMPLETED BATCHES ARE READ BACK. The rows classified before the
          // refusal are already written; leaving the table stale makes a
          // partial run look like a lost one.
          await refresh();
          return;
        }
        const body = (await res.json()) as {
          done: boolean;
          classified?: number;
          counts?: { total: number; unclassified: number };
          message?: string;
          launchSet?: { enabled: number; message: string };
          budget?: { severity: string; message?: string };
        };
        classifiedHere += body.classified ?? 0;
        if (body.counts) {
          // The ROUTE'S counts, never a tally of requests made here.
          setProgress({
            done: body.counts.total - body.counts.unclassified,
            total: body.counts.total,
            elapsedMs: Date.now() - analyzeStartedAt.current,
          });
        }
        if (body.done) {
          await refresh();
          // Negatives are produced at the end of a run, so they are read back
          // with the rest of what the analysis just decided.
          await loadNegatives();
          setNotice(
            [body.launchSet?.message, body.budget?.message, body.message]
              .filter((part): part is string => Boolean(part))
              .join(" ") || "Analysis complete.",
          );
          toast.notify({
            tone: "success",
            title: "Keyword analysis finished",
            message: `${classifiedHere} keyword${classifiedHere === 1 ? "" : "s"} analyzed.`,
          });
          router.refresh();
          return;
        }
      }
      // Reached only if the server never says `done` — better to say so than to
      // loop forever against a route that is not progressing.
      setFailure(analysisStalledFailure(classifiedHere));
      await refresh();
    } catch (err) {
      if (!cancelled.current) throw err;
      // Batches that finished are already written, so they are read back.
      await refresh();
      router.refresh();
      setNotice(
        `Analysis cancelled. ${classifiedHere} keyword${classifiedHere === 1 ? "" : "s"} analyzed before it stopped ${classifiedHere === 1 ? "is" : "are"} kept. A batch that was already in progress may still finish on the server; press Analyze to continue.`,
      );
    } finally {
      inflight.current = null;
      // A run that ENDED (finished, failed or was cancelled on purpose) is not
      // "interrupted". Only a page left mid-run never reaches this line.
      clearRunMarker(runMarkerKey);
      setBusy("idle");
      setProgress(null);
    }
  }

  // ── selection ─────────────────────────────────────────────────────────────
  //
  // ONE REQUEST for any number of rows, and the local table is only updated
  // AFTER the server confirms. Updating first would show a tick that a failed
  // request had not actually stored, and the launch would then disagree with
  // the screen the merchant approved.
  async function setEnabled(ids: string[], enabled: boolean) {
    const updates = inclusionUpdatesFor(rows, ids, enabled);
    if (updates.length === 0) return;
    reset();
    const changing = updates.map((update) => update._id);
    setBusyIds(new Set(changing));
    try {
      const res = await fetch(`${base}/keywords`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: changing, enabled }),
      });
      if (!res.ok) {
        setError(await readError(res, "That selection could not be saved."));
        return;
      }
      setRows((current) => applySelection(current, changing, enabled));
      router.refresh();
    } finally {
      setBusyIds(new Set());
    }
  }

  async function remove(row: KeywordRow) {
    reset();
    setBusyIds(new Set([row._id]));
    try {
      const res = await fetch(`${base}/keywords`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [row._id] }),
      });
      if (!res.ok) {
        setError(await readError(res, "That keyword could not be removed."));
        return;
      }
      setRows((current) => current.filter((entry) => entry._id !== row._id));
      router.refresh();
    } finally {
      setBusyIds(new Set());
    }
  }

  const launchable = launchableIds(rows).length;
  const analyzing = busy === "analyze";
  // The one predicate the Continue button reads — null means the step is done.
  const continueBlocker = continueBlockedReason({
    analyzing,
    failed: failure !== null,
    total: counts.total,
    unclassified: counts.unclassified,
    launchable,
    selectedGroups: selectedGroupCount(rows),
  });
  // Null until there is a real count to state.
  const progressLine =
    progress && progress.total > 0
      ? describeAnalysisProgress(analysisProgress(progress))
      : null;

  const backLink = [...header.breadcrumbs].reverse().find((crumb) => crumb.href);

  return (
    <s-page heading={header.title}>
      <AssistantPageButton />
      {backLink?.href ? (
        <s-link slot="breadcrumb-actions" href={backLink.href}>
          {backLink.label}
        </s-link>
      ) : null}
      {/* ── THE STEP'S EXIT, IN THE PAGE HEADER ────────────────────────────
          Rendered here rather than by the page because it depends on live client
          state (the run, the verdicts, the ticks). CANCEL COMES FIRST, then
          Continue: stopping a run is the earlier decision. Cancel renders only
          while a run can be stopped. HIGHLIGHTED ONLY ONCE IT OPENS: while the
          step is unfinished Continue is genuinely disabled and the reason is the
          line under the title. */}
      <CancelRunControl
        key={`${busy}:${manualSaving}`}
        active={busy === "csv" || busy === "analyze" || manualSaving}
        label={busy === "analyze" ? "Cancel analysis" : "Cancel upload"}
        onConfirm={cancelWork}
      />
      <s-button
        slot="primary-action"
        variant="primary"
        disabled={continueBlocker !== null || busy !== "idle" || manualSaving}
        loading={busy === "continue"}
        onClick={requestContinue}
      >
        Continue to ad copy
      </s-button>
      <ConfirmModal
        open={confirmingUnanalyzed}
        onClose={() => setConfirmingUnanalyzed(false)}
        heading="Continue with unanalyzed keywords?"
        confirmLabel="Yes, continue"
        cancelLabel="No, go back"
        onConfirm={() => {
          setConfirmingUnanalyzed(false);
          void continueToAdCopy();
        }}
      >
        <s-stack gap="small-200">
          <s-paragraph>
            You are using keywords that are not analyzed yet. Are you sure you want to continue?
          </s-paragraph>
          <s-paragraph color="subdued">
            {`${unanalyzedSelected.toLocaleString("en-US")} selected keyword${unanalyzedSelected === 1 ? " is" : "s are"} not analyzed. They will not be placed in any ad group.`}
          </s-paragraph>
        </s-stack>
      </ConfirmModal>

      <s-stack gap="base">
        <s-stack gap="small-300">
          <s-paragraph>{header.description}</s-paragraph>
          <s-paragraph color="subdued">
            {continueBlocker ??
              `${launchable} keyword${launchable === 1 ? "" : "s"} will be sent to Google when this campaign launches.`}
          </s-paragraph>
        </s-stack>

        {watchingServer ? (
          <s-banner tone="info" heading="Analysis is still running">
            <s-stack gap="small-300">
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-spinner size="base" accessibilityLabel="Analysis is still running" />
                <s-paragraph>
                  {`${processing.toLocaleString("en-US")} keyword${processing === 1 ? " is" : "s are"} being analyzed right now. ${(counts.total - counts.unclassified).toLocaleString("en-US")} of ${counts.total.toLocaleString("en-US")} done.`}
                </s-paragraph>
              </s-stack>
              <s-paragraph>
                This page updates by itself — you do not need to press anything. Keywords already analyzed are saved.
              </s-paragraph>
            </s-stack>
          </s-banner>
        ) : null}

        {interrupted && busy === "idle" && !watchingServer && counts.unclassified > 0 ? (
          <s-banner tone="warning" heading="An analysis was interrupted">
            <s-paragraph>
              {`You left this page while keywords were being analyzed. ${counts.unclassified.toLocaleString("en-US")} keyword${counts.unclassified === 1 ? " is" : "s are"} still not analyzed — the ones already done were kept.`}
            </s-paragraph>
            <s-button slot="secondary-actions" onClick={() => void analyze()}>
              Resume analysis
            </s-button>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {/* ── WHY THE ANALYSIS STOPPED ───────────────────────────────────────
            The server's own sentence, under a heading that names the KIND of
            problem, with a Retry only where the server said retrying can help. */}
        {failure ? (
          <ProblemBanner
            tone={failure.code === "cost_ceiling" ? "warning" : "critical"}
            heading={failure.title}
            message={failure.message}
            actions={
              failure.canRetry ? (
                <s-button slot="secondary-actions" disabled={disabled} onClick={() => void analyze()}>
                  Try again
                </s-button>
              ) : null
            }
          >
            {failure.notes.map((note) => (
              <s-paragraph key={note} color="subdued">
                {note}
              </s-paragraph>
            ))}
          </ProblemBanner>
        ) : null}
        {error ? <ProblemBanner tone="critical" heading="That did not work" message={error} /> : null}
        {notice ? (
          <s-banner tone="info" heading="Done">
            <s-paragraph>{notice}</s-paragraph>
          </s-banner>
        ) : null}
        {locked ? (
          <s-banner tone="info" heading="This campaign has launched">
            <s-paragraph>
              Its keywords are what Google is running on and are no longer editable here.
            </s-paragraph>
          </s-banner>
        ) : null}

        {/* ── A. Keyword research settings ──────────────────────────────────── */}
        <KeywordResearchPanel
          pipelineId={pipelineId}
          settings={settings}
          locked={locked}
          busy={busy !== "idle"}
          analyzing={analyzing}
          onManualSavingChange={setManualSaving}
          manualCancelRef={manualCancelRef}
          unclassified={counts.unclassified}
          progressLine={progressLine}
          onSaved={async () => {
            await refresh();
            router.refresh();
          }}
          onImportCsv={submitCsv}
          onManualSaved={async () => {
            await refresh();
            router.refresh();
          }}
          onAnalyze={analyze}
        />

        {/* ── THE BUDGET VERDICT ────────────────────────────────────────────
            Above the table, because it describes the set the table is used to
            choose. It renders nothing until there is something to judge. */}
        <BudgetCheckPanel
          pipelineId={pipelineId}
          rows={rows}
          locked={locked}
          onApplied={async () => {
            await refresh();
            router.refresh();
          }}
          settings={{
            objective: settings.objective as "sales" | "leads" | "website_traffic",
            currencyCode: settings.currencyCode,
            budgetDailyMicros: settings.budgetDailyMicros,
            targetRoas: settings.targetRoas,
            aovMicros: settings.aovMicros,
            targetCplMicros: settings.targetCplMicros,
            bidCapMicros: settings.bidCapMicros,
            history: settings.history ?? null,
          }}
        />

        {/* ── C + D. Results and the analyze action ─────────────────────────── */}
        <s-section heading="Keyword Planner results">
          <s-stack gap="base">
            <s-paragraph color="subdued">
              Scores, funnel stages and exclusions come from the analyzer. The tick is yours, and it is what launches.
            </s-paragraph>
            <s-stack direction="inline" gap="small-200">
              <s-badge tone="neutral">{`${counts.total} total`}</s-badge>
              <s-badge tone="info">{`${counts.selected} selected`}</s-badge>
              <s-badge tone="success">{`${counts.include} include`}</s-badge>
              <s-badge tone="warning">{`${counts.review} review`}</s-badge>
              <s-badge tone="critical">{`${counts.exclude} exclude`}</s-badge>
              {counts.unclassified > 0 ? (
                <s-badge tone="neutral">{`${counts.unclassified} not analyzed`}</s-badge>
              ) : null}
            </s-stack>

            {/* ── THE GROUPS THE ANALYSIS PRODUCED ────────────────────────────
                Above the table, because a merchant reads the structure their
                campaign will launch with before auditing the rows behind it. */}
            <AdGroupsPanel
              rows={rows}
              campaignLandingPage={settings.landingPageUrl ?? null}
              busyIds={busyIds}
              disabled={disabled}
              onToggleGroup={(ids, enabled) => void setEnabled(ids, enabled)}
              onToggleKeyword={(row, enabled) => void setEnabled([row._id], enabled)}
            />

            {rows.length === 0 ? (
              <s-box padding="large-200" border="base" borderRadius="base">
                <s-stack gap="small-200" alignItems="center">
                  <s-heading>No keywords yet</s-heading>
                  <s-paragraph color="subdued">
                    Add them manually or upload a Keyword Planner CSV. Both go through the same normalizer, so the table reads the same either way.
                  </s-paragraph>
                </s-stack>
              </s-box>
            ) : (
              <KeywordsTable
                rows={rows}
                currencyCode={settings.currencyCode}
                busyIds={busyIds}
                disabled={disabled}
                allChecked={allChecked}
                onToggle={(row, enabled) => void setEnabled([row._id], enabled)}
                onToggleAll={(enabled) =>
                  void setEnabled(
                    rows.filter((row) => row.isSeed !== true).map((row) => row._id),
                    enabled,
                  )
                }
                onDelete={(row) => void remove(row)}
              />
            )}

            <NegativesPanel negatives={negatives} />

            {/* ── CONTINUE, WITHIN REACH ─────────────────────────────────────
                The header's Continue is at the top of a page that can run to
                hundreds of rows. This is the SAME action through the SAME
                handler — one gate, one confirmation. */}
            {rows.length > 0 ? (
              <s-box padding="base" border="base" borderRadius="base" background="subdued">
                <s-stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
                  <s-text color="subdued">
                    {continueBlocker ??
                      `${launchable} keyword${launchable === 1 ? "" : "s"} selected — ready for ad copy.`}
                  </s-text>
                  <s-button
                    variant={continueBlocker === null ? "primary" : "secondary"}
                    disabled={continueBlocker !== null || busy !== "idle" || manualSaving}
                    loading={busy === "continue"}
                    onClick={requestContinue}
                  >
                    Continue to ad copy
                  </s-button>
                </s-stack>
              </s-box>
            ) : null}
          </s-stack>
        </s-section>
      </s-stack>
    </s-page>
  );
}


/** One sentence covering written / duplicate / rejected / excluded counts. */
function describeIngest(
  verb: string,
  body: {
    written: number;
    duplicates?: unknown[];
    rejected?: unknown[];
    excluded?: unknown[];
  },
): string {
  const parts = [`${body.written} keyword${body.written === 1 ? "" : "s"} ${verb}.`];
  const dupes = body.duplicates?.length ?? 0;
  const rejected = body.rejected?.length ?? 0;
  const excluded = body.excluded?.length ?? 0;
  if (dupes > 0) parts.push(`${dupes} were already here.`);
  if (rejected > 0) parts.push(`${rejected} could not be used.`);
  if (excluded > 0) parts.push(`${excluded} were filtered out.`);
  return parts.join(" ");
}
