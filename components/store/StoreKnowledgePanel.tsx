"use client";

import { useCallback, useState } from "react";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import {
  assessReadQuality,
  thinReadMessage,
  type ReadQuality,
} from "@/lib/store/read-quality";

// ─────────────────────────────────────────────────────────────────────────────
// PHASE 5: rebuilt in Polaris web components from the SaaS
// `components/store/StoreKnowledgePanel.tsx`. The types, helpers, state and every step
// handler below are the SaaS code unchanged; only the markup is redrawn (CLAUDE.md §1).
// Forced changes: the routes are `/api/store/...` (the workspace comes from the session,
// S3), there is no `workspaceId` prop, and the read history is an `s-table` instead of a
// `<details>` list. The store URL is the shop's primary domain (S8).
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// STORE KNOWLEDGE, in the workspace settings.
//
//     Read the website → confirm what it sells → keep the seed terms → switch on
//
// ── THIS PANEL DECIDES NOTHING ──
//
// Every refusal, every message and every state it renders comes from the API. It
// does not re-derive "is this ready", "which step comes next" or "is the data
// live" from a status string, because the sentence a merchant reads and the
// sentence the server enforces have to be one sentence. That is the same rule
// the two connection panels follow, and the reason the Meta one has a test
// asserting it never re-decides its own availability.
//
// ── WHY THE LIVE DATA STAYS ON SCREEN THROUGHOUT A RECRAWL ──
//
// Because it is still live. A recrawl writes to a NEW row and the activation
// pointer does not move until the last step succeeds, so "an attempt failed" and
// "your information is live" are BOTH true at once — and the badge cannot
// collapse them into one word. It reports what is serving RIGHT NOW, and a
// stalled attempt is stated separately beneath it. Showing "Failed" over data
// that is still working would be the more alarming of the two lies.
//
// ── NOTHING IS FETCHED ON MOUNT (decision D24) ──
//
// The first render's data arrives as a PROP, loaded by the settings page's
// server component from `loadPublicStoreKnowledge` — the same function the GET
// route calls, so there is one implementation and not two. This panel re-fetches
// only after an action it performed, which is a click handler rather than an
// effect.
//
// The rule is this project's own and it was enforced by lint: the first version
// of the Google picker fetched inside a `useEffect` and
// `react-hooks/set-state-in-effect` refused it. The rule was right — both
// reference projects independently arrived at "no data fetching inside a React
// effect" — and here it also removes a request waterfall for data the server
// already had.
//
// Every METERED step — the crawl, the niche suggestion, the seed generation —
// happens on an explicit click, never on a render (§3.6.5: a page load never
// spends).
// ─────────────────────────────────────────────────────────────────────────────

interface HistoryRow {
  id: string;
  crawledAt: string;
  trigger: string;
  status: string;
  isCurrent: boolean;
  failedStep: string | null;
  error: string | null;
  niche: string | null;
  seedCount: number;
  pageCount: number | null;
  productCount: number | null;
}

export interface StoreKnowledgeResponse {
  profile: {
    storeUrl: string;
    storeName: string | null;
    logoUrl: string | null;
    niche: string | null;
    nicheSource: string | null;
    brandTone: string | null;
    brandVoice: string | null;
    targetAudience: string | null;
    crawledAt: string | null;
    activeCrawlIssue: string | null;
  } | null;
  active: {
    id: string;
    crawledAt: string;
    seeds: string[];
    pageCount: number | null;
    productCount: number | null;
    discoveredUrlCount: number | null;
    promptBlockChars: number;
    productsUsed: number | null;
    brandIdentityMissing: boolean;
  } | null;
  pending: {
    id: string;
    status: string;
    failedStep: string | null;
    error: string | null;
    resumeStep: string | null;
    hasSnapshot: boolean;
    niche: string | null;
    seedCandidates: string[];
    seeds: string[];
  } | null;
  history: HistoryRow[];
  websiteUrl: string;
  businessKind: string;
  websiteUrlChanged: boolean;
  configured: { crawler: boolean; ai: boolean };
}

/** What the human is being asked for right now. `null` = nothing in progress. */
type Stage =
  | { kind: "niche"; suggestion: string | null; requiresInput: boolean; readItems: string[] }
  | { kind: "seeds"; candidates: string[] };

/**
 * FIXED, UNAMBIGUOUS UTC — never `toLocaleString()`.
 *
 * This is a client component whose buttons only work once hydrated, and
 * `toLocaleString` renders differently on the server and in the browser
 * ("08/09/2026, 11:49:22" vs "9/8/2026, 11:49:22 AM"). That mismatch is a
 * HYDRATION ERROR, which in a panel like this is not cosmetic — it can leave the
 * controls dead. The Meta panel hit exactly this and was fixed the same way.
 */
function utc(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "—";
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`
  );
}

/**
 * The ONE badge shown against store knowledge. See the header for why it reports
 * what is serving rather than what last happened.
 */
function knowledgeBadge(
  running: boolean,
  hasActive: boolean,
  hasPending: boolean,
): { label: string; tone: "info" | "success" | "warning" | "neutral" } {
  if (running) return { label: "Updating", tone: "info" };
  if (hasActive) return { label: "Live", tone: "success" };
  if (hasPending) return { label: "Unfinished", tone: "warning" };
  return { label: "Not read yet", tone: "neutral" };
}

async function post<T>(url: string, body?: unknown): Promise<{ res: Response; body: T }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  return { res, body: (await res.json().catch(() => ({}))) as T };
}

export function StoreKnowledgePanel({
  initial,
}: {
  /** Loaded on the server for the first render — see the header (D24). */
  initial: StoreKnowledgeResponse;
}) {
  const base = `/api/store`;

  const [data, setData] = useState<StoreKnowledgeResponse>(initial);
  const [running, setRunning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage | null>(null);
  const [niche, setNiche] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  /** What the last read of this session found (it can recognise a password page). */
  const [readQuality, setReadQuality] = useState<ReadQuality | null>(null);

  /**
   * Re-read after an action THIS panel performed. Never on mount — see the
   * header. A failed refresh leaves the last known state on screen rather than
   * blanking it, because what it describes is still true.
   */
  const load = useCallback(async () => {
    try {
      const res = await fetch(base);
      if (!res.ok) return;
      setData((await res.json()) as StoreKnowledgeResponse);
    } catch {
      // Swallowed deliberately: the action's own outcome has already been
      // reported, and "could not refresh the panel" on top of it would be a
      // second, less useful message about a display concern.
    }
  }, [base]);

  /**
   * Step 1–2: start (or continue) an attempt, then read the website, then ask
   * what it sells.
   *
   * SEQUENTIAL AND FAIL-FAST. Each step depends on the one before, and stopping
   * at the first failure is what leaves a RESUMABLE row rather than a
   * half-written one. The live knowledge stays live throughout — activation
   * happens only in the last step, and only when everything it needs is present.
   */
  const startRead = async () => {
    setError(null);
    setNotice(null);
    setStage(null);

    try {
      setRunning("Starting");
      const start = await post<{
        error?: string;
        resumed?: boolean;
        nicheCarriedForward?: string | null;
      }>(`${base}/recrawl`);
      if (!start.res.ok) {
        setError(start.body.error ?? "Could not start a read.");
        return;
      }
      if (start.body.resumed) {
        setNotice("Continuing the last attempt — the steps that already worked are not repeated.");
      }

      setRunning("Reading the website");
      const crawl = await post<{
        error?: string;
        alreadyCrawled?: boolean;
        readQuality?: ReadQuality;
      }>(`${base}/crawl`);
      if (!crawl.res.ok) {
        setError(crawl.body.error ?? "Could not read the website.");
        return;
      }
      setReadQuality(crawl.body.readQuality ?? null);
      if (crawl.body.alreadyCrawled) {
        setNotice("The website was already read for this attempt — nothing was re-crawled.");
      }

      setRunning("Working out what this business sells");
      const step = await post<{
        error?: string;
        suggestion?: { niche: string } | null;
        current?: { niche: string } | null;
        requiresInput?: boolean;
        readItems?: string[];
      }>(`${base}/niche`);
      if (!step.res.ok) {
        setError(step.body.error ?? "Could not work out what this business sells.");
        return;
      }

      const suggested = step.body.current?.niche ?? step.body.suggestion?.niche ?? null;
      setNiche(suggested ?? "");
      setStage({
        kind: "niche",
        suggestion: step.body.suggestion?.niche ?? null,
        requiresInput: step.body.requiresInput === true,
        readItems: step.body.readItems ?? [],
      });
    } catch {
      setError("Network error — the information this business already has is unchanged.");
    } finally {
      setRunning(null);
      await load();
    }
  };

  /** The opt-in model tier. Persists nothing — the answer lands in the field. */
  const suggestWithAi = async () => {
    setError(null);
    setRunning("Asking AI what this business sells");
    try {
      const result = await post<{ error?: string; generated?: string | null }>(`${base}/niche`, {
        generate: true,
      });
      if (!result.res.ok || !result.body.generated) {
        setError(result.body.error ?? "No usable suggestion came back. Describe it yourself.");
        return;
      }
      setNiche(result.body.generated);
      setNotice("Suggested from what was read. Edit it if it is not right, then confirm.");
    } catch {
      setError("Could not reach the AI service. Type it instead.");
    } finally {
      setRunning(null);
    }
  };

  /** Step 2–3: confirm the niche, then generate the seed terms. */
  const confirmNiche = async () => {
    setError(null);
    setNotice(null);
    try {
      setRunning("Saving what this business sells");
      const saved = await post<{ error?: string }>(`${base}/niche`, {
        niche: niche.trim(),
        confirm: true,
      });
      if (!saved.res.ok) {
        setError(saved.body.error ?? "Could not save that.");
        return;
      }

      setRunning("Working out seed terms");
      const seeds = await post<{ error?: string; candidates?: string[]; seeds?: string[] }>(
        `${base}/seeds`,
      );
      if (!seeds.res.ok) {
        setError(seeds.body.error ?? "Could not work out seed terms.");
        return;
      }

      setSelected(seeds.body.seeds ?? []);
      setStage({ kind: "seeds", candidates: seeds.body.candidates ?? [] });
    } catch {
      setError("Network error — the information this business already has is unchanged.");
    } finally {
      setRunning(null);
      await load();
    }
  };

  /** Step 3–4: save the selection, then switch the new knowledge on. */
  const saveAndActivate = async () => {
    setError(null);
    setNotice(null);
    try {
      setRunning("Saving the seed terms");
      const saved = await post<{ error?: string }>(`${base}/seeds`, { seeds: selected });
      if (!saved.res.ok) {
        setError(saved.body.error ?? "Could not save the seed terms.");
        return;
      }

      setRunning("Switching it on");
      const activated = await post<{ error?: string }>(`${base}/activate`);
      if (!activated.res.ok) {
        setError(activated.body.error ?? "Could not switch the new information on.");
        return;
      }

      setStage(null);
      setNotice("This business's store information has been updated.");
    } catch {
      setError("Network error — the information this business already has is unchanged.");
    } finally {
      setRunning(null);
      await load();
    }
  };

  const busy = running !== null;
  const active = data.active;
  const pending = data.pending;
  const profile = data.profile;
  const badge = knowledgeBadge(busy, active !== null, pending !== null);
  const configured = data.configured;
  const canRead = configured.crawler && configured.ai;

  const storeUrl = profile?.storeUrl ?? data.websiteUrl;

  // A finished read that found almost nothing (one page, no items) is not a stuck one. The
  // session's own read knows more (it can spot a password page); after a reload only the
  // stored counts are left. Reported in words, never re-decided: the server owns the verdict.
  const pendingRow = pending ? data.history.find((row) => row.id === pending.id) : undefined;
  const pendingQuality: ReadQuality =
    readQuality?.thin
      ? readQuality
      : pendingRow
        ? assessReadQuality({
            pageCount: pendingRow.pageCount,
            productCount: pendingRow.productCount,
          })
        : { thin: false, passwordProtected: false };
  const showThinNotice = pendingQuality.thin && pending?.hasSnapshot === true && !active;

  return (
    <s-section heading="Store information">
      <s-stack gap="base">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-badge tone={badge.tone}>{badge.label}</s-badge>
          {busy ? <s-spinner accessibilityLabel="Working" size="base" /> : null}
        </s-stack>
        <s-paragraph>
          Read once from your store&apos;s own website, and reused by keyword research, ad copy and
          campaigns. Nothing here is shared with, or read from, any other store.
        </s-paragraph>

        {!canRead ? (
          <s-banner tone="warning" heading="Reading a website is not configured on this deployment">
            <s-paragraph>
              {!configured.crawler && !configured.ai
                ? "Neither the website reader nor the AI service is configured, so nothing can be read yet."
                : !configured.crawler
                  ? "The website reader is not configured, so nothing can be crawled yet."
                  : "The AI service is not configured, and it is what turns the crawled pages into products and seed terms."}{" "}
              Any information this store already has is unaffected.
            </s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        <s-stack direction="inline" gap="base" alignItems="center">
          {profile?.logoUrl ? (
            <s-thumbnail src={profile.logoUrl} alt="" size="small" />
          ) : (
            <s-icon type="globe" />
          )}
          <s-stack gap="small-200">
            <s-text type="strong">{profile?.storeName ?? storeUrl}</s-text>
            <s-link href={storeUrl} target="_blank">
              {storeUrl}
            </s-link>
            <s-text color="subdued">
              {busy
                ? `${running}…`
                : active
                  ? `Last read ${utc(active.crawledAt)}`
                  : "No read has finished yet."}
            </s-text>
          </s-stack>
        </s-stack>

        {data.websiteUrlChanged ? (
          <s-banner tone="info" heading="Your store's primary domain has changed">
            <s-paragraph>
              The information below was read from {profile?.storeUrl}, and the primary domain is
              now {data.websiteUrl}. Recrawl to read the new one.
            </s-paragraph>
          </s-banner>
        ) : null}

        <s-stack gap="small-300">
          <FieldRow label="What this store sells">
            {profile?.niche ? (
              <s-text>
                {profile.niche}
                {profile.nicheSource === "derived"
                  ? " · derived from your pages"
                  : profile.nicheSource === "user_confirmed"
                    ? " · you confirmed this"
                    : profile.nicheSource === "merchant"
                      ? " · you entered this"
                      : ""}
              </s-text>
            ) : (
              <NotSourced />
            )}
          </FieldRow>
          <FieldRow label="Business type">
            {data.businessKind === "ecommerce" ? (
              <s-text>Sells products · derived from your pages</s-text>
            ) : data.businessKind === "services" ? (
              <s-text>Sells services · derived from your pages</s-text>
            ) : (
              <s-text color="subdued">
                {active ? "the pages read did not say either way" : "not worked out yet"}
              </s-text>
            )}
          </FieldRow>
          <FieldRow label="Brand tone">
            {profile?.brandTone ? <s-text>{profile.brandTone}</s-text> : <NotSourced />}
          </FieldRow>
          <FieldRow label="Brand voice">
            {profile?.brandVoice ? <s-text>{profile.brandVoice}</s-text> : <NotSourced />}
          </FieldRow>
          <FieldRow label="Target audience">
            {profile?.targetAudience ? <s-text>{profile.targetAudience}</s-text> : <NotSourced />}
          </FieldRow>
        </s-stack>

        {active ? (
          <s-grid gridTemplateColumns="repeat(auto-fit, minmax(8rem, 1fr))" gap="base">
            <Metric value={active.pageCount} label="pages read" />
            <Metric value={active.productCount} label="products or services" />
            <Metric value={active.discoveredUrlCount} label="URLs found" />
            <Metric value={active.seeds.length} label="seed terms" />
          </s-grid>
        ) : null}

        {active && active.brandIdentityMissing ? (
          <s-paragraph>
            No brand identity could be read from this website. That is common and blocks nothing —
            the logo, tone and audience are simply not available for ad copy.
          </s-paragraph>
        ) : null}

        {active && active.seeds.length > 0 ? (
          <s-stack gap="small-200">
            <s-text color="subdued">Seed terms every keyword search for this store starts from</s-text>
            <s-stack direction="inline" gap="small-200">
              {active.seeds.map((seed) => (
                <s-chip key={seed}>{seed}</s-chip>
              ))}
            </s-stack>
          </s-stack>
        ) : null}

        {pending && !busy && stage === null ? (
          <s-banner
            tone="warning"
            heading={
              pending.status === "failed"
                ? `An earlier read stopped at the "${pending.failedStep ?? pending.resumeStep}" step`
                : "A read is unfinished"
            }
          >
            <s-paragraph>
              {pending.error ? `${pending.error} ` : ""}
              {pending.resumeStep === "niche"
                ? "The website was read. The next step needs you: say what this store sells. "
                : pending.resumeStep === "seeds"
                  ? "The website was read and its category is saved. The next step needs you: choose the seed terms. "
                  : ""}
              {active
                ? "The information above is still live and still being used. Continuing will not repeat the steps that already worked."
                : "Continuing will not repeat the steps that already worked."}
            </s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {showThinNotice ? (
          <s-banner tone="info" heading="The website read found very little">
            <s-paragraph>{thinReadMessage(pendingQuality)}</s-paragraph>
          </s-banner>
        ) : null}

        {stage?.kind === "niche" ? (
          <s-box padding="base" background="subdued" borderRadius="base">
            <s-stack gap="base">
              <s-text-field
                label="What does this store sell?"
                details={
                  stage.requiresInput
                    ? pendingQuality.thin
                      ? "The website gave too little to work this out, so this one needs your words."
                      : "The pages that were read do not agree on a single category, so this one needs your words."
                    : "Confirm the suggestion, or edit it. It is stored and reused as this store's category everywhere later."
                }
                value={niche}
                maxLength={120}
                placeholder="handmade ceramics, outdoor gear, …"
                disabled={busy}
                onInput={(e) => setNiche(e.currentTarget.value)}
              />
              {stage.readItems.length > 0 ? (
                <s-text color="subdued">Read from the site: {stage.readItems.join(", ")}</s-text>
              ) : null}
              <s-stack direction="inline" gap="small-200">
                <s-button
                  variant="primary"
                  icon="check"
                  onClick={() => void confirmNiche()}
                  loading={busy}
                  disabled={busy || niche.trim().length === 0}
                >
                  Confirm and continue
                </s-button>
                <s-button variant="secondary" icon="magic" onClick={() => void suggestWithAi()} disabled={busy}>
                  Work it out with AI
                </s-button>
                <s-button variant="tertiary" onClick={() => setStage(null)} disabled={busy}>
                  Cancel
                </s-button>
              </s-stack>
            </s-stack>
          </s-box>
        ) : null}

        {stage?.kind === "seeds" ? (
          <s-box padding="base" background="subdued" borderRadius="base">
            <s-stack gap="base">
              <s-stack gap="small-200">
                <s-text type="strong">Which lines should keyword research cover?</s-text>
                <s-paragraph>
                  Each one is expanded separately later, so a line you leave out gets no keywords
                  at all. Pick the ones this store actually wants to advertise.
                </s-paragraph>
              </s-stack>
              <s-stack gap="small-200">
                {stage.candidates.map((candidate) => (
                  <s-checkbox
                    key={candidate}
                    label={candidate}
                    checked={selected.includes(candidate)}
                    disabled={busy}
                    onChange={() =>
                      setSelected((current) =>
                        current.includes(candidate)
                          ? current.filter((s) => s !== candidate)
                          : [...current, candidate],
                      )
                    }
                  />
                ))}
              </s-stack>
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-button
                  variant="primary"
                  icon="check"
                  onClick={() => void saveAndActivate()}
                  loading={busy}
                  disabled={busy || selected.length === 0}
                >
                  Save and switch on
                </s-button>
                <s-button variant="tertiary" onClick={() => setStage(null)} disabled={busy}>
                  Cancel
                </s-button>
                <s-text color="subdued">
                  {selected.length} of {stage.candidates.length} selected
                </s-text>
              </s-stack>
            </s-stack>
          </s-box>
        ) : null}

        {notice ? (
          <s-banner tone="success">
            <s-paragraph>{notice}</s-paragraph>
          </s-banner>
        ) : null}
        {error ? (
          <s-banner tone="critical" heading="That did not finish">
            <s-paragraph>{error}</s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {stage === null ? (
          <s-stack gap="small-200">
            <s-stack direction="inline">
              <s-button
                variant="secondary"
                icon="globe"
                onClick={() => void startRead()}
                loading={busy}
                disabled={busy || !canRead}
              >
                {busy
                  ? "Reading…"
                  : pending
                    ? "Continue the unfinished read"
                    : active
                      ? "Recrawl store"
                      : "Read this website"}
              </s-button>
            </s-stack>
            <s-text color="subdued">
              {active
                ? "The information above stays live and in use until a new read finishes successfully."
                : "Reads the pages of your store's own website. Nothing is sent to any other store."}
            </s-text>
          </s-stack>
        ) : null}

        {data.history.length > 0 ? (
          <s-stack gap="small-200">
            <s-heading>Read history ({data.history.length})</s-heading>
            <s-table>
              <s-table-header-row>
                <s-table-header>Read</s-table-header>
                <s-table-header>Outcome</s-table-header>
                <s-table-header format="numeric">Pages</s-table-header>
                <s-table-header format="numeric">Items</s-table-header>
                <s-table-header format="numeric">Seeds</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {data.history.map((row) => (
                  <s-table-row key={row.id}>
                    <s-table-cell>{utc(row.crawledAt)}</s-table-cell>
                    <s-table-cell>
                      {row.isCurrent ? (
                        <s-badge tone="success">Live now</s-badge>
                      ) : row.status === "failed" ? (
                        <s-badge tone="critical">{`Stopped at ${row.failedStep ?? "?"}`}</s-badge>
                      ) : row.status === "active" ? (
                        <s-badge>Replaced</s-badge>
                      ) : (
                        <s-badge tone="warning">Unfinished</s-badge>
                      )}
                    </s-table-cell>
                    <s-table-cell>{row.pageCount != null ? String(row.pageCount) : "—"}</s-table-cell>
                    <s-table-cell>{row.productCount != null ? String(row.productCount) : "—"}</s-table-cell>
                    <s-table-cell>{row.seedCount > 0 ? String(row.seedCount) : "—"}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
            <s-text color="subdued">Every read is kept. Recrawling never deletes a previous one.</s-text>
          </s-stack>
        ) : null}
      </s-stack>
    </s-section>
  );
}

function FieldRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <s-grid gridTemplateColumns="12rem 1fr" gap="base">
      <s-text color="subdued">{label}</s-text>
      {children}
    </s-grid>
  );
}

function Metric({ value, label }: { value: number | null; label: string }) {
  return (
    <s-box padding="base" background="subdued" borderRadius="base">
      <s-stack gap="small-300">
        <s-heading>{value == null ? "—" : value.toLocaleString("en-GB")}</s-heading>
        <s-text color="subdued">{label}</s-text>
      </s-stack>
    </s-box>
  );
}

function NotSourced() {
  return <s-text color="subdued">not found on this website</s-text>;
}
