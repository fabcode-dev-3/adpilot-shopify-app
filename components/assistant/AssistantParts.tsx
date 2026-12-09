"use client";

import { Fragment, type ReactNode } from "react";
import { formatRelative } from "@/components/ui/format";
import { describeContext, type AssistantContext, type DescribableContext } from "@/lib/assistant/context";
import { classifyActionMessage } from "@/lib/assistant/actions/messages";
import {
  parseAnswer,
  proposalView,
  splitProposalSummary,
  stableStreamingText,
  type InlineSpan,
  type ProposalTone,
  type Suggestion,
} from "@/lib/assistant/ui";
import type { KnowledgeLine } from "@/lib/assistant/knowledge/describe";
import type { PublicProposal } from "@/lib/assistant/actions/flow";

// ─────────────────────────────────────────────────────────────────────────────
// THE ASSISTANT PAGE'S PRESENTATIONAL PARTS. Ported from
// ../adpilot-saas/components/assistant/AssistantParts.tsx (Phase 9): the same exports,
// the same props (minus `className`), the same words and the same decisions; only the
// markup is redrawn in Polaris web components.
//
// Nothing here fetches, decides access or decides what a message MEANS. The
// server decided whether a turn is an answer, a notice or an action message and
// what each proposal came to; `lib/assistant/ui.ts` turns that into display
// state. These components only render it.
//
// THE HIERARCHY a reader must never have to work out:
//   · the USER's words — right-aligned, filled;
//   · an ANSWER — left, beside the assistant mark, labelled as coming from saved data;
//   · a PROPOSED CHANGE — a card with its own header, Confirm and Cancel, pinned
//     above the composer while it awaits a decision;
//   · a RESULT — a compact status row saying what actually happened;
//   · a NOTICE / REFUSAL — muted, saying what was not answered or done, and why.
//
// CHANGED FOR POLARIS (Phase 9; behaviour unchanged unless said):
//   · The transcript is an `s-stack` of rows, not `<ol>/<li>`; every row is a Polaris box.
//   · The assistant mark is `s-icon type="magic"`; the platform pill is an `s-badge`
//     (both platforms `info`, the label tells them apart).
//   · Chat bubbles are `s-box`es (the user's on a `strong` background, right-aligned; an
//     answer bordered; a streaming draft dashed). No custom radii, shadows or animations.
//   · The answer renderer maps blocks to Polaris: heading → strong text, metrics →
//     a two-column `s-grid`, table → `s-table` (numeric columns `format="numeric"`),
//     lists → `s-unordered-list` / `s-ordered-list`, source → subdued text. Still text
//     nodes only, never HTML.
//   · Hover titles became visible text or an accessibility label (Polaris has no `title`).
//     The divider's and the degraded note's `role="note"` has no Polaris equivalent; they
//     are plain text rows.
//   · The context line is an `s-clickable`; the skeletons are `s-spinner`s.
//   · The knowledge lines' coloured dots are `s-badge`s naming the status.
//   · Confirm shows Polaris's own button `loading` state instead of a spinner inside it.
//   · `ErrorBanner` is a dismissible critical `s-banner` with Retry in its actions slot.
//   · `ConversationList` delete: the SaaS asked "Delete?" on a second press of the same
//     button; here the button opens a `ConfirmModal` owned by the page (`onDelete` asks,
//     the modal confirms). `confirmDelete` only marks the row being asked about.
// ─────────────────────────────────────────────────────────────────────────────

export interface ConversationSummary {
  id: string;
  title: string;
  messageCount: number;
  updatedAt: string;
}

export interface Message {
  id: string;
  role: "user" | "assistant";
  kind: "text" | "notice" | "action";
  content: string;
  context: DescribableContext | null;
  createdAt: string;
}

const PLATFORM_LABEL = { google: "Google Ads", meta: "Meta" } as const;

// ── small shared pieces ─────────────────────────────────────────────────────

export function AssistantMark() {
  return <s-icon type="magic" tone="info" />;
}

function PlatformPill({ platform }: { platform: "google" | "meta" }) {
  return <s-badge tone="info">{PLATFORM_LABEL[platform]}</s-badge>;
}

// ── the context line under the title ────────────────────────────────────────

export function capabilityLine(context: AssistantContext | null): string {
  if (context?.external && context.campaign) {
    return "Answers about this existing campaign, read live from the ad platform and not saved. It can't change the campaign — use the controls on the Campaigns page.";
  }
  if (context?.campaign && context.platform === "meta") {
    if (context.adSet || context.ad) return "Answers from saved data. Changes apply to whole campaigns — open the campaign to request one.";
    return "Answers from saved data, and can propose a pause, resume or budget change for you to confirm.";
  }
  if (context?.campaign) return "Answers from saved Stats and live Google Ads reads. Google Ads changes aren't available from the assistant.";
  return "Answers from saved data across every campaign in this business.";
}

/**
 * One line: business → platform → campaign. The business is the boundary and
 * the campaign is extra context, so they sit side by side, never merged into one
 * label. Pressing it opens what the assistant can see for this context.
 */
export function ContextLine({
  workspaceName,
  context,
  loading,
  expanded,
  onToggle,
}: {
  workspaceName: string | null;
  context: AssistantContext | null;
  loading: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const scope = context?.campaign
    ? [context.campaign.name, context.adGroup?.name, context.adSet?.name, context.ad?.name].filter(Boolean).join(" · ")
    : null;
  return (
    <s-clickable
      onClick={onToggle}
      accessibilityLabel={`${expanded ? "Hide" : "Show"} what the assistant can see: ${context ? describeContext(context) : "this business"}`}
      paddingBlock="small-300"
    >
      <s-stack direction="inline" gap="small-200" alignItems="center">
        <s-text type="strong">{workspaceName ?? "This business"}</s-text>
        <s-text color="subdued">/</s-text>
        {loading ? (
          <s-spinner size="base" accessibilityLabel="Reading the page context" />
        ) : context?.campaign && context.platform ? (
          <>
            <PlatformPill platform={context.platform} />
            <s-text>{scope}</s-text>
          </>
        ) : (
          <s-text color="subdued">All campaigns</s-text>
        )}
        <s-icon type={expanded ? "chevron-up" : "chevron-down"} color="subdued" />
      </s-stack>
    </s-clickable>
  );
}

const LINE_BADGE: Record<KnowledgeLine["status"], { tone: "success" | "warning" | "neutral"; text: string }> = {
  ok: { tone: "success", text: "Available" },
  unavailable: { tone: "warning", text: "Unavailable" },
  not_in_scope: { tone: "neutral", text: "Not in scope" },
};

/** What the assistant can do and see here — opened from the context line, never always on screen. */
export function ContextDetails({ context, lines }: { context: AssistantContext | null; lines: KnowledgeLine[] | null }) {
  return (
    <s-box padding="base" background="subdued" borderRadius="base">
      <s-stack gap="base">
        <s-grid gridTemplateColumns="auto 1fr" gap="small-200">
          <s-icon type="shield-check-mark" tone="info" />
          <s-text>
            {capabilityLine(context)}{" "}
            {context?.campaign && context.platform === "google"
              ? "Keyword, ad-group and ad figures are read live from Google Ads when a question needs them; everything else is saved data."
              : "Nothing is fetched live — answers use the figures saved on the Stats page."}
          </s-text>
        </s-grid>
        {lines && lines.length > 0 ? (
          <s-query-container>
            <s-grid gridTemplateColumns="@container (inline-size > 520px) 1fr 1fr, 1fr" gap="base">
              {lines.map((line) => (
                <s-stack key={line.key} gap="small-300">
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    <s-badge tone={LINE_BADGE[line.status].tone}>{LINE_BADGE[line.status].text}</s-badge>
                    <s-text type="strong">{line.label}</s-text>
                  </s-stack>
                  <s-text color="subdued">
                    {line.status === "not_in_scope" ? "Not in scope · " : line.status === "unavailable" ? "Unavailable · " : ""}
                    {line.detail}
                  </s-text>
                </s-stack>
              ))}
            </s-grid>
          </s-query-container>
        ) : null}
      </s-stack>
    </s-box>
  );
}

// ── the starting screen ─────────────────────────────────────────────────────

export function StarterPanel({
  workspaceName,
  context,
  suggestions,
  onPick,
}: {
  workspaceName: string | null;
  context: AssistantContext | null;
  suggestions: Suggestion[];
  onPick: (s: Suggestion) => void;
}) {
  const asks = suggestions.filter((s) => s.kind === "ask");
  const actions = suggestions.filter((s) => s.kind === "action");
  const subject = context?.campaign ? `“${context.campaign.name}”` : workspaceName ?? "this business";
  return (
    <s-stack gap="large">
      <s-grid gridTemplateColumns="auto 1fr" gap="base" alignItems="start">
        <AssistantMark />
        <s-stack gap="small-300">
          <s-heading>Ask about {subject}</s-heading>
          <s-text color="subdued">{capabilityLine(context)}</s-text>
        </s-stack>
      </s-grid>

      <s-stack gap="small-200" accessibilityLabel="Suggested questions">
        <s-text type="strong" color="subdued">
          Ask
        </s-text>
        <s-stack direction="inline" gap="small-200">
          {asks.map((s) => (
            <s-button key={s.label} onClick={() => onPick(s)}>
              {s.label}
            </s-button>
          ))}
        </s-stack>
      </s-stack>

      {actions.length > 0 ? (
        <s-stack gap="small-200" accessibilityLabel="Request a change">
          <s-text type="strong" color="subdued">
            Request a change
          </s-text>
          <s-stack direction="inline" gap="small-200">
            {actions.map((s) => (
              <s-button key={s.label} variant="tertiary" icon="edit" onClick={() => onPick(s)}>
                {s.label}
              </s-button>
            ))}
          </s-stack>
          <s-text color="subdued">These are proposed first. Nothing is sent to Meta until you press Confirm on the proposal.</s-text>
        </s-stack>
      ) : null}
    </s-stack>
  );
}

// ── transcript rows ─────────────────────────────────────────────────────────

/** A system line, not something either party said — so it is not a bubble. */
export function ContextDivider({ context }: { context: DescribableContext | null }) {
  return (
    <s-grid gridTemplateColumns="1fr auto 1fr" gap="small-200" alignItems="center">
      <s-divider />
      <s-stack direction="inline" gap="small-200" alignItems="center">
        {context?.platform && context.campaign ? <PlatformPill platform={context.platform} /> : null}
        <s-text color="subdued">
          {context?.campaign
            ? [context.campaign.name, context.adGroup?.name, context.adSet?.name, context.ad?.name].filter(Boolean).join(" · ")
            : "The whole business"}
        </s-text>
      </s-stack>
      <s-divider />
    </s-grid>
  );
}

function Spans({ spans }: { spans: InlineSpan[] }) {
  return (
    <>
      {spans.map((span, i) =>
        span.bold ? (
          <s-text key={i} type="strong">
            {span.text}
          </s-text>
        ) : (
          <Fragment key={i}>{span.text}</Fragment>
        ),
      )}
    </>
  );
}

/** A grounded answer, laid out as text nodes only — never as HTML. */
function AnswerBody({ text }: { text: string }) {
  return (
    <s-stack gap="small-200">
      {parseAnswer(text).map((block, i) => {
        if (block.kind === "heading") {
          return (
            <s-text key={i} type="strong">
              <Spans spans={block.spans} />
            </s-text>
          );
        }
        if (block.kind === "source") {
          return (
            <s-text key={i} color="subdued">
              Source: {block.text}
            </s-text>
          );
        }
        if (block.kind === "metrics") {
          return (
            <s-box key={i} padding="small-200" background="subdued" borderRadius="base">
              <s-grid gridTemplateColumns="auto 1fr" gap="small-200">
                {block.rows.map((row, j) => (
                  <Fragment key={j}>
                    <s-text color="subdued">{row.label}</s-text>
                    <s-text type="strong" fontVariantNumeric="tabular-nums">
                      <Spans spans={row.value} />
                    </s-text>
                  </Fragment>
                ))}
              </s-grid>
            </s-box>
          );
        }
        if (block.kind === "table") {
          // `s-table` scrolls a wide table itself, so it stays inside the answer.
          return (
            <s-table key={i}>
              <s-table-header-row>
                {block.head.map((cell, c) => (
                  <s-table-header key={c} format={block.numeric[c] ? "numeric" : undefined}>
                    <Spans spans={cell} />
                  </s-table-header>
                ))}
              </s-table-header-row>
              <s-table-body>
                {block.rows.map((row, r) => (
                  <s-table-row key={r}>
                    {row.map((cell, c) => (
                      <s-table-cell key={c}>
                        <Spans spans={cell} />
                      </s-table-cell>
                    ))}
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          );
        }
        if (block.kind === "paragraph") {
          return (
            <s-paragraph key={i}>
              <Spans spans={block.spans} />
            </s-paragraph>
          );
        }
        const items = block.items.map((item, j) => (
          <s-list-item key={j}>
            <Spans spans={item} />
          </s-list-item>
        ));
        return block.kind === "numbers" ? <s-ordered-list key={i}>{items}</s-ordered-list> : <s-unordered-list key={i}>{items}</s-unordered-list>;
      })}
    </s-stack>
  );
}

/** The assistant's column: the mark, then the content. */
function AssistantTurn({ children }: { children: ReactNode }) {
  return (
    <s-grid gridTemplateColumns="auto 1fr" gap="small-200" alignItems="start">
      <AssistantMark />
      <s-box minInlineSize="0">{children}</s-box>
    </s-grid>
  );
}

/** The user's words: right-aligned and filled. */
function UserBubble({ text, sending = false }: { text: string; sending?: boolean }) {
  return (
    <s-stack alignItems="end">
      <s-box maxInlineSize="85%" padding="small-200 base" background="strong" borderRadius="large">
        <s-stack gap="small-300">
          <s-paragraph>{text}</s-paragraph>
          {sending ? <s-text color="subdued">Sending…</s-text> : null}
        </s-stack>
      </s-box>
    </s-stack>
  );
}

function Note({ icon, title, tone, children }: { icon: "info" | "disabled"; title: string; tone: "neutral" | "warning"; children: ReactNode }) {
  return (
    <s-box padding="small-200 base" border="base" borderRadius="large" background={tone === "warning" ? "strong" : "subdued"}>
      <s-stack gap="small-300">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-icon type={icon} tone={tone === "warning" ? "warning" : "neutral"} />
          <s-text type="strong">{title}</s-text>
        </s-stack>
        <s-paragraph>{children}</s-paragraph>
      </s-stack>
    </s-box>
  );
}

const RESULT = {
  result_success: { icon: "check-circle", tone: "success" },
  result_failure: { icon: "x-circle", tone: "critical" },
  result_unknown: { icon: "alert-triangle", tone: "warning" },
  result_closed: { icon: "disabled", tone: "neutral" },
} as const;

export function MessageRow({
  message,
  proposal,
  pinned,
  nowMs,
  deciding,
  onDecide,
}: {
  message: Message;
  proposal: PublicProposal | null;
  /** This message's proposal is the one pinned above the composer. */
  pinned: boolean;
  nowMs: number;
  deciding: string | null;
  onDecide: (proposal: PublicProposal, decision: "confirm" | "cancel") => void;
}) {
  if (message.role === "user") return <UserBubble text={message.content} />;

  if (message.kind === "action") {
    const kind = classifyActionMessage(message.content, proposal !== null);
    if (kind === "proposal" && proposal) {
      if (pinned) {
        return (
          <AssistantTurn>
            <s-box padding="small-200 base" border="base base dashed" borderRadius="large">
              <s-text color="subdued">
                Proposed a change — <s-text type="strong">{proposal.label}</s-text>. Review it below.
              </s-text>
            </s-box>
          </AssistantTurn>
        );
      }
      return (
        <AssistantTurn>
          <ProposalCard content={message.content} proposal={proposal} nowMs={nowMs} deciding={deciding} onDecide={onDecide} />
        </AssistantTurn>
      );
    }
    if (kind === "refusal") {
      return (
        <AssistantTurn>
          <Note icon="disabled" title="Not available here" tone="neutral">
            {message.content}
          </Note>
        </AssistantTurn>
      );
    }
    const view = RESULT[kind === "proposal" ? "result_closed" : kind];
    return (
      <AssistantTurn>
        <s-box padding="small-200 base" border="base" borderRadius="large" accessibilityRole="status">
          <s-grid gridTemplateColumns="auto 1fr" gap="small-200" alignItems="start">
            <s-icon type={view.icon} tone={view.tone} />
            <s-paragraph>{message.content}</s-paragraph>
          </s-grid>
        </s-box>
      </AssistantTurn>
    );
  }

  if (message.kind === "notice") {
    return (
      <AssistantTurn>
        <Note icon="info" title="No answer this time" tone="neutral">
          {message.content}
        </Note>
      </AssistantTurn>
    );
  }

  return (
    <AssistantTurn>
      <s-stack gap="small-300">
        <s-box padding="small-200 base" border="base" borderRadius="large">
          <AnswerBody text={message.content} />
        </s-box>
        <s-text color="subdued">Checked against your data · {formatRelative(message.createdAt)}</s-text>
      </s-stack>
    </AssistantTurn>
  );
}

// ── the proposal card ───────────────────────────────────────────────────────

const CONFIRM_LABEL: Record<PublicProposal["type"], string> = {
  meta_pause_campaign: "Confirm pause",
  meta_resume_campaign: "Confirm resume",
  meta_set_daily_budget: "Confirm budget",
  meta_apply_budget_recommendation: "Confirm & apply",
};

type StatusIcon = "shield-check-mark" | "check-circle" | "alert-triangle" | "x-circle" | "disabled";
const STATUS_TONE: Record<ProposalTone, { tone: "neutral" | "info" | "success" | "warning" | "critical"; icon: StatusIcon }> = {
  pending: { tone: "neutral", icon: "shield-check-mark" },
  running: { tone: "info", icon: "shield-check-mark" },
  success: { tone: "success", icon: "check-circle" },
  warning: { tone: "warning", icon: "alert-triangle" },
  danger: { tone: "critical", icon: "x-circle" },
  muted: { tone: "neutral", icon: "disabled" },
};

export function ProposalCard({
  content,
  proposal,
  nowMs,
  deciding,
  onDecide,
}: {
  content: string;
  proposal: PublicProposal;
  nowMs: number;
  deciding: string | null;
  onDecide: (proposal: PublicProposal, decision: "confirm" | "cancel") => void;
}) {
  const view = proposalView(proposal, nowMs);
  const { title, details } = splitProposalSummary(content);
  const sending = deciding === proposal.id;
  const tone = STATUS_TONE[view.tone];
  return (
    <s-box border={view.canDecide ? "large strong" : "base"} borderRadius="large" background="base">
      <s-box padding="base">
        <s-stack gap="small-200">
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-text type="strong" tone="info">
              Proposed change
            </s-text>
            <s-text color="subdued">· {proposal.label}</s-text>
            <PlatformPill platform={proposal.platform} />
          </s-stack>
          <s-text type="strong">{title}</s-text>
          {details.map((line) => (
            <s-paragraph key={line} color="subdued">
              {line}
            </s-paragraph>
          ))}
        </s-stack>
      </s-box>
      <s-divider />
      <s-box padding="small-200 base" background="subdued">
        <s-grid gridTemplateColumns="1fr auto" gap="small-200" alignItems="center">
          <s-stack direction="inline" gap="small-200" alignItems="center" accessibilityRole="status">
            {sending || view.tone === "running" ? (
              <s-spinner size="base" accessibilityLabel="Sending to Meta" />
            ) : (
              <s-icon type={tone.icon} tone={tone.tone} />
            )}
            <s-text tone={sending ? "info" : tone.tone}>
              {sending
                ? "Sending to Meta — this can take up to a minute…"
                : view.canDecide
                  ? `Nothing is sent until you confirm${view.expiry ? ` · ${view.expiry.toLowerCase()}` : ""}`
                  : view.label}
            </s-text>
          </s-stack>
          {view.canDecide ? (
            <s-stack direction="inline" gap="small-200">
              <s-button variant="tertiary" disabled={deciding !== null} onClick={() => onDecide(proposal, "cancel")}>
                Cancel
              </s-button>
              <s-button
                variant="primary"
                loading={sending}
                disabled={deciding !== null && !sending}
                onClick={() => onDecide(proposal, "confirm")}
              >
                {CONFIRM_LABEL[proposal.type]}
              </s-button>
            </s-stack>
          ) : null}
        </s-grid>
      </s-box>
    </s-box>
  );
}

// ── waiting, follow-ups, errors ─────────────────────────────────────────────

/**
 * While a turn is being answered. It says what is actually happening and, past a
 * few seconds, how long it has been — no fake steps and no invented progress.
 */
export function ThinkingRow({ label, seconds }: { label: string; seconds: number }) {
  return (
    <AssistantTurn>
      <s-box padding="small-200 base" border="base" borderRadius="large" accessibilityRole="status">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-spinner size="base" accessibilityLabel={label} />
          <s-text color="subdued">
            {label}
            {seconds >= 5 ? ` · ${seconds}s` : ""}
          </s-text>
        </s-stack>
      </s-box>
    </AssistantTurn>
  );
}

/**
 * The answer AS IT IS WRITTEN — not yet checked. The same renderer as a finished
 * answer so the swap does not jump, but plainly labelled (and dashed): it is
 * replaced by the saved answer only once every figure passed the check, and
 * withdrawn if it did not. A table is held back until its header row is
 * complete, so raw pipes never flash.
 */
export function StreamingAnswer({ text, checking }: { text: string; checking: boolean }) {
  return (
    <AssistantTurn>
      <s-stack gap="small-300">
        <s-box padding="small-200 base" border="base strong dashed" borderRadius="large">
          <AnswerBody text={stableStreamingText(text)} />
        </s-box>
        <s-stack direction="inline" gap="small-200" alignItems="center" accessibilityRole="status">
          <s-spinner size="base" accessibilityLabel="Writing" />
          <s-text color="subdued">{checking ? "Checking every figure against your data…" : "Draft — not yet checked against your data"}</s-text>
        </s-stack>
      </s-stack>
    </AssistantTurn>
  );
}

/** A planned live read that did not happen — beside the answer it affected. */
export function DegradedNote({ reason }: { reason: string }) {
  return (
    <s-grid gridTemplateColumns="auto 1fr" gap="small-200" alignItems="start">
      <s-icon type="alert-triangle" tone="warning" />
      <s-text tone="warning">Live figures unavailable — {reason} This answer used saved data.</s-text>
    </s-grid>
  );
}

export function FollowUps({ items, onPick }: { items: Suggestion[]; onPick: (s: Suggestion) => void }) {
  if (items.length === 0) return null;
  return (
    <s-stack gap="small-300" alignItems="start" accessibilityLabel="Suggested follow-ups">
      {items.map((s) => (
        <s-button key={s.label} variant="tertiary" icon="arrow-up-right" onClick={() => onPick(s)}>
          {s.prompt}
        </s-button>
      ))}
    </s-stack>
  );
}

export function ErrorBanner({ message, onRetry, onDismiss }: { message: string; onRetry: (() => void) | null; onDismiss: () => void }) {
  return (
    <s-banner tone="critical" dismissible onDismiss={onDismiss}>
      <s-paragraph>{message}</s-paragraph>
      {onRetry ? (
        <s-button slot="secondary-actions" icon="refresh" onClick={onRetry}>
          Retry
        </s-button>
      ) : null}
    </s-banner>
  );
}

// ── the conversation list ───────────────────────────────────────────────────

export function ConversationList({
  conversations,
  loading,
  activeId,
  confirmDelete,
  busy,
  onSelect,
  onDelete,
}: {
  conversations: ConversationSummary[];
  loading: boolean;
  activeId: string | null;
  /** The conversation the delete confirmation is open for. */
  confirmDelete: string | null;
  busy: boolean;
  onSelect: (id: string) => void;
  /** Asks to delete: the page opens its confirmation. */
  onDelete: (id: string) => void;
}) {
  if (loading && conversations.length === 0) {
    return (
      <s-stack direction="inline" gap="small-200" alignItems="center">
        <s-spinner size="base" accessibilityLabel="Loading conversations" />
        <s-text color="subdued">Loading conversations…</s-text>
      </s-stack>
    );
  }
  if (conversations.length === 0) {
    return (
      <s-box padding="large">
        <s-stack gap="small-200" alignItems="center">
          <AssistantMark />
          <s-text type="strong">No conversations yet</s-text>
          <s-text color="subdued">Ask a question to start one. Conversations are saved to this business only.</s-text>
        </s-stack>
      </s-box>
    );
  }
  return (
    <s-stack gap="small-200">
      {conversations.map((conversation) => {
        const active = conversation.id === activeId;
        return (
          <s-box
            key={conversation.id}
            border={active || confirmDelete === conversation.id ? "base strong" : "base"}
            borderRadius="base"
            background={active ? "subdued" : "base"}
          >
            <s-grid gridTemplateColumns="1fr auto" gap="small-200" alignItems="center">
              <s-clickable
                onClick={() => onSelect(conversation.id)}
                disabled={busy}
                padding="small-200 base"
                accessibilityLabel={`Open “${conversation.title}”`}
              >
                <s-stack gap="small-300">
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    <s-text type="strong">{conversation.title}</s-text>
                    {active ? <s-badge tone="info">Open</s-badge> : null}
                  </s-stack>
                  <s-text color="subdued">
                    {formatRelative(conversation.updatedAt)} · {conversation.messageCount} message{conversation.messageCount === 1 ? "" : "s"}
                  </s-text>
                </s-stack>
              </s-clickable>
              <s-box paddingInlineEnd="small-200">
                <s-button
                  variant="tertiary"
                  tone="critical"
                  icon="delete"
                  disabled={busy}
                  onClick={() => onDelete(conversation.id)}
                  accessibilityLabel={`Delete “${conversation.title}”`}
                />
              </s-box>
            </s-grid>
          </s-box>
        );
      })}
    </s-stack>
  );
}
