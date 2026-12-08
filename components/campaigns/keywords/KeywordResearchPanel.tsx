"use client";

import { useUnsavedChangesWarning } from "@/components/polaris/useUnsavedChangesWarning";
import { useToast } from "@/components/polaris/useToast";
import { useRef, useState, type ReactNode } from "react";
import { SearchableSelect } from "@/components/polaris/SearchableSelect";
import { GlossaryTip } from "@/components/polaris/GlossaryTip";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import { GEO_TARGET_OPTIONS, countryFlagEmoji } from "@/lib/google-ads/geo";
import { ANALYZE_BATCH_SIZE } from "@/lib/keywords/analyze-batch";
import {
  analyzeCtaLabel,
  describeAnalysisEstimate,
} from "@/lib/keywords/analysis-progress";
import {
  MANUAL_SAVE_CHUNK_SIZE,
  MANUAL_LARGE_LIST_THRESHOLD,
  chunkManualKeywords,
  estimateAnalysis,
  parseManualKeywords,
} from "@/lib/keywords/manual-keywords";
import { ManualKeywordChips } from "./ManualKeywordChips";
import type { ResearchSettings } from "./types";
import type { GlossaryId } from "@/lib/ui/glossary";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/keywords/
// KeywordResearchPanel.tsx. State, handlers, chunked save, cancel hook and copy are the
// SaaS's. Changed only where the conversion forces it:
//   · no `workspaceId` prop (S3): requests go to `/api/pipelines/${pipelineId}/…`;
//   · the hidden file input + "Choose Keyword Planner CSV" button is an `s-drop-zone`
//     (a `key` bump clears it, where the SaaS reset `input.value`);
//   · number/text inputs are `s-number-field` / `s-text-field`, the textarea is
//     `s-text-area`, the market `Combobox` is the shared `SearchableSelect`, `InfoTip`
//     is `GlossaryTip`, the inline error box is `ProblemBanner`, the notes and the
//     live-progress strip are `s-banner`s (Polaris draws its own spinner/icons).
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// KEYWORD RESEARCH — the reference's `PlannerImportPanel` card, adapted.
//
// Structure, wording and behaviour are the reference's: the settings grid, the
// "Calculated once your keywords are in" note, the CSV / Analyze / store / manual
// button row, and the manual paste block with derived chips.
//
// ── THE CHIPS ARE DERIVED FROM THE TEXTAREA, NOT STORED ──
//
// What is listed is exactly what gets sent, and removing a chip edits the text.
// A separately held list would drift from the paste the moment either was edited
// on its own, and the merchant would submit something other than what they read.
//
// ── A LARGE PASTE IS SAVED IN CHUNKS, AND ONLY THE FIRST REPLACES ──
//
// `append: i > 0`, exactly as the reference sends it. Sending every chunk as a
// replacement leaves only the last `MANUAL_SAVE_CHUNK_SIZE` keywords of a large
// paste — and the response still reads like a successful save.
// ─────────────────────────────────────────────────────────────────────────────

export interface ResearchSettingsDraft {
  budgetDaily: string;
  bidCap: string;
  targetCpl: string;
  targetRoas: string;
  locationCode: string;
  productCategory: string;
  aov: string;
}

export function KeywordResearchPanel({
  pipelineId,
  settings,
  locked,
  busy,
  analyzing,
  onManualSavingChange,
  manualCancelRef,
  unclassified,
  progressLine,
  onSaved,
  onImportCsv,
  onManualSaved,
  onAnalyze,
}: {
  pipelineId: string;
  settings: ResearchSettings;
  locked: boolean;
  busy: boolean;
  /** True only while the classification loop is in flight. */
  analyzing: boolean;
  /**
   * A manual save is in flight (or has finished). The Cancel control lives in the
   * page header beside "Continue to ad copy", so the workspace needs to know.
   */
  onManualSavingChange: (saving: boolean) => void;
  /** Set while a manual save runs; the header's confirmed Cancel calls it to stop that save. */
  manualCancelRef: { current: (() => void) | null };
  /** Keywords already saved and not yet classified — what Analyze would work on. */
  unclassified: number;
  /**
   * The run's own measured progress, computed by the workspace from the route's
   * counts. Null before the first batch lands, which is exactly when the
   * up-front estimate below is the only figure worth showing.
   */
  progressLine: string | null;
  onSaved: () => void | Promise<void>;
  /** Resolves "cancelled" when the merchant stopped the upload. */
  onImportCsv: (file: File) => Promise<void | "cancelled">;
  /** Called once every chunk has been written, with what the server reported. */
  onManualSaved: (written: number) => void | Promise<void>;
  onAnalyze: () => void | Promise<void>;
}) {
  const base = `/api/pipelines/${pipelineId}`;
  const isLeads = settings.objective === "leads";

  // Bumped to clear the drop zone (the SaaS reset the file input's value).
  const [dropKey, setDropKey] = useState(0);
  const [file, setFile] = useState<File | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualText, setManualText] = useState("");
  const [savingSettings, setSavingSettings] = useState(false);
  const [saveResult, setSaveResult] = useState<"none" | "saved" | "error">("none");
  const [manualSaved, setManualSaved] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const manualAbort = useRef<AbortController | null>(null);
  const manualCancelled = useRef(false);

  const [draft, setDraft] = useState<ResearchSettingsDraft>(() => ({
    budgetDaily: micros(settings.budgetDailyMicros),
    bidCap: micros(settings.bidCapMicros),
    targetCpl: micros(settings.targetCplMicros),
    targetRoas: settings.targetRoas != null ? String(settings.targetRoas) : "",
    locationCode: settings.locationCode != null ? String(settings.locationCode) : "",
    productCategory: settings.productCategory ?? "",
    aov: micros(settings.aovMicros),
  }));

  const dirty =
    draft.budgetDaily !== micros(settings.budgetDailyMicros) ||
    draft.bidCap !== micros(settings.bidCapMicros) ||
    draft.targetCpl !== micros(settings.targetCplMicros) ||
    draft.targetRoas !== (settings.targetRoas != null ? String(settings.targetRoas) : "") ||
    draft.locationCode !== (settings.locationCode != null ? String(settings.locationCode) : "") ||
    draft.aov !== micros(settings.aovMicros);
  // Pasted keywords that have not been saved yet are work too.
  useUnsavedChangesWarning(dirty || manualText.trim().length > 0);
  const toast = useToast();

  const manualParsed = parseManualKeywords(manualText);
  // Derived from the ACTUAL count, so it moves as chips are added or removed.
  const manualEstimate = estimateAnalysis(manualParsed.keywords.length);
  const manualIsLarge = manualParsed.keywords.length >= MANUAL_LARGE_LIST_THRESHOLD;
  const manualChunks = Math.ceil(manualParsed.keywords.length / MANUAL_SAVE_CHUNK_SIZE);
  const manualBatches = Math.ceil(manualParsed.keywords.length / ANALYZE_BATCH_SIZE);

  function removeManualKeyword(keyword: string) {
    // Edits the TEXT, because the chips are derived from it.
    setManualText((text) =>
      text
        .split(/[\n,;\t]/)
        .filter((piece) => piece.trim().toLowerCase() !== keyword.toLowerCase())
        .join("\n"),
    );
  }

  function clearFile() {
    setFile(null);
    setDropKey((k) => k + 1);
  }

  async function saveSettings() {
    setSavingSettings(true);
    setSaveResult("none");
    setError(null);
    try {
      const res = await fetch(base, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          budgetDailyMicros: toMicros(draft.budgetDaily),
          bidCapMicros: toMicros(draft.bidCap),
          targetCplMicros: toMicros(draft.targetCpl),
          targetRoas: draft.targetRoas.trim() === "" ? null : Number(draft.targetRoas),
          locationCode: draft.locationCode === "" ? null : Number(draft.locationCode),
          aovMicros: toMicros(draft.aov),
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? "Could not save — please retry.");
        setSaveResult("error");
        return;
      }
      setSaveResult("saved");
      toast.notify({ id: "save:research", tone: "success", title: "Research settings saved" });
      await onSaved();
    } finally {
      setSavingSettings(false);
    }
  }

  async function submitManual() {
    if (manualParsed.keywords.length === 0) return;
    setError(null);
    const chunks = chunkManualKeywords(manualParsed.keywords);
    let written = 0;
    setManualSaved({ done: 0, total: manualParsed.keywords.length });
    manualCancelled.current = false;
    // The header's confirmed Cancel reaches this save through the ref.
    manualCancelRef.current = () => {
      manualCancelled.current = true;
      manualAbort.current?.abort();
    };
    onManualSavingChange(true);

    try {
      for (let i = 0; i < chunks.length; i += 1) {
        if (manualCancelled.current) break;
        const controller = new AbortController();
        manualAbort.current = controller;
        let res: Response;
        try {
          res = await fetch(`${base}/keywords/manual`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: controller.signal,
            body: JSON.stringify({
              text: chunks[i].join("\n"),
              // ONLY THE FIRST CHUNK MAY CLEAR what was there before.
              append: i > 0,
            }),
          });
        } catch (err) {
          if (manualCancelled.current) break;
          throw err;
        }
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          setError(body?.error ?? `Saving stopped at batch ${i + 1}. What was saved is kept.`);
          break;
        }
        const body = (await res.json()) as { written?: number };
        written += body.written ?? 0;
        setManualSaved({ done: Math.min((i + 1) * MANUAL_SAVE_CHUNK_SIZE, manualParsed.keywords.length), total: manualParsed.keywords.length });
      }
      if (manualCancelled.current) {
        // Chunks already written are kept; the text stays so it can be re-sent.
        await onManualSaved(written);
        setError(
          written > 0
            ? `Cancelled. ${written} keyword${written === 1 ? " was" : "s were"} already saved and kept; the rest were not saved.`
            : "Cancelled. No keywords were saved.",
        );
        return;
      }
      setManualText("");
      await onManualSaved(written);
      // "Check & Analyze Keywords" — the analysis is the second half of the name.
      await onAnalyze();
    } finally {
      manualAbort.current = null;
      manualCancelRef.current = null;
      onManualSavingChange(false);
      setManualSaved(null);
    }
  }

  const marketOptions = GEO_TARGET_OPTIONS.map((option) => ({
    value: String(option.code),
    label: `${countryFlagEmoji(option.countryCode)}  ${option.name}`,
    hint: option.countryCode,
  }));

  const disabled = locked || busy || savingSettings || manualSaved !== null;
  // Over what is LEFT to classify, not the whole table — re-running Analyze on
  // a finished set is not another five minutes' work.
  const unclassifiedEstimate = describeAnalysisEstimate(unclassified);

  return (
    <s-section heading="Keyword research">
      <s-stack gap="base">
        <s-paragraph color="subdued">
          {`Upload a CSV export from Keyword Planner, or add keywords yourself. Either way Claude analyzes them in batches of ${ANALYZE_BATCH_SIZE} — same scoring, funnel stages and ad groups.`}
        </s-paragraph>

        {/* ── the settings grid ─────────────────────────────────────────────── */}
        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(14rem, 1fr))" gap="base">
          <NumberField
            label={`Daily Budget${suffix(settings.currencyCode)}`}
            info="daily_budget"
            value={draft.budgetDaily}
            placeholder="500"
            disabled={disabled}
            onChange={(v) => setDraft((d) => ({ ...d, budgetDaily: v }))}
          />
          <NumberField
            label={`Bid Cap${suffix(settings.currencyCode)}`}
            info="bid_cap"
            value={draft.bidCap}
            placeholder="20"
            disabled={disabled}
            onChange={(v) => setDraft((d) => ({ ...d, bidCap: v }))}
          />
          {isLeads ? (
            <NumberField
              label={`Target Cost per Lead${suffix(settings.currencyCode)}`}
              info="target_cpl"
              value={draft.targetCpl}
              placeholder="e.g. 2000"
              disabled={disabled}
              onChange={(v) => setDraft((d) => ({ ...d, targetCpl: v }))}
              hint="Optional for a Leads campaign — it is what sizes the budget. Nothing derives it for you."
            />
          ) : (
            <NumberField
              label="Target ROAS"
              info="target_roas"
              value={draft.targetRoas}
              placeholder="3.0"
              disabled={disabled}
              onChange={(v) => setDraft((d) => ({ ...d, targetRoas: v }))}
            />
          )}

          <s-stack direction="inline" gap="small-300" alignItems="start">
            <SearchableSelect
              label="Target Market"
              value={draft.locationCode || null}
              onChange={(v) => setDraft((d) => ({ ...d, locationCode: v }))}
              options={marketOptions}
              disabled={disabled}
              placeholder="Choose later"
              searchPlaceholder="Search countries…"
              emptyText="No country matches"
            />
            <GlossaryTip term="target_market" />
          </s-stack>

          <TextField
            label="Product Category"
            info="product_category"
            value={draft.productCategory}
            placeholder="e.g. what you sell"
            // Read from store knowledge, which this step does not own — shown so the
            // scoring's input is visible, edited in setup.
            disabled
            hint={
              settings.productCategory
                ? `From what you told us at setup — "${settings.productCategory}". Edit it in setup if this campaign is narrower.`
                : "Not read from your store yet."
            }
            onChange={() => {}}
          />

          <NumberField
            label={`${isLeads ? "Value per Lead" : "Avg. Order Value"}${suffix(settings.currencyCode)}`}
            info={isLeads ? "value_per_lead" : undefined}
            value={draft.aov}
            placeholder={isLeads ? "e.g. 1000" : "e.g. 2500"}
            disabled={disabled}
            onChange={(v) => setDraft((d) => ({ ...d, aov: v }))}
            hint={
              isLeads
                ? "Optional for a Leads campaign — Target Cost per Lead is what sizes the budget."
                : undefined
            }
          />
        </s-grid>

        {dirty ? (
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-button loading={savingSettings} disabled={locked} onClick={() => void saveSettings()}>
              Save Changes
            </s-button>
            <s-text color="subdued">
              {savingSettings
                ? "Saving…"
                : "Unsaved changes. Saving updates this campaign only — your keywords are not re-analyzed."}
            </s-text>
          </s-stack>
        ) : saveResult !== "none" ? (
          <s-text tone={saveResult === "saved" ? "success" : "critical"}>
            {saveResult === "saved"
              ? "Settings saved — the next launch or relaunch uses these values."
              : "Could not save — please retry."}
          </s-text>
        ) : null}

        {/* NO BUDGET VERDICT BEFORE THE IMPORT. Multiplying the merchant's own
            guesses together and handing the result back looks exactly like evidence
            while containing none. The real verdict appears below once there are
            classified keywords with real bids to average. */}
        <s-box padding="small" background="subdued" borderRadius="base">
          <s-stack direction="inline" gap="small-200" alignItems="start">
            <s-icon type="info" />
            <s-paragraph color="subdued">
              <s-text type="strong">Calculated once your keywords are in:</s-text> your real average
              keyword CPC, the max affordable CPC, and — if they need changing — a recommended{" "}
              <s-text type="strong">Bid Cap</s-text> and <s-text type="strong">Daily Budget</s-text>{" "}
              you can apply in one click. Nothing above is estimated from these settings alone; it
              needs real bid data from your Keyword Planner CSV.
            </s-paragraph>
          </s-stack>
        </s-box>

        {error ? <ProblemBanner tone="critical" message={error} /> : null}

        {/* ── the three sources ─────────────────────────────────────────────── */}
        <s-stack gap="small-200">
          <s-drop-zone
            key={dropKey}
            label={file ? file.name : "Choose Keyword Planner CSV"}
            accessibilityLabel="Keyword Planner CSV"
            accept=".csv,.tsv"
            disabled={disabled}
            onChange={(event) => setFile(event.currentTarget.files?.[0] ?? null)}
          />
          {file ? (
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-text>{file.name}</s-text>
              <s-button
                variant="tertiary"
                icon="x"
                accessibilityLabel="Clear selected file"
                onClick={clearFile}
              />
            </s-stack>
          ) : null}
        </s-stack>

        <s-stack direction="inline" gap="base" alignItems="center">
          {/* ENABLED BY EITHER SOURCE OF WORK — a chosen CSV, or keywords already
              saved and unclassified. Gating on the file alone left a merchant
              with a full table of unanalyzed keywords and no way to press the
              button that analyzes them. */}
          <s-button
            variant="primary"
            icon="search"
            loading={analyzing}
            disabled={(!file && unclassified === 0) || disabled}
            onClick={async () => {
              if (file) {
                if ((await onImportCsv(file)) === "cancelled") return;
                clearFile();
              }
              // The button says Analyze, so it analyzes. In the reference the CSV
              // and manual buttons are both a save FOLLOWED BY the classification
              // run — not two steps the merchant has to know to take in order.
              await onAnalyze();
            }}
          >
            {analyzeCtaLabel(analyzing)}
          </s-button>

          <s-text color="subdued">or</s-text>

          <s-button icon="edit" disabled={locked} onClick={() => setManualOpen((v) => !v)}>
            Add Keywords Manually
          </s-button>
        </s-stack>

        {/* ── WHAT THE RUN IS DOING, BESIDE THE BUTTON THAT STARTED IT ─────────
            A spinner with no number beside it is indistinguishable from a frozen
            page, which is what a merchant reported. While a run is in flight this
            shows the route's own counts and a projection measured from the run's
            pace; before it starts, the up-front range from the per-keyword rate.
            Both come from `analysis-progress.ts` — this renders, it decides
            nothing. */}
        {analyzing ? (
          <s-banner tone="info" heading="Analyzing keywords">
            <s-stack direction="inline" gap="small-200" alignItems="start">
              <s-spinner size="base" accessibilityLabel="Analyzing keywords" />
              <s-paragraph>
                {progressLine ? `${progressLine} ` : "Starting the first batch… "}
                Each batch is saved as it finishes, so stopping here keeps the work done so far.
                Keep this page open.
              </s-paragraph>
            </s-stack>
          </s-banner>
        ) : unclassifiedEstimate ? (
          <s-text color="subdued">{unclassifiedEstimate}</s-text>
        ) : null}

        {/* ── the manual paste block ────────────────────────────────────────── */}
        {manualOpen ? (
          <s-box padding="base" background="subdued" borderRadius="base">
            <s-stack gap="base">
              <s-text-area
                label="Paste your keywords"
                value={manualText}
                onInput={(event) => setManualText(event.currentTarget.value)}
                rows={5}
                disabled={disabled}
                placeholder={
                  "shopify development\nhire shopify developer, shopify plus agency\necommerce website development"
                }
                details="One per line, or separated by commas — mixed is fine. Blank lines, spacing and duplicates are cleaned up for you. There is no limit on how many you paste; each run replaces the keywords your previous paste added."
              />

              <ManualKeywordChips
                keywords={manualParsed.keywords}
                duplicates={manualParsed.duplicates}
                onRemove={removeManualKeyword}
                onClearAll={() => setManualText("")}
              />

              {/* Unusable terms are NAMED rather than dropped in silence — a keyword
                  that vanishes with no word said is indistinguishable from one that
                  was never typed. */}
              {manualParsed.rejected.length > 0 ? (
                <s-banner tone="warning" heading={`${manualParsed.rejected.length} cannot be used:`}>
                  <s-unordered-list>
                    {manualParsed.rejected.map((rejected) => (
                      <s-list-item key={rejected.keyword}>
                        <s-text type="strong">&ldquo;{rejected.keyword}&rdquo;</s-text>
                        {` — ${rejected.reason}`}
                      </s-list-item>
                    ))}
                  </s-unordered-list>
                </s-banner>
              ) : null}

              {/* Not a refusal — a statement of scale. */}
              {manualIsLarge ? (
                <s-banner tone="info" heading={`${manualParsed.keywords.length.toLocaleString()} keywords is a large run.`}>
                  <s-paragraph>
                    {`They are saved in ${manualChunks.toLocaleString()} batches, then classified in ${manualBatches.toLocaleString()} batches of ${ANALYZE_BATCH_SIZE} — the same batching the CSV flow uses. Keep this page open; progress is shown per batch and you can resume if it is interrupted.`}
                  </s-paragraph>
                </s-banner>
              ) : null}

              <s-stack direction="inline" gap="base" alignItems="center">
                <s-button
                  variant="primary"
                  icon="search"
                  disabled={manualParsed.keywords.length === 0 || disabled}
                  loading={manualSaved !== null}
                  onClick={() => void submitManual()}
                >
                  Check &amp; Analyze Keywords
                </s-button>
                <s-paragraph color="subdued">
                  {manualSaved
                    ? `Saving — ${manualSaved.done.toLocaleString()} / ${manualSaved.total.toLocaleString()}`
                    : "Saves your keywords, then runs the same scoring, funnel staging and ad grouping as the CSV option."}
                  {manualEstimate && !manualSaved ? (
                    <>
                      {" "}
                      <s-text type="strong">{`Usually about ${manualEstimate.label}`}</s-text>
                      {` for ${manualParsed.keywords.length.toLocaleString()} ${manualParsed.keywords.length === 1 ? "keyword" : "keywords"} — a rough upper guide, not a deadline. Once it starts, the remaining time is recalculated from measured speed, and you can resume if it is interrupted.`}
                    </>
                  ) : null}
                </s-paragraph>
              </s-stack>
            </s-stack>
          </s-box>
        ) : null}
      </s-stack>
    </s-section>
  );
}

function suffix(currencyCode: string | null): string {
  return currencyCode ? ` (${currencyCode})` : "";
}

function micros(value: number | null | undefined): string {
  return typeof value === "number" ? String(value / 1_000_000) : "";
}

function toMicros(value: string): number | null {
  const n = Number(value.trim());
  if (!value.trim() || !Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 1_000_000);
}

function NumberField(props: {
  label: string;
  info?: GlossaryId;
  value: string;
  placeholder: string;
  disabled: boolean;
  hint?: string;
  onChange: (value: string) => void;
}) {
  return (
    <Fieldish label={props.label} info={props.info}>
      <s-number-field
        label={props.label}
        labelAccessibilityVisibility="exclusive"
        min={0}
        step={0.01}
        value={props.value}
        disabled={props.disabled}
        placeholder={props.placeholder}
        details={props.hint}
        onInput={(event) => props.onChange(event.currentTarget.value)}
      />
    </Fieldish>
  );
}

function TextField(props: {
  label: string;
  info?: GlossaryId;
  value: string;
  placeholder: string;
  disabled: boolean;
  hint?: string;
  onChange: (value: string) => void;
}) {
  return (
    <Fieldish label={props.label} info={props.info}>
      <s-text-field
        label={props.label}
        labelAccessibilityVisibility="exclusive"
        value={props.value}
        disabled={props.disabled}
        placeholder={props.placeholder}
        details={props.hint}
        onInput={(event) => props.onChange(event.currentTarget.value)}
      />
    </Fieldish>
  );
}

/** The SaaS label row (label + glossary tip) above a field whose own label is screen-reader only. */
function Fieldish({
  label,
  info,
  children,
}: {
  label: string;
  info?: GlossaryId;
  children: ReactNode;
}) {
  return (
    <s-stack gap="small-300">
      <s-stack direction="inline" gap="small-300" alignItems="center">
        <s-text type="strong">{label}</s-text>
        {info ? <GlossaryTip term={info} /> : null}
      </s-stack>
      {children}
    </s-stack>
  );
}
