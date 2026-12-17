"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  SNIPPET_HEADERS,
  MAX_CALLOUT,
  MAX_CALLOUTS,
  MAX_SITELINK_DESCRIPTION,
  MAX_SITELINK_TEXT,
  MAX_SITELINKS,
  MAX_SNIPPET_SETS,
  MAX_SNIPPET_VALUE,
  MAX_SNIPPET_VALUES,
  MIN_SNIPPET_VALUES,
} from "@/lib/copy/ad-assets";
import { charLength } from "@/lib/copy/rsa";
import { useToast } from "@/components/polaris/useToast";
import { GenerationProgress, useElapsedSeconds } from "./GenerationProgress";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/AdAssetsPanel.tsx.
// State, the request helpers (`send`, `patch`, `remove`, `add`, `addWithAi`,
// `addSnippetValueWithAi`, `approveAll`), the collapse rule and every sentence are the
// SaaS's. Changed only where the conversion forces it:
//   · no `workspaceId` prop (S3): `base` is /api/pipelines/{pipelineId}/copy/assets;
//   · markup is Polaris: Card → s-section (keeps `id="ad-extensions"` for the page's
//     anchor), each kind's block → s-box with its own `id` (the policy review links to
//     #extensions-*), TextInput → s-text-field (saved on blur, as before), Select →
//     s-select, the approve / delete buttons → s-button, snippet value pills → removable
//     s-clickable-chip, the Show/Hide toggle → s-button, icons → s-icon;
//   · `FailureNotice` was a box FIXED to the bottom of the viewport so a refusal is seen
//     beside the action that caused it. Polaris cannot position anything; the same server
//     sentence is now shown as an App Bridge error toast (which the admin pins to the
//     viewport) AND as a dismissible critical banner at the end of the panel.
//   · approved rows were tinted green; Polaris has no success background, so approval
//     reads from the "Approved" button state and the header count.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// SITELINKS, CALLOUTS AND STRUCTURED SNIPPETS — the merchant's editor.
//
// ── APPROVAL IS THE POINT OF THIS SCREEN ──
//
// Generated assets arrive unapproved and NOTHING UNAPPROVED IS EVER SENT. So the
// approve control is not a nicety beside the text, it is the actual decision the
// screen exists to collect, and the header counts APPROVED rows rather than rows
// — otherwise a merchant reads "8 callouts" and launches with none.
//
// ── DENSITY IS A FEATURE HERE, NOT A STYLE CHOICE ──
//
// Fourteen extensions rendered as fourteen full cards is a page nobody scrolls
// to the end of. So a callout is ONE LINE (text, count, approve, delete), a
// snippet value is a chip, and a sitelink is a compact block of labelled rows.
//
// ── EVERY EDIT IS ITS OWN REQUEST ──
//
// There is no Save button, deliberately. Each row is a document, the routes
// write one row at a time, and a screen with a Save button would invite the
// failure the reference had: a generated set held in local state, lost on
// refresh, with the merchant believing it was stored.
// ─────────────────────────────────────────────────────────────────────────────

export interface AssetRowView {
  _id: string;
  kind: "sitelink" | "callout" | "structured_snippet";
  approved: boolean;
  edited: boolean;
  linkText?: string | null;
  description1?: string | null;
  description2?: string | null;
  finalUrl?: string | null;
  calloutText?: string | null;
  snippetHeader?: string | null;
  snippetValues?: string[] | null;
}

export function AdAssetsPanel({
  pipelineId,
  assets,
  advice,
  locked,
}: {
  pipelineId: string;
  assets: AssetRowView[];
  advice: string[];
  locked: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  // "Generate all" is three model calls plus the grounding pass — long enough
  // that a spinner on a button reads as a hung page. Same panel the ad copy
  // generator uses, same honesty: real steps, real seconds, no fake progress.
  const generatingAll = busy === "generate";
  const [elapsed, resetElapsed] = useElapsedSeconds(generatingAll);

  const base = `/api/pipelines/${pipelineId}/copy/assets`;

  const sitelinks = assets.filter((a) => a.kind === "sitelink");
  const callouts = assets.filter((a) => a.kind === "callout");
  const snippets = assets.filter((a) => a.kind === "structured_snippet");
  const approved = assets.filter((a) => a.approved).length;
  const pending = assets.filter((a) => !a.approved);

  /** A refusal, shown where it will be read: the admin toast and the banner below. */
  function fail(message: string) {
    setError(message);
    toast.notify({ tone: "danger", title: "That did not work", message });
  }

  async function send(key: string, url: string, init: RequestInit) {
    setBusy(key);
    setError(null);

    let res: Response;
    try {
      res = await fetch(url, init);
    } catch {
      // A DROPPED REQUEST IS A FAILURE THE MERCHANT MUST SEE. Left unhandled it
      // rejected a floating promise, stranded `busy` on the row and left the
      // screen looking exactly like a save that worked.
      setBusy(null);
      fail("That did not reach AutoAds AI — check your connection and try again.");
      return false;
    }

    const body = (await res.json().catch(() => null)) as
      | { error?: string; problems?: string[]; blockers?: string[]; warnings?: string[] }
      | null;
    setBusy(null);
    if (!res.ok) {
      // The server's OWN reason, never a generic one — it names the asset, the
      // limit or the claim that was refused, and that is the actionable part.
      fail(
        [body?.error, ...(body?.problems ?? []), ...(body?.blockers ?? [])]
          .filter(Boolean)
          .join(" ") || "That did not work. Please try again.",
      );
      return false;
    }
    setWarnings(body?.warnings ?? []);
    router.refresh();
    return true;
  }

  const patch = (id: string, body: Record<string, unknown>) =>
    send(id, `${base}/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const remove = (id: string) => send(id, `${base}/${id}`, { method: "DELETE" });

  const add = (body: Record<string, unknown>) =>
    send("add", base, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const addWithAi = (kind: "sitelink" | "callout", key: string) =>
    send(key, `${base}/${kind}`, { method: "POST" });

  const addSnippetValueWithAi = (assetId: string) =>
    send(`ai-${assetId}`, `${base}/snippet-value`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assetId }),
    });

  /**
   * Approve everything still pending, in one action.
   *
   * ── IT GOES THROUGH THE SAME PER-ASSET ROUTE ──
   *
   * One PATCH per row rather than a new bulk endpoint, so every asset is
   * validated by exactly the same guard a single approval passes.
   *
   * ── A PARTIAL RESULT IS REPORTED, NOT ROUNDED UP ──
   *
   * An asset can legitimately fail to approve — a snippet group under Google's
   * three-value minimum, a sitelink whose URL is off-domain. Those come back 400
   * with a reason, and saying "approved" over the top of them would be the one
   * thing this screen must never do.
   */
  async function approveAll() {
    if (pending.length === 0) return;

    setBusy("approve-all");
    setError(null);

    const results = await Promise.all(
      pending.map(async (asset) => {
        let res: Response;
        try {
          res = await fetch(`${base}/${asset._id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ approved: true }),
          });
        } catch {
          return { ok: false, reason: "That did not reach AutoAds AI — check your connection." };
        }
        const body = (await res.json().catch(() => null)) as
          | { error?: string; problems?: string[]; blockers?: string[] }
          | null;
        return {
          ok: res.ok,
          reason: [body?.error, ...(body?.problems ?? []), ...(body?.blockers ?? [])]
            .filter(Boolean)
            .join(" "),
        };
      }),
    );

    setBusy(null);

    const failed = results.filter((result) => !result.ok);
    if (failed.length > 0) {
      const succeeded = results.length - failed.length;
      fail(
        `${succeeded} of ${results.length} approved. ${failed.length} could not be: ` +
          // The distinct reasons, rather than the same sentence once per asset.
          [...new Set(failed.map((f) => f.reason).filter(Boolean))].join(" "),
      );
    }

    router.refresh();
  }

  return (
    <s-section id="ad-extensions" heading="Ad extensions">
      <s-stack gap="base">
        <s-query-container>
          <s-grid gridTemplateColumns="@container (inline-size > 560px) 1fr auto, 1fr" gap="small-200" alignItems="start">
            <s-text color="subdued">
              Sitelinks, callouts and structured snippets ride alongside your ad. Optional — a
              campaign is valid without them — but they are the cheapest extra space your ad can take
              on the results page.
            </s-text>
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-badge tone={approved > 0 ? "success" : "neutral"}>{`${approved} / ${assets.length} approved`}</s-badge>
              {!locked && pending.length > 0 ? (
                <s-button
                  variant="secondary"
                  icon="check"
                  loading={busy === "approve-all"}
                  onClick={() => void approveAll()}
                >
                  {busy === "approve-all" ? "Approving…" : `Approve all ${pending.length}`}
                </s-button>
              ) : null}
              {!locked ? (
                <s-button
                  variant="secondary"
                  icon="magic"
                  loading={busy === "generate"}
                  onClick={() => {
                    resetElapsed();
                    void send("generate", `${base}/generate`, { method: "POST" });
                  }}
                >
                  {busy === "generate" ? "Writing…" : "Generate all"}
                </s-button>
              ) : null}
            </s-stack>
          </s-grid>
        </s-query-container>
        <s-divider />

        {locked ? (
          <s-banner tone="info">
            <s-paragraph>
              This build has launched. The extensions below are what was sent; change them in Google
              Ads directly.
            </s-paragraph>
          </s-banner>
        ) : null}

        {generatingAll ? (
          <GenerationProgress
            title="Writing your ad extensions…"
            elapsed={elapsed}
            steps={[
              "Reading your site's real pages for sitelink destinations",
              "Writing sitelinks",
              "Writing callouts",
              "Writing structured snippets",
              "Checking every claim against your own site",
              "Saving what survived",
            ]}
            footnote="Each kind is written separately, so one that comes back unusable does not cost you the others. Anything AutoAds AI cannot trace to your site is dropped rather than sent, and nothing here is approved just by being written."
          />
        ) : null}

        {warnings.length > 0 ? (
          <s-banner tone="warning" heading="Some suggestions were dropped">
            <s-unordered-list>
              {warnings.map((w, i) => (
                <s-list-item key={i}>{w}</s-list-item>
              ))}
            </s-unordered-list>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {/* ADVISORY, and it blocks nothing — Google simply will not serve a
            handful of sitelinks, which is worth knowing before launch. */}
        {advice.length > 0 ? (
          <s-banner tone="info" heading="These will not show yet">
            <s-unordered-list>
              {advice.map((a, i) => (
                <s-list-item key={i}>{a}</s-list-item>
              ))}
            </s-unordered-list>
          </s-banner>
        ) : null}

        <Section
          id="extensions-sitelinks"
          title="Sitelinks"
          count={`${sitelinks.length} / ${MAX_SITELINKS}`}
          itemCount={sitelinks.length}
          limit={`link text ${MAX_SITELINK_TEXT} · descriptions ${MAX_SITELINK_DESCRIPTION}`}
          hint="Extra links beneath your ad, each to a different page. Google shows them in pairs and needs four before it shows any."
          actions={
            !locked && sitelinks.length < MAX_SITELINKS ? (
              <>
                <s-button
                  variant="tertiary"
                  icon="plus"
                  loading={busy === "add"}
                  onClick={() =>
                    void add({
                      kind: "sitelink",
                      linkText: "New sitelink",
                      finalUrl: "",
                      description1: "",
                    })
                  }
                >
                  Add
                </s-button>
                <s-button
                  variant="tertiary"
                  icon="magic"
                  loading={busy === "ai-sitelink"}
                  onClick={() => void addWithAi("sitelink", "ai-sitelink")}
                >
                  {busy === "ai-sitelink" ? "Writing…" : "Add with AI"}
                </s-button>
              </>
            ) : null
          }
        >
          {sitelinks.length === 0 ? (
            <Empty>No sitelinks yet.</Empty>
          ) : (
            <s-stack gap="small-200">
              {sitelinks.map((row, index) => (
                <AssetBlock
                  key={row._id}
                  title={`Sitelink ${index + 1}`}
                  row={row}
                  locked={locked}
                  busy={busy === row._id}
                  onApprove={(next) => void patch(row._id, { approved: next })}
                  onDelete={() => void remove(row._id)}
                >
                  <InlineField
                    label="Link text"
                    value={row.linkText ?? ""}
                    max={MAX_SITELINK_TEXT}
                    locked={locked}
                    onSave={(value) => void patch(row._id, { linkText: value })}
                  />
                  <InlineField
                    label="Description 1"
                    value={row.description1 ?? ""}
                    max={MAX_SITELINK_DESCRIPTION}
                    locked={locked}
                    onSave={(value) => void patch(row._id, { description1: value })}
                  />
                  <InlineField
                    label="Description 2"
                    value={row.description2 ?? ""}
                    max={MAX_SITELINK_DESCRIPTION}
                    locked={locked}
                    onSave={(value) => void patch(row._id, { description2: value })}
                  />
                  <InlineField
                    label="URL"
                    value={row.finalUrl ?? ""}
                    locked={locked}
                    onSave={(value) => void patch(row._id, { finalUrl: value })}
                  />
                </AssetBlock>
              ))}
            </s-stack>
          )}
        </Section>

        <Section
          id="extensions-callouts"
          title="Callouts"
          count={`${callouts.length} / ${MAX_CALLOUTS}`}
          itemCount={callouts.length}
          limit={`max ${MAX_CALLOUT} characters each`}
          hint="Short highlight phrases shown beneath your ad — they are not clickable. Use fragments, not sentences."
          actions={
            !locked && callouts.length < MAX_CALLOUTS ? (
              <>
                <s-button
                  variant="tertiary"
                  icon="plus"
                  loading={busy === "add"}
                  onClick={() => void add({ kind: "callout", calloutText: "New callout" })}
                >
                  Add
                </s-button>
                <s-button
                  variant="tertiary"
                  icon="magic"
                  loading={busy === "ai-callout"}
                  onClick={() => void addWithAi("callout", "ai-callout")}
                >
                  {busy === "ai-callout" ? "Writing…" : "Add with AI"}
                </s-button>
              </>
            ) : null
          }
        >
          {callouts.length === 0 ? (
            <Empty>No callouts yet.</Empty>
          ) : (
            <s-stack gap="small-200">
              {callouts.map((row) => (
                // ONE LINE PER CALLOUT. Text, count, approve, delete.
                <s-box key={row._id} padding="small-200" border="base" borderRadius="base">
                  <s-grid gridTemplateColumns="1fr auto" gap="small-200" alignItems="center">
                    <InlineField
                      value={row.calloutText ?? ""}
                      max={MAX_CALLOUT}
                      locked={locked}
                      onSave={(value) => void patch(row._id, { calloutText: value })}
                    />
                    <RowActions
                      row={row}
                      locked={locked}
                      busy={busy === row._id}
                      onApprove={(next) => void patch(row._id, { approved: next })}
                      onDelete={() => void remove(row._id)}
                    />
                  </s-grid>
                </s-box>
              ))}
            </s-stack>
          )}
        </Section>

        <Section
          id="extensions-snippets"
          title="Structured snippets"
          count={`${snippets.length} / ${MAX_SNIPPET_SETS}`}
          itemCount={snippets.length}
          limit={`max ${MAX_SNIPPET_VALUE} characters per value`}
          hint={`A labelled list under your ad — "Types: Rings, Necklaces, Bangles". Each group needs at least ${MIN_SNIPPET_VALUES} values, and the header must be one of Google's own.`}
          actions={
            !locked && snippets.length < MAX_SNIPPET_SETS ? (
              <s-button
                variant="tertiary"
                icon="plus"
                loading={busy === "add"}
                onClick={() =>
                  void add({
                    kind: "structured_snippet",
                    snippetHeader: SNIPPET_HEADERS[0],
                    // Three placeholders, because Google refuses a group with
                    // fewer and an empty group could never be saved.
                    snippetValues: ["Value one", "Value two", "Value three"],
                  })
                }
              >
                Add group
              </s-button>
            ) : null
          }
        >
          {snippets.length === 0 ? (
            <Empty>No snippet groups yet.</Empty>
          ) : (
            <s-stack gap="small-200">
              {snippets.map((row) => (
                <s-box key={row._id} padding="small-200" border="base" borderRadius="base">
                  <s-stack gap="small-200">
                    <s-grid gridTemplateColumns="minmax(0, 14rem) 1fr auto" gap="small-200" alignItems="center">
                      <s-select
                        label="Snippet header"
                        labelAccessibilityVisibility="exclusive"
                        value={row.snippetHeader ?? SNIPPET_HEADERS[0]}
                        disabled={locked}
                        onChange={(e) => void patch(row._id, { snippetHeader: e.currentTarget.value })}
                      >
                        {SNIPPET_HEADERS.map((header) => (
                          <s-option key={header} value={header}>
                            {header}
                          </s-option>
                        ))}
                      </s-select>
                      <s-box />
                      <RowActions
                        row={row}
                        locked={locked}
                        busy={busy === row._id}
                        onApprove={(next) => void patch(row._id, { approved: next })}
                        onDelete={() => void remove(row._id)}
                      />
                    </s-grid>

                    <SnippetValues
                      values={row.snippetValues ?? []}
                      locked={locked}
                      onChange={(values) => void patch(row._id, { snippetValues: values })}
                      onAddWithAi={() => void addSnippetValueWithAi(row._id)}
                      adding={busy === `ai-${row._id}`}
                    />
                  </s-stack>
                </s-box>
              ))}
            </s-stack>
          )}
        </Section>

        <s-divider />
        <s-text color="subdued">
          Nothing here is sent to Google until you approve it. Edits save as you make them.
        </s-text>

        {/* The refusal: also an admin toast (see `fail`), so it is seen even when this
            banner is below the fold. */}
        {error ? (
          <s-banner tone="critical" heading="That did not work" dismissible onDismiss={() => setError(null)}>
            <s-paragraph>{error}</s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : null}
      </s-stack>
    </s-section>
  );
}

/** Above this many items, a section's list opens collapsed. */
const SECTION_COLLAPSE_THRESHOLD = 5;

function Section({
  id,
  title,
  count,
  itemCount,
  limit,
  hint,
  actions,
  children,
}: {
  /** Anchor target, so the policy review can link straight to this section. */
  id?: string;
  title: string;
  count: string;
  /** How many rows `children` renders — decides the initial collapsed state only. */
  itemCount: number;
  limit: string;
  hint: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  // INITIAL position only, same rule the negatives list uses: re-deriving this
  // on every render would fold the list shut under a merchant who just added a
  // row and is looking at it.
  const [open, setOpen] = useState(itemCount <= SECTION_COLLAPSE_THRESHOLD);
  const collapsible = itemCount > 0;

  return (
    <s-box id={id} paddingBlockStart="base">
      <s-stack gap="small-200">
        <s-grid gridTemplateColumns="1fr auto" gap="small-200" alignItems="center">
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-heading>{title}</s-heading>
            <s-badge tone="neutral">{count}</s-badge>
            <s-badge>{limit}</s-badge>
          </s-stack>
          <s-stack direction="inline" gap="small-100" alignItems="center">
            {actions}
            {collapsible ? (
              <s-button
                variant="tertiary"
                icon={open ? "chevron-up" : "chevron-down"}
                onClick={() => setOpen((v) => !v)}
              >
                {open ? "Hide" : "Show"}
              </s-button>
            ) : null}
          </s-stack>
        </s-grid>
        <s-text color="subdued">{hint}</s-text>
        {!collapsible || open ? children : null}
      </s-stack>
    </s-box>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return (
    <s-box padding="small-200" border="base" borderRadius="base">
      <s-text color="subdued">
        {children} Use <s-text type="strong">Generate all</s-text> above, or add one.
      </s-text>
    </s-box>
  );
}

/** Approve / unapprove and delete, as one compact control cluster. */
function RowActions({
  row,
  locked,
  busy,
  onApprove,
  onDelete,
}: {
  row: AssetRowView;
  locked: boolean;
  busy: boolean;
  onApprove: (approved: boolean) => void;
  onDelete: () => void;
}) {
  if (locked) {
    return <s-badge tone={row.approved ? "success" : "neutral"}>{row.approved ? "Sent" : "Not sent"}</s-badge>;
  }

  return (
    <s-stack direction="inline" gap="small-100" alignItems="center">
      {/* `edited` is why a regeneration will not overwrite this row, so it is
          shown rather than being invisible state. */}
      {row.edited ? <s-badge>Yours</s-badge> : null}
      <s-button
        variant={row.approved ? "secondary" : "primary"}
        icon={row.approved ? "check" : undefined}
        disabled={busy}
        accessibilityLabel={row.approved ? "Approved — click to unapprove" : "Approve"}
        onClick={() => onApprove(!row.approved)}
      >
        {row.approved ? "Approved" : "Approve"}
      </s-button>
      <s-button variant="tertiary" tone="critical" accessibilityLabel="Delete" onClick={onDelete}>
        Delete
      </s-button>
    </s-stack>
  );
}

/** A sitelink: its labelled fields, with the approve cluster in the header. */
function AssetBlock({
  title,
  row,
  locked,
  busy,
  children,
  onApprove,
  onDelete,
}: {
  title: string;
  row: AssetRowView;
  locked: boolean;
  busy: boolean;
  children: ReactNode;
  onApprove: (approved: boolean) => void;
  onDelete: () => void;
}) {
  return (
    <s-box border="base" borderRadius="base">
      {/* A RULED HEADER — what makes "which sitelink am I looking at" answerable
          at a glance. */}
      <s-box padding="small-200 base">
        <s-grid gridTemplateColumns="1fr auto" gap="small-200" alignItems="center">
          <s-text color="subdued">{title}</s-text>
          <RowActions row={row} locked={locked} busy={busy} onApprove={onApprove} onDelete={onDelete} />
        </s-grid>
      </s-box>
      <s-divider />
      <s-box padding="small-200 base">
        <s-stack gap="small-200">{children}</s-stack>
      </s-box>
    </s-box>
  );
}

/**
 * One field on a single line: label, input, counter.
 *
 * Saving is on blur: a PATCH per keystroke would be a request per character, and
 * a Save button would reintroduce the "looks stored, is not" trap this screen avoids.
 */
function InlineField({
  label,
  value,
  max,
  locked,
  onSave,
}: {
  label?: string;
  value: string;
  max?: number;
  locked: boolean;
  onSave: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const length = charLength(draft);
  const over = max !== undefined && length > max;

  return (
    <s-grid gridTemplateColumns={max !== undefined ? "1fr auto" : "1fr"} gap="small-200" alignItems="center">
      <s-text-field
        label={label ?? "Asset text"}
        labelAccessibilityVisibility={label ? "visible" : "exclusive"}
        value={draft}
        disabled={locked}
        error={over ? `Google allows ${max} characters` : undefined}
        onInput={(e) => setDraft(e.currentTarget.value)}
        onBlur={() => {
          if (draft !== value) onSave(draft);
        }}
      />
      {max !== undefined ? (
        <s-text tone={over ? "critical" : undefined} color={over ? undefined : "subdued"}>
          {`${length}/${max}`}
        </s-text>
      ) : null}
    </s-grid>
  );
}

function SnippetValues({
  values,
  locked,
  onChange,
  onAddWithAi,
  adding,
}: {
  values: string[];
  locked: boolean;
  onChange: (values: string[]) => void;
  onAddWithAi: () => void;
  adding: boolean;
}) {
  const [draft, setDraft] = useState("");

  const commit = () => {
    const text = draft.trim();
    if (!text) return;
    onChange([...values, text]);
    setDraft("");
  };

  return (
    <s-stack gap="small-200">
      <s-stack direction="inline" gap="small-200">
        {values.map((value, index) =>
          locked ? (
            <s-chip key={`${value}-${index}`}>{value}</s-chip>
          ) : (
            <s-clickable-chip
              key={`${value}-${index}`}
              removable
              accessibilityLabel={`Remove ${value}`}
              onRemove={() => onChange(values.filter((_, i) => i !== index))}
            >
              {value}
            </s-clickable-chip>
          ),
        )}
      </s-stack>

      {!locked && values.length < MAX_SNIPPET_VALUES ? (
        // Enter adds the value (the SaaS used onKeyDown on its input; the Polaris field
        // takes no key handler, so the form's own submit does it).
        <form
          onSubmit={(e) => {
            e.preventDefault();
            commit();
          }}
        >
          <s-grid gridTemplateColumns="1fr auto auto" gap="small-200" alignItems="center">
            <s-text-field
              label="New snippet value"
              labelAccessibilityVisibility="exclusive"
              value={draft}
              placeholder={`Add value… (max ${MAX_SNIPPET_VALUE} chars)`}
              onInput={(e) => setDraft(e.currentTarget.value)}
            />
            <s-button variant="tertiary" icon="plus" disabled={!draft.trim()} onClick={commit}>
              Add
            </s-button>
            <s-button variant="tertiary" icon="magic" loading={adding} onClick={onAddWithAi}>
              {adding ? "Writing…" : "Add with AI"}
            </s-button>
          </s-grid>
        </form>
      ) : null}

      {values.length < MIN_SNIPPET_VALUES ? (
        <s-text tone="warning">
          {`Google needs at least ${MIN_SNIPPET_VALUES} values before it will show this group, so it cannot be approved yet.`}
        </s-text>
      ) : null}
    </s-stack>
  );
}
