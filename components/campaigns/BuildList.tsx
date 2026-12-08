import type { ReactNode } from "react";
import {
  CAMPAIGN_TYPE_LABELS,
  META_STAGE_LABELS,
  OBJECTIVE_LABELS,
  PIPELINE_STAGE_LABELS,
  formatMicros,
  formatRelative,
} from "@/components/ui/format";
import { liveHref } from "@/lib/ui/live-routes";
import { BuildRowActions, type BuildObjectiveOption } from "./BuildRowActions";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/BuildList.tsx.
// Rows, links, actions, stage labels and the sort are the SaaS's. Changed only where the
// conversion forces it:
//   · S3: no `workspaceId` / `className` props; links are `/app/pipelines/{id}` and, for
//     Meta, `/app/meta-pipelines/{id}` through `liveHref()` (Phase 8 — until that page
//     exists the name renders as text, never a link to nowhere).
//   · Markup: Card → `s-box`, the glyphs → `s-icon`, Badge → `s-badge`. The `rows` variant's
//     coloured status rail has no Polaris equivalent; the stage badge carries the same tone.
//     `StageBadge`'s `dot` is kept for its callers and has no visual of its own in Polaris.
// ─────────────────────────────────────────────────────────────────────────────

export interface BuildRow {
  id: string;
  name: string;
  platform: "google" | "meta";
  type: string;
  objective: string;
  stage: string;
  budgetDailyMicros: number;
  createdAt: Date | string;
  /** Edit needs these two. Both platforms collect them in the create wizard. */
  landingPageUrl?: string | null;
  locationCode?: number | null;
  /** Shopping: the Merchant Center feed label. */
  feedLabel?: string | null;
  /** App promotion: the store and app id, editable while the campaign is a draft. */
  appStore?: string | null;
  appId?: string | null;
}

type StageTone = "success" | "critical" | "caution" | "neutral" | "info";

/**
 * The campaign-build list, one row shape for both platforms.
 *
 * THE STAGE IS THE STATUS. A build carries a forward-only stage — draft →
 * keywords → copy → launched — and the badge shows it verbatim rather than
 * collapsing everything unfinished into "draft". That is what makes a
 * half-finished build resumable in the interface as well as in the data: the
 * row says which step it stopped at, and the link goes to that step.
 *
 * THE BUDGET IS SHOWN IN THE ACCOUNT'S CURRENCY OR NOT AT ALL. Micros are
 * converted for display only, and the currency comes from the connected
 * account. With no connection there is no currency, so `formatMicros` renders
 * the figure without a symbol rather than guessing one — a budget shown in the
 * wrong currency is worse than a budget shown with none.
 */
export function BuildList({
  pipelines,
  metaPipelines,
  googleCurrency,
  metaCurrency,
  metaObjectives,
  emptyState,
  variant = "cards",
}: {
  pipelines: BuildRow[];
  metaPipelines: BuildRow[];
  googleCurrency: string | null;
  metaCurrency: string | null;
  /**
   * Meta's objective verdicts, computed on the server by the SAME function the
   * PATCH route enforces with (D47). Passed rather than imported so this list
   * never re-decides which objectives a platform allows.
   */
  metaObjectives?: BuildObjectiveOption[];
  emptyState: ReactNode;
  /**
   * `cards` (default) — one bordered box per build, as on the Campaigns page.
   * `rows` — divided rows for use INSIDE a section (the dashboard). Same links, same
   * actions, same stage labels; presentation only.
   */
  variant?: "cards" | "rows";
}) {
  const rows = [...pipelines, ...metaPipelines].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );

  if (rows.length === 0) return <>{emptyState}</>;

  const hrefOf = (row: BuildRow) =>
    row.platform === "google" ? `/app/pipelines/${row.id}` : liveHref(`/app/meta-pipelines/${row.id}`);

  // BOTH PLATFORMS, and only before they launch. A launched build is refused by the
  // server for both verbs, so offering the buttons would invite a press that cannot
  // work. `launch_pending` is refused too — the stage means a launch is in flight, and
  // the route reads it as live for exactly that reason.
  const actionsOf = (row: BuildRow) =>
    row.stage !== "launched" && row.stage !== "launch_pending" ? (
      <BuildRowActions
        platform={row.platform}
        objectives={row.platform === "meta" ? metaObjectives : undefined}
        currency={row.platform === "meta" ? metaCurrency : googleCurrency}
        build={{
          id: row.id,
          name: row.name,
          objective: row.objective,
          budgetDailyMicros: row.budgetDailyMicros,
          landingPageUrl: row.landingPageUrl ?? null,
          locationCode: row.locationCode ?? null,
          shopping: row.type === "shopping",
          feedLabel: row.feedLabel ?? null,
          app: row.type === "app" ? { store: row.appStore ?? null, appId: row.appId ?? null } : null,
        }}
      />
    ) : null;

  const metaLine = (row: BuildRow) =>
    [
      CAMPAIGN_TYPE_LABELS[row.type] ?? row.type,
      OBJECTIVE_LABELS[row.objective] ?? row.objective,
      `${formatMicros(row.budgetDailyMicros, row.platform === "google" ? googleCurrency : metaCurrency)}/day`,
      formatRelative(row.createdAt),
    ].join(" · ");

  // THE ACTIONS ARE SIBLINGS OF THE LINK, NEVER INSIDE IT: a dialog nested in a link
  // bubbles every click — including "Cancel" — into the navigation.
  const rowBody = (row: BuildRow) => {
    const href = hrefOf(row);
    return (
      <s-grid gridTemplateColumns="auto minmax(0, 1fr) auto auto" gap="base" alignItems="center">
        <s-icon type={row.platform === "google" ? "search" : "social-ad"} />
        <s-stack gap="none">
          {href ? (
            <s-link href={href}>{row.name}</s-link>
          ) : (
            <s-text type="strong">{row.name}</s-text>
          )}
          <s-text color="subdued">{metaLine(row)}</s-text>
        </s-stack>
        <StageBadge platform={row.platform} stage={row.stage} dot={variant === "rows" ? true : undefined} />
        {actionsOf(row) ?? <s-text />}
      </s-grid>
    );
  };

  if (variant === "rows") {
    return (
      <s-stack gap="small-300">
        {rows.map((row, index) => (
          <s-stack key={`${row.platform}-${row.id}`} gap="small-300">
            {index > 0 ? <s-divider /> : null}
            {rowBody(row)}
          </s-stack>
        ))}
      </s-stack>
    );
  }

  return (
    <s-stack gap="small-300">
      {rows.map((row) => (
        <s-box key={`${row.platform}-${row.id}`} padding="base" border="base" borderRadius="base">
          {rowBody(row)}
        </s-box>
      ))}
    </s-stack>
  );
}

/** A build stage's tone. One mapping, shared by every place a stage is shown. */
export function stageTone(stage: string): StageTone {
  return stage === "launched"
    ? "success"
    : stage === "launch_failed"
      ? "critical"
      : stage === "launch_pending"
        ? "caution"
        : stage === "draft"
          ? "neutral"
          : "info";
}

export function StageBadge({
  platform,
  stage,
}: {
  platform: "google" | "meta";
  stage: string;
  /** Kept for callers; Polaris badges carry no status dot, the tone says it. */
  dot?: boolean;
}) {
  const label = (platform === "google" ? PIPELINE_STAGE_LABELS : META_STAGE_LABELS)[stage] ?? stage;
  return <s-badge tone={stageTone(stage)}>{label}</s-badge>;
}
