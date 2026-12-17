"use client";

import { Fragment, useEffect, useEffectEvent, useRef, useState } from "react";
import { contextHintFromLocation, type AssistantContext, type AssistantContextHint } from "@/lib/assistant/context";
import type { KnowledgeLine } from "@/lib/assistant/knowledge/describe";
import type { PublicProposal } from "@/lib/assistant/actions/flow";
import { detectActionIntent } from "@/lib/assistant/actions/intent";
import type { PageSnapshot } from "@/lib/assistant/page/snapshot";
import { ASSISTANT_STREAM_CONTENT_TYPE, StreamEventDecoder } from "@/lib/assistant/stream";
import { contextChangeIndices, followUps, pinnedProposal, starterSuggestions, type Suggestion } from "@/lib/assistant/ui";
import { ConfirmModal } from "@/components/polaris/ConfirmModal";
import { takeHandoff } from "./handoff";
import {
  ContextDetails,
  ContextDivider,
  ContextLine,
  ConversationList,
  ErrorBanner,
  FollowUps,
  MessageRow,
  ProposalCard,
  DegradedNote,
  StarterPanel,
  StreamingAnswer,
  ThinkingRow,
  type ConversationSummary,
  type Message,
} from "./AssistantParts";

// ─────────────────────────────────────────────────────────────────────────────
// THE ASSISTANT, AS A PAGE (Phase 9). Ported from
// ../adpilot-saas/components/assistant/AssistantDrawer.tsx (`AssistantLauncher`): the
// drawer's state and logic, kept — conversations (list, switch, delete), new
// conversation, streamed answers (NDJSON; `delta` is an unchecked preview, `done` is the
// only answer, a stream without `done` is a disconnect that re-reads the saved
// conversation), the context header and its details, starter suggestions (the server's
// first), follow-ups, the pinned proposal, proposal cards with Confirm/Cancel, context
// dividers, the page toggle, errors with Retry, and the placeholder rules.
//
// CHANGED (the assistant is a Polaris page at `/app/assistant`, user decision 2026-12-04):
//   · No open/close, launcher button, overlay, Escape handler, body-scroll lock or portal:
//     the page is always "open". What the drawer did on open (read the context's knowledge
//     and the conversation list) runs once on mount.
//   · No global `adpilot:assistant-ask` listener and no `document.documentElement.dataset
//     .assistant = "1"` flag: the drawer used them so buttons on the page could reach it.
//     Here "Ask the assistant" saves a HAND-OFF and navigates (components/assistant/
//     handoff.ts, components/ui/AskAssistantButton.tsx), and this page takes it ONCE on
//     mount (`takeHandoff()`; guarded by a ref so React StrictMode's double effect cannot
//     take or send twice). The button hides itself on this page by its path.
//   · THE CONTEXT comes from where the merchant came FROM — the hand-off's `from`, else the
//     page's `?from=` — through the same `contextHintFromLocation(path, search)`; never
//     from this page's own URL. A hand-off is used only when its `from` is this page's
//     `?from=` (the button always sends both), so a stale, unconsumed hand-off cannot fire
//     a question on a plain visit. With neither, the hint is empty: the whole business.
//   · An EXISTING campaign: the SaaS Campaigns page sent `{ platform, campaignId }` through
//     the event. Here its path (`/app/campaigns/existing/{platform}/{id}`) is the `from`,
//     which `contextHintFromLocation` already turns into the same external hint.
//   · THE PAGE TOGGLE: the drawer read the live page at the moment of sending. A page
//     cannot read another page, so the snapshot is the one captured at the PRESS
//     (`capturePageSnapshot` in the button) and carried in the hand-off. "Use the page I
//     came from" is shown only when there is one; it starts ON unless the merchant turned
//     it off before (the SaaS's remembered choice, same localStorage key), and the
//     snapshot is sent with each question only while it stays on. The server scrubs it
//     again, never stores it, and never offers it to an action request (unchanged).
//   · A hand-off question is sent once, automatically, in a fresh conversation — what the
//     drawer did after opening for a message's "Ask the assistant".
//   · Deleting a conversation asks in a `ConfirmModal` (the SaaS asked with a second press).
//   · The composer is an `s-text-area` (3 rows; Polaris cannot auto-grow it or move the
//     caret, so `fitInput` and `setSelectionRange` are gone); Enter sends, Shift+Enter is a
//     new line, as before. The send button shows Polaris's `loading` state.
//   · The header (title, Conversations/back, New conversation, context line) is the first
//     section of the page; the "list" view replaces the transcript, as in the drawer.
//   · The newest turn is scrolled into view (same rule, without the drawer's `open` dep).
//   · A conversation started here is put at the top of the list without duplicating it
//     if the list (loaded at the same time) already holds it.
// ─────────────────────────────────────────────────────────────────────────────

function hintQuery(hint: AssistantContextHint): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(hint)) if (value) params.set(key, value);
  return params.toString();
}

async function readJson<T>(response: Response): Promise<T & { error?: string }> {
  return (await response.json().catch(() => ({}))) as T & { error?: string };
}

function placeholderFor(context: AssistantContext | null, deciding: boolean): string {
  if (deciding) return "Waiting for Meta to answer…";
  if (context?.campaign && context.platform === "meta" && !context.adSet && !context.ad) return "Ask a question or request a change…";
  if (context?.campaign) return "Ask about this campaign…";
  return "Ask about this business…";
}

/** The hint for the page the merchant came from — never this page's own URL. */
function hintFromOrigin(from: string | null): AssistantContextHint {
  if (!from) return {};
  const at = from.indexOf("?");
  return at === -1 ? contextHintFromLocation(from, "") : contextHintFromLocation(from.slice(0, at), from.slice(at));
}

const PAGE_READ_KEY = "adpilot:assistant:read-page";
const BASE = "/api/assistant";

function rememberedPageChoice(): boolean {
  try {
    return window.localStorage.getItem(PAGE_READ_KEY) !== "off";
  } catch {
    return true;
  }
}

export function AssistantWorkspace({ workspaceName, from }: { workspaceName: string | null; from: string | null }) {
  const name = workspaceName ?? null;

  const [view, setView] = useState<"chat" | "list">("chat");
  const [context, setContext] = useState<AssistantContext | null>(null);
  const [contextLoading, setContextLoading] = useState(true);
  const [contextNote, setContextNote] = useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [knowledge, setKnowledge] = useState<KnowledgeLine[] | null>(null);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [active, setActive] = useState<{ id: string; title: string } | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  /** Proposals by the message that presented them. */
  const [proposals, setProposals] = useState<Record<string, PublicProposal>>({});
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(false);
  /** The question in flight, and when it was sent. */
  const [pending, setPending] = useState<{ text: string; startedAt: number } | null>(null);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; retry: string | null } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  // Starter questions built on the server from this account's saved data; null until read.
  const [dynamicSuggestions, setDynamicSuggestions] = useState<Suggestion[] | null>(null);
  /** Follow-ups the SERVER derived for the latest answered turn, keyed by that answer's message id. */
  const [serverFollowUps, setServerFollowUps] = useState<{ afterMessageId: string; items: string[] } | null>(null);
  /** The streamed, UNCHECKED preview of the answer being written. Never saved; replaced by `done`. */
  const [preview, setPreview] = useState("");
  const [stage, setStage] = useState<"reading" | "writing" | "checking">("reading");
  /** A live read this turn planned but could not make — shown under that answer. */
  const [degraded, setDegraded] = useState<{ afterMessageId: string; reason: string } | null>(null);
  /** The clock expiry and the waiting timer read — set in handlers and ticked by an interval. */
  const [nowMs, setNowMs] = useState(0);
  const transcriptEnd = useRef<HTMLElementTagNameMap["s-box"] | null>(null);
  const inputRef = useRef<HTMLElementTagNameMap["s-text-area"] | null>(null);

  /** Where the merchant came from (the hand-off's `from`, else `?from=`); set once on mount. */
  const originRef = useRef<string | null>(from);
  /** The page they came from, as captured when they pressed "Ask the assistant". Never re-read. */
  const [pageSnapshot, setPageSnapshot] = useState<PageSnapshot | null>(null);
  // Whether to send that page with a question. The merchant's choice, remembered in this
  // browser only (storage can be unavailable — then it is just on).
  const [usePage, setUsePage] = useState<boolean>(true);
  function changeUsePage(next: boolean) {
    setUsePage(next);
    try {
      window.localStorage.setItem(PAGE_READ_KEY, next ? "on" : "off");
    } catch {
      // The choice still applies for this session.
    }
  }

  function currentHint(): AssistantContextHint {
    return hintFromOrigin(originRef.current);
  }

  function rememberProposals(list: readonly (PublicProposal | null | undefined)[]) {
    setProposals((current) => {
      const next = { ...current };
      for (const p of list) if (p) next[p.messageId] = p;
      return next;
    });
  }

  function setDraft(text: string, focus = false) {
    setInput(text);
    // After React writes the value, put the focus in the box.
    if (focus) requestAnimationFrame(() => inputRef.current?.focus());
  }

  async function loadConversations() {
    setListLoading(true);
    try {
      const response = await fetch(`${BASE}/conversations`, { cache: "no-store" });
      const body = await readJson<{ conversations?: ConversationSummary[] }>(response);
      if (!response.ok) throw new Error(body.error ?? "Conversations could not be loaded.");
      setConversations(body.conversations ?? []);
    } finally {
      setListLoading(false);
    }
  }

  /** What the drawer did when it opened: read the context's knowledge and the list. */
  async function openAssistant() {
    setError(null);
    setContextNote(null);
    setNowMs(Date.now());
    setContextLoading(true);
    const hint = currentHint();
    const [contextResult] = await Promise.allSettled([
      fetch(`${BASE}/knowledge?${hintQuery(hint)}`, { cache: "no-store" }).then(async (response) => {
        const body = await readJson<{ context?: AssistantContext; summary?: KnowledgeLine[]; suggestions?: Suggestion[] }>(response);
        if (!response.ok) throw new Error(body.error ?? "The page context could not be read.");
        setKnowledge(body.summary ?? null);
        setDynamicSuggestions(body.suggestions ?? null);
        return body.context ?? null;
      }),
      loadConversations().catch((err: unknown) =>
        setError({ message: err instanceof Error ? err.message : "Conversations could not be loaded.", retry: null }),
      ),
    ]);
    setContextLoading(false);
    if (contextResult.status === "fulfilled") {
      setContext(contextResult.value);
    } else {
      setContext(null);
      setKnowledge(null);
      setContextNote(
        `${contextResult.reason instanceof Error ? contextResult.reason.message : "The page context could not be read."} ` +
          "Using this business as a whole.",
      );
    }
  }

  function newConversation() {
    setActive(null);
    setMessages([]);
    setProposals({});
    setDraft("", true);
    setError(null);
    setView("chat");
  }

  async function selectConversation(id: string, options: { keepError?: boolean } = {}) {
    setOpening(true);
    if (!options.keepError) setError(null);
    setView("chat");
    try {
      const response = await fetch(`${BASE}/conversations/${encodeURIComponent(id)}`, { cache: "no-store" });
      const body = await readJson<{ conversation?: ConversationSummary; messages?: Message[]; proposals?: PublicProposal[] }>(response);
      if (!response.ok || !body.conversation) throw new Error(body.error ?? "That conversation could not be opened.");
      setActive({ id: body.conversation.id, title: body.conversation.title });
      setMessages(body.messages ?? []);
      setProposals({});
      rememberProposals(body.proposals ?? []);
      setNowMs(Date.now());
    } catch (err) {
      setError({ message: err instanceof Error ? err.message : "Something went wrong.", retry: null });
    } finally {
      setOpening(false);
    }
  }

  async function deleteConversation(id: string) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`${BASE}/conversations/${encodeURIComponent(id)}`, { method: "DELETE" });
      const body = await readJson<object>(response);
      if (!response.ok) throw new Error(body.error ?? "That conversation could not be deleted.");
      setConversations((list) => list.filter((c) => c.id !== id));
      if (active?.id === id) newConversation();
    } catch (err) {
      setError({ message: err instanceof Error ? err.message : "Something went wrong.", retry: null });
    } finally {
      setConfirmDelete(null);
      setBusy(false);
    }
  }

  type TurnBody = {
    conversation?: ConversationSummary;
    messages?: Message[];
    context?: AssistantContext;
    summary?: KnowledgeLine[];
    proposal?: PublicProposal | null;
    followUps?: string[];
    liveData?: { requested: boolean; status?: string; reason?: string };
    error?: string;
  };

  /** One finished turn — from the JSON body, or a stream's `done` payload (the same body). */
  function applyTurn(body: TurnBody) {
    const lastId = body.messages?.[body.messages.length - 1]?.id;
    setServerFollowUps(lastId && body.followUps?.length ? { afterMessageId: lastId, items: body.followUps } : null);
    setDegraded(
      lastId && body.liveData?.requested && body.liveData.status === "unavailable" && body.liveData.reason
        ? { afterMessageId: lastId, reason: body.liveData.reason }
        : null,
    );
    if (body.summary) setKnowledge(body.summary);
    // The context the server actually resolved for this turn — the header follows it.
    if (body.context) setContext(body.context);
    if (!active && body.conversation) {
      const started = body.conversation;
      setActive({ id: started.id, title: started.title });
      setMessages(body.messages ?? []);
      setConversations((list) => [started, ...list.filter((c) => c.id !== started.id)]);
    } else {
      setMessages((list) => [...list, ...(body.messages ?? [])]);
      // A new proposal supersedes any open one in this conversation (server-side); show that too.
      if (body.proposal) {
        setProposals((current) =>
          Object.fromEntries(
            Object.entries(current).map(([k, p]) => [k, p.outcome === "awaiting" ? { ...p, status: "superseded", outcome: "replaced" } : p]),
          ),
        );
      }
    }
    rememberProposals([body.proposal]);
    setNowMs(Date.now());
  }

  /**
   * Send a question. `page` overrides the toggle for the hand-off's own question, which is
   * sent before the toggle's state has rendered; otherwise the captured page goes only
   * while "use the page I came from" is on.
   */
  async function send(text?: string, options: { page?: PageSnapshot | null } = {}) {
    const content = (text ?? input).trim();
    if (!content || busy || deciding) return;
    setBusy(true);
    setError(null);
    const startedAt = Date.now();
    setNowMs(startedAt);
    setPending({ text: content, startedAt });
    setPreview("");
    setStage("reading");
    if (text === undefined) setDraft("");
    const hint = currentHint();
    const page = options.page !== undefined ? options.page : usePage ? pageSnapshot : null;
    const conversationId = active?.id ?? null;
    try {
      const target = conversationId ? `${BASE}/conversations/${encodeURIComponent(conversationId)}/messages` : `${BASE}/conversations`;
      const response = await fetch(target, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: ASSISTANT_STREAM_CONTENT_TYPE },
        // The page captured at the press, and only while the merchant leaves the toggle on.
        body: JSON.stringify({ content, context: hint, ...(page ? { page } : {}) }),
      });

      // A refusal before the turn starts (bad request, not found) is still plain JSON.
      if (!(response.headers.get("content-type") ?? "").includes(ASSISTANT_STREAM_CONTENT_TYPE) || !response.body) {
        const body = await readJson<TurnBody>(response);
        if (!response.ok || (!conversationId && !body.conversation)) throw new Error(body.error ?? "The message could not be sent.");
        applyTurn(body);
        return;
      }

      const decoder = new StreamEventDecoder();
      const reader = response.body.getReader();
      const utf8 = new TextDecoder();
      let finished = false;
      const handle = (events: ReturnType<StreamEventDecoder["push"]>) => {
        for (const event of events) {
          if (event.type === "status") setStage(event.stage);
          else if (event.type === "delta") setPreview((p) => p + event.text);
          else if (event.type === "reset") setPreview("");
          else if (event.type === "done") {
            finished = true;
            setPreview("");
            const body = event.payload as TurnBody;
            if (!conversationId && !body.conversation) throw new Error("The message could not be sent.");
            applyTurn(body);
          } else if (event.type === "error") {
            finished = true;
            setPreview("");
            throw new Error(event.error);
          }
        }
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        handle(decoder.push(utf8.decode(value, { stream: true })));
      }
      handle(decoder.flush());

      if (!finished) {
        // A DISCONNECT: the preview was never checked, so it is discarded, and the
        // saved conversation — which holds only what passed the check — is re-read.
        setPreview("");
        if (conversationId) await selectConversation(conversationId, { keepError: true });
        else await loadConversations().catch(() => undefined);
        throw new Error("The connection dropped before the answer finished, so the unchecked draft was discarded. Your question is saved — open it from Conversations or try again.");
      }
    } catch (err) {
      // The question is offered back, not lost: Retry resends exactly what was asked.
      setError({ message: err instanceof Error ? err.message : "The message could not be sent.", retry: content });
    } finally {
      setPreview("");
      setPending(null);
      setBusy(false);
    }
  }

  async function decide(proposal: PublicProposal, decision: "confirm" | "cancel") {
    if (!active || deciding) return;
    const conversationId = active.id;
    setDeciding(proposal.id);
    setError(null);
    try {
      const response = await fetch(
        `${BASE}/conversations/${encodeURIComponent(conversationId)}/actions/${encodeURIComponent(proposal.id)}`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision }) },
      );
      const body = await readJson<{ proposal?: PublicProposal | null; messages?: Message[] }>(response);
      rememberProposals([body.proposal]);
      setNowMs(Date.now());
      // A replay or an already-settled proposal comes back with its current state.
      if (!response.ok) throw new Error(body.error ?? "That could not be done.");
      setMessages((list) => [...list, ...(body.messages ?? [])]);
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      // A dropped connection says nothing about what the server did: re-read the
      // conversation so the card shows the ACTUAL outcome rather than a guess.
      if (err instanceof TypeError || !message) {
        setError({ message: "The connection dropped before AutoAds AI answered, so this shows the latest saved state. Nothing is retried.", retry: null });
        await selectConversation(conversationId, { keepError: true });
      } else {
        setError({ message, retry: null });
      }
    } finally {
      setDeciding(null);
    }
  }

  function pick(s: Suggestion) {
    if (s.mode === "send") void send(s.prompt);
    else setDraft(s.prompt, true);
  }

  // ON MOUNT, ONCE: take the hand-off, settle where the merchant came from, read the
  // context and the list, and send the hand-off's question. The ref keeps React
  // StrictMode's second effect run from taking or sending anything again.
  const started = useRef(false);
  const start = useEffectEvent(() => {
    if (started.current) return;
    started.current = true;
    const taken = takeHandoff();
    // The button always sends `?from=` equal to the hand-off's `from`; anything else is
    // a stale hand-off from another visit and is dropped (it was already removed).
    const handoff = taken && taken.from === from ? taken : null;
    originRef.current = handoff?.from ?? from;
    void begin(handoff?.page ?? null, handoff?.question ?? null);
  });
  async function begin(snapshot: PageSnapshot | null, question: string | null) {
    const allowPage = snapshot !== null && rememberedPageChoice();
    setPageSnapshot(snapshot);
    setUsePage(allowPage);
    // A message's "Ask the assistant": the merchant's deliberate press, so sending it is
    // not a surprise model call. A fresh conversation, as the drawer opened one.
    await Promise.all([openAssistant(), question ? send(question, { page: allowPage ? snapshot : null }) : null]);
  }
  useEffect(() => {
    start();
  }, []);

  // The clock: every second while a question is being answered (the waiting
  // timer), every 15 s while a proposal awaits (its expiry). Otherwise still.
  const awaiting = Object.values(proposals).some((p) => p.outcome === "awaiting");
  const tickMs = pending ? 1_000 : awaiting ? 15_000 : null;
  useEffect(() => {
    if (tickMs === null) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), tickMs);
    return () => window.clearInterval(timer);
  }, [tickMs]);

  // Keep the newest turn in view. A DOM side effect, not state.
  useEffect(() => {
    transcriptEnd.current?.scrollIntoView({ block: "end" });
  }, [messages.length, pending, view]);

  const dividers = contextChangeIndices(messages);
  const pinned = pinnedProposal(proposals, messages.map((m) => m.id), nowMs);
  const pinnedMessage = pinned ? messages.find((m) => m.id === pinned.messageId) ?? null : null;
  const suggestions = dynamicSuggestions && dynamicSuggestions.length > 0 ? dynamicSuggestions : starterSuggestions(context);
  // The server's follow-ups (derived from what this answer was about) win for the turn they belong to.
  const lastMessageId = messages[messages.length - 1]?.id;
  const nextSteps: Suggestion[] =
    busy || deciding
      ? []
      : serverFollowUps && serverFollowUps.afterMessageId === lastMessageId && pinned === null
        ? serverFollowUps.items.map((prompt) => ({ label: prompt, prompt, kind: "ask", mode: "send" }))
        : followUps(context, messages, pinned !== null, dynamicSuggestions);
  const pendingLabel = pending
    ? detectActionIntent(pending.text).requested
      ? "Checking your request against your data"
      : stage === "writing"
        ? "Writing the answer"
        : stage === "checking"
          ? "Checking every figure against your data"
          : "Reading your data"
    : "";
  const waitedSeconds = pending ? Math.max(0, Math.floor((nowMs - pending.startedAt) / 1000)) : 0;
  const locked = busy || deciding !== null;
  const showStarter = view === "chat" && !opening && messages.length === 0 && !pending;
  const deleting = confirmDelete ? conversations.find((c) => c.id === confirmDelete) ?? null : null;

  return (
    <s-stack gap="base">
      {/* ── header: title, then ONE context line ───────────────────── */}
      <s-section>
        <s-stack gap="small-200">
          <s-grid gridTemplateColumns="1fr auto" gap="small-200" alignItems="center">
            <s-heading>{view === "list" ? "Conversations" : active?.title ?? "Assistant"}</s-heading>
            <s-stack direction="inline" gap="small-200">
              {view === "list" ? (
                <s-button variant="tertiary" icon="arrow-left" onClick={() => setView("chat")}>
                  Back to the conversation
                </s-button>
              ) : (
                <s-button variant="tertiary" icon="chat" onClick={() => setView("list")}>
                  Conversations
                </s-button>
              )}
              <s-button
                icon="compose"
                onClick={newConversation}
                disabled={locked || (view === "chat" && !active && messages.length === 0)}
                accessibilityLabel="Start a new conversation"
              >
                New conversation
              </s-button>
            </s-stack>
          </s-grid>
          <ContextLine
            workspaceName={name}
            context={context}
            loading={contextLoading}
            expanded={detailsOpen}
            onToggle={() => setDetailsOpen((v) => !v)}
          />
          {contextNote ? <s-text tone="warning">{contextNote}</s-text> : null}
          {detailsOpen ? <ContextDetails context={context} lines={knowledge} /> : null}
        </s-stack>
      </s-section>

      {/* ── body ─────────────────────────────────────────────────────── */}
      <s-section accessibilityLabel={view === "list" ? "Conversations" : active?.title ?? "Conversation"}>
        {view === "list" ? (
          <ConversationList
            conversations={conversations}
            loading={listLoading}
            activeId={active?.id ?? null}
            confirmDelete={confirmDelete}
            busy={locked || opening}
            onSelect={(id) => void selectConversation(id)}
            onDelete={(id) => setConfirmDelete(id)}
          />
        ) : opening ? (
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-spinner size="base" accessibilityLabel="Opening the conversation" />
            <s-text color="subdued">Opening the conversation…</s-text>
          </s-stack>
        ) : showStarter ? (
          <StarterPanel workspaceName={name} context={context} suggestions={suggestions} onPick={pick} />
        ) : (
          <s-stack gap="base">
            {messages.map((message, i) => (
              <Fragment key={message.id}>
                {dividers.has(i) ? <ContextDivider context={message.context} /> : null}
                <MessageRow
                  message={message}
                  proposal={proposals[message.id] ?? null}
                  pinned={pinned?.messageId === message.id}
                  nowMs={nowMs}
                  deciding={deciding}
                  onDecide={decide}
                />
              </Fragment>
            ))}
            {pending ? (
              <>
                <s-stack alignItems="end">
                  <s-box maxInlineSize="85%" padding="small-200 base" background="strong" borderRadius="large">
                    <s-paragraph>{pending.text}</s-paragraph>
                  </s-box>
                </s-stack>
                {preview ? (
                  <StreamingAnswer text={preview} checking={stage === "checking"} />
                ) : (
                  <ThinkingRow label={pendingLabel} seconds={waitedSeconds} />
                )}
              </>
            ) : null}
            {degraded && degraded.afterMessageId === lastMessageId && !pending ? <DegradedNote reason={degraded.reason} /> : null}
            <FollowUps items={nextSteps} onPick={pick} />
            <s-box ref={transcriptEnd} />
          </s-stack>
        )}
      </s-section>

      {/* ── the decision that must not scroll away ─────────────────── */}
      {view === "chat" && pinned && pinnedMessage ? (
        <ProposalCard content={pinnedMessage.content} proposal={pinned} nowMs={nowMs} deciding={deciding} onDecide={decide} />
      ) : null}

      {error ? (
        <ErrorBanner
          message={error.message}
          onRetry={error.retry ? () => void send(error.retry ?? undefined) : null}
          onDismiss={() => setError(null)}
        />
      ) : null}

      {/* ── composer ─────────────────────────────────────────────────── */}
      {view === "chat" ? (
        <s-section>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void send();
            }}
            onKeyDown={(event) => {
              // Enter sends, Shift+Enter is a new line. The key event leaves the text
              // area's shadow DOM retargeted to the `s-text-area`, so it is caught here.
              if (event.target !== inputRef.current) return;
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }}
          >
            <s-stack gap="small-200">
              <s-grid gridTemplateColumns="1fr auto" gap="small-200" alignItems="end">
                <s-text-area
                  ref={inputRef}
                  label="Message"
                  labelAccessibilityVisibility="exclusive"
                  rows={3}
                  maxLength={4000}
                  value={input}
                  disabled={deciding !== null}
                  placeholder={placeholderFor(context, deciding !== null)}
                  onInput={(event) => setInput(event.currentTarget.value)}
                />
                <s-button
                  type="submit"
                  variant="primary"
                  icon="send"
                  loading={busy}
                  disabled={locked || input.trim().length === 0}
                  accessibilityLabel="Send"
                >
                  Send
                </s-button>
              </s-grid>
              {pageSnapshot ? (
                <s-checkbox
                  label="Use the page I came from (what you saw and had typed there)"
                  details="Sent with each question while this is on, never saved, and passwords are never read."
                  checked={usePage}
                  onChange={(event) => changeUsePage(event.currentTarget.checked)}
                />
              ) : null}
              <s-text color="subdued">Enter to send · Shift+Enter for a new line · Every figure is checked against your data</s-text>
            </s-stack>
          </form>
        </s-section>
      ) : null}

      <ConfirmModal
        open={deleting !== null}
        onClose={() => setConfirmDelete(null)}
        heading="Delete this conversation?"
        confirmLabel="Delete"
        confirmTone="critical"
        busy={busy}
        onConfirm={() => {
          if (confirmDelete) void deleteConversation(confirmDelete);
        }}
      >
        <s-paragraph>
          {deleting ? `“${deleting.title}” and its messages are deleted from this business. This cannot be undone.` : null}
        </s-paragraph>
      </ConfirmModal>
    </s-stack>
  );
}
