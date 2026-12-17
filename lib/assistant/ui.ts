import { META_ADS_ENABLED } from "../ui/features";
import { describeContext, type AssistantContext, type DescribableContext } from "./context";
import { PROPOSAL_FOOTER, type ProposalOutcome } from "./actions/messages";

// ─────────────────────────────────────────────────────────────────────────────
// THE ASSISTANT DRAWER'S VIEW MODEL — pure, no React, relative imports only.
//
// Everything here decides how something is SHOWN, never what it means: the
// server has already decided what a message is, what a proposal came to and
// what context each turn was asked in. Keeping this out of the component is
// what lets it be tested, and what stops the drawer growing its own rules.
// ─────────────────────────────────────────────────────────────────────────────

// ── answer text → blocks ────────────────────────────────────────────────────
//
// The answer is the model's plain text, already checked by `grounding.ts`. It is
// rendered as React TEXT NODES — never as HTML — so formatting is limited to
// what can be expressed that way: paragraphs, bullet and numbered lists, and
// **bold**. Nothing is dropped, reordered or rewritten; this is layout only.

export type InlineSpan = { text: string; bold: boolean };
export type AnswerBlock =
  | { kind: "heading"; spans: InlineSpan[] }
  | { kind: "table"; head: InlineSpan[][]; rows: InlineSpan[][][]; numeric: boolean[] }
  | { kind: "metrics"; rows: { label: string; value: InlineSpan[] }[] }
  /** "Source: …" — where the figures came from and when. Shown as a footnote. */
  | { kind: "source"; text: string }
  | { kind: "paragraph"; spans: InlineSpan[] }
  | { kind: "bullets"; items: InlineSpan[][] }
  | { kind: "numbers"; items: InlineSpan[][] };

const BULLET = /^\s*(?:[-•*])\s+(.*)$/;
const NUMBERED = /^\s*\d{1,2}[.)]\s+(.*)$/;
/** A pipe-table row, and the separator row that must follow its header. */
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;
/** "Label: value" — a short label, then a value. Two or more in a row become a metrics grid. */
const METRIC_LINE = /^(?:\*\*)?([A-Za-z][^:\n]{0,41}?)(?:\*\*)?:\s+(\S.*)$/;
/** A cell that reads as a figure (money, a count, a percentage, a multiple, or "—"). */
const NUMERIC_CELL = /^(?:—|-|[+-]?[\d.,]+\s*(?:%|x|[A-Z]{3})?|[A-Z]{3}\s*[\d.,]+)$/;

function cells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

/** A short line ending in a colon, on its own ("What to check:"), introduces what follows. */
const LABEL_LINE = /^(?:\*\*)?([^:\n]{2,60}):(?:\*\*)?$/;

export function inlineSpans(text: string): InlineSpan[] {
  const spans: InlineSpan[] = [];
  const parts = text.split(/(\*\*[^*\n]+\*\*)/g);
  for (const part of parts) {
    if (!part) continue;
    const bold = /^\*\*[^*\n]+\*\*$/.test(part);
    spans.push({ text: bold ? part.slice(2, -2) : part, bold });
  }
  return spans;
}

export function parseAnswer(text: string): AnswerBlock[] {
  const blocks: AnswerBlock[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: "paragraph", spans: inlineSpans(paragraph.join(" ")) });
    paragraph = [];
  };
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trimEnd();
    // ── a table: a header row immediately followed by a separator row ──
    if (TABLE_ROW.test(line) && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1])) {
      flush();
      const head = cells(line);
      const body: string[][] = [];
      let j = i + 2;
      while (j < lines.length && TABLE_ROW.test(lines[j])) {
        body.push(cells(lines[j]));
        j += 1;
      }
      const numeric = head.map((_, c) => body.length > 0 && body.every((r) => NUMERIC_CELL.test(r[c] ?? "")));
      blocks.push({ kind: "table", head: head.map(inlineSpans), rows: body.map((r) => head.map((_, c) => inlineSpans(r[c] ?? ""))), numeric });
      i = j - 1;
      continue;
    }
    // ── the source / freshness line ──
    const source = /^\s*(?:\*\*)?Source:(?:\*\*)?\s*(.+)$/i.exec(line);
    if (source) {
      flush();
      blocks.push({ kind: "source", text: source[1].trim() });
      continue;
    }
    // ── a metrics grid: two or more consecutive "Label: value" lines ──
    const metric = paragraph.length === 0 ? METRIC_LINE.exec(line.trim()) : null;
    const nextLine = i + 1 < lines.length ? lines[i + 1].trim() : "";
    const nextMetric = /^(?:\*\*)?Source:/i.test(nextLine) ? null : METRIC_LINE.exec(nextLine);
    const last = blocks[blocks.length - 1];
    // A grid continues only on the very next line — a blank line ends it.
    const continuesGrid = last?.kind === "metrics" && i > 0 && METRIC_LINE.test(lines[i - 1].trim());
    if (metric && (nextMetric || continuesGrid)) {
      const row = { label: metric[1].trim(), value: inlineSpans(metric[2].trim()) };
      if (last && last.kind === "metrics") last.rows.push(row);
      else blocks.push({ kind: "metrics", rows: [row] });
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet || numbered) {
      flush();
      const kind = bullet ? "bullets" : "numbers";
      const item = inlineSpans((bullet ?? numbered)![1]);
      const last = blocks[blocks.length - 1];
      if (last && last.kind === kind) last.items.push(item);
      else blocks.push({ kind, items: [item] });
      continue;
    }
    const label = LABEL_LINE.exec(line.trim());
    if (label && paragraph.length === 0) {
      flush();
      blocks.push({ kind: "heading", spans: inlineSpans(label[1]) });
      continue;
    }
    if (line.trim() === "") flush();
    else paragraph.push(line.trim());
  }
  flush();
  return blocks;
}

// ── context changes between turns ───────────────────────────────────────────

/**
 * Indices of the user messages that START a context — the first one, and every
 * one whose context differs from the previous user message's. The drawer draws
 * an "Asked about …" divider there, so a conversation that moves from one
 * campaign (or platform) to another says so instead of silently mixing them.
 * The first gets one too: the header names the page open NOW, which for a
 * conversation reopened later is not what it was about.
 */
export function contextChangeIndices(messages: readonly { role: string; context: DescribableContext | null }[]): Set<number> {
  const out = new Set<number>();
  let previous: string | null = null;
  messages.forEach((m, i) => {
    if (m.role !== "user") return;
    const current = m.context ? describeContext(m.context) : "This business as a whole";
    if (current !== previous) out.add(i);
    previous = current;
  });
  return out;
}

// ── a proposal card's display state ─────────────────────────────────────────

export type ProposalTone = "pending" | "running" | "success" | "warning" | "danger" | "muted";

export interface ProposalView {
  tone: ProposalTone;
  /** A short status line. */
  label: string;
  /** Whether Confirm / Cancel are offered. */
  canDecide: boolean;
  /** "Expires in 9 min" while awaiting; null otherwise. */
  expiry: string | null;
}

const VIEWS: Record<Exclude<ProposalOutcome, "awaiting">, Omit<ProposalView, "expiry">> = {
  running: { tone: "running", label: "Sending to Meta…", canDecide: false },
  done: { tone: "success", label: "Done — confirmed by Meta", canDecide: false },
  done_unverified: { tone: "warning", label: "Done on Meta — AutoAds AI's record not updated yet", canDecide: false },
  not_done: { tone: "danger", label: "Not done", canDecide: false },
  interrupted: { tone: "warning", label: "Interrupted — result unknown", canDecide: false },
  outdated: { tone: "muted", label: "Out of date — nothing was sent", canDecide: false },
  expired: { tone: "muted", label: "Expired — nothing was sent", canDecide: false },
  cancelled: { tone: "muted", label: "Cancelled — nothing was sent", canDecide: false },
  replaced: { tone: "muted", label: "Replaced by a newer proposal", canDecide: false },
};

/**
 * The card's state at `nowMs`. The server's outcome decides everything except
 * one thing it cannot know between requests: an `awaiting` proposal whose
 * expiry has passed while the drawer sat open is shown as expired and cannot be
 * confirmed from here. (Confirming it would be refused server-side anyway; this
 * just stops offering a button whose only result is a refusal.)
 */
export function proposalView(p: { outcome: ProposalOutcome; expiresAt: string }, nowMs: number): ProposalView {
  if (p.outcome !== "awaiting") return { ...VIEWS[p.outcome], expiry: null };
  const left = new Date(p.expiresAt).getTime() - nowMs;
  if (!Number.isFinite(left) || left <= 0) return { ...VIEWS.expired, expiry: null };
  const minutes = Math.ceil(left / 60_000);
  return {
    tone: "pending",
    label: "Waiting for your confirmation",
    canDecide: true,
    expiry: minutes <= 1 ? "Expires in under a minute" : `Expires in ${minutes} min`,
  };
}

// ── suggestions ─────────────────────────────────────────────────────────────
//
// Derived from the RESOLVED context only — no extra read, no model call. A
// suggestion is a question the knowledge layer can actually answer for this
// context, or (on a Meta campaign) one of the four supported change requests.

export interface Suggestion {
  label: string;
  /** The text placed in the composer. */
  prompt: string;
  kind: "ask" | "action";
  /** `fill` puts the text in the box for the user to finish or review; `send` sends it. */
  mode: "fill" | "send";
}

const ask = (label: string, prompt = label): Suggestion => ({ label, prompt, kind: "ask", mode: "send" });

export function starterSuggestions(context: AssistantContext | null): Suggestion[] {
  // A campaign that already exists on the ad account: questions only. A change is
  // made with that campaign's own controls (behind their confirmation), so none is offered here.
  if (context?.external && context.campaign) {
    return [
      ask("How is it performing?", "How is this campaign performing?"),
      ask(context.platform === "meta" ? "Which ad sets spend most?" : "Which ad groups spend most?", context.platform === "meta" ? "Which ad sets spend the most?" : "Which ad groups spend the most?"),
      ask("What needs attention?", "What needs attention in this campaign?"),
      ask("Recommendations", "What do the recommendations for this campaign say?"),
    ];
  }
  if (context?.campaign && context.platform === "meta") {
    const out: Suggestion[] = [
      ask("How is it performing?", "How is this campaign performing?"),
      ask("Targeting & placements", "What does this campaign's ad set target?"),
      ask("Creative & review status", "Is this campaign's ad approved, and what does the creative say?"),
      ask("Recommendations", "What do the recommendations for this campaign say?"),
    ];
    // Changes act on whole campaigns only, so none is offered from an ad set or ad page.
    if (!context.adSet && !context.ad) {
      out.push(
        { label: "Pause campaign", prompt: "Pause this campaign", kind: "action", mode: "fill" },
        { label: "Resume campaign", prompt: "Resume this campaign", kind: "action", mode: "fill" },
        // The amount must be one the user types — the server refuses one they did not.
        { label: "Change daily budget", prompt: "Set the daily budget to ", kind: "action", mode: "fill" },
        { label: "Apply budget recommendation", prompt: "Apply the budget recommendation", kind: "action", mode: "fill" },
      );
    }
    return out;
  }
  if (context?.campaign) {
    return [
      ask("How is it performing?", "How is this campaign performing?"),
      ask("Top keywords", "Which keywords are spending the most in this campaign?"),
      ask("Ad copy & review", "Is this campaign's ad copy approved, and what are the headlines?"),
      ask("Recommendations", "What do the recommendations for this campaign say?"),
    ];
  }
  // The Settings / connections pages: questions about connecting and re-connecting accounts.
  if (context?.page?.kind === "settings" || context?.page?.kind === "connections") {
    return [
      ask("What is connected?", "What is connected to this business right now?"),
      ask("Use a different Google account", "How do I connect a different Google account to Google Ads?"),
      ask("Re-authenticate Google Ads", "How do I re-authenticate my Google Ads account?"),
      ask(
        "Add a second ad account",
        META_ADS_ENABLED ? "Can I connect more than one Google Ads or Meta account?" : "Can I connect more than one Google Ads account?",
      ),
    ];
  }
  return [
    ask("What needs attention?", "Which campaign needs my attention right now?"),
    ask("Business overview", "How is this business doing overall?"),
    ...(META_ADS_ENABLED ? [ask("Google vs Meta", "Compare my Google Ads and Meta campaigns.")] : []),
    ask("About my store", "What does AutoAds AI know about my store and products?"),
  ];
}

/**
 * Two or three follow-ups under the latest ANSWER. Nothing is offered after a
 * notice, a refusal or an action message, or while a proposal awaits a decision
 * — the next step there is the card, not another question. A suggestion equal
 * to something already asked in this conversation is not repeated.
 */
export function followUps(
  context: AssistantContext | null,
  messages: readonly { role: string; kind: string; content: string }[],
  hasPendingProposal: boolean,
  pool?: readonly Suggestion[] | null,
): Suggestion[] {
  const last = messages[messages.length - 1];
  if (hasPendingProposal || !last || last.role !== "assistant" || last.kind !== "text") return [];
  const asked = new Set(messages.filter((m) => m.role === "user").map((m) => m.content.trim().toLowerCase()));
  return (pool && pool.length > 0 ? [...pool] : starterSuggestions(context))
    .filter((s) => s.kind === "ask" && !asked.has(s.prompt.trim().toLowerCase()))
    .slice(0, 3);
}

// ── proposals in the transcript ─────────────────────────────────────────────

/**
 * The ONE proposal still awaiting a decision, if its expiry has not passed —
 * pinned above the composer so a pending decision cannot scroll away. The
 * server keeps at most one open proposal per conversation (a newer one
 * supersedes it), so the newest awaiting one is the only candidate.
 */
export function pinnedProposal<P extends { outcome: ProposalOutcome; expiresAt: string; messageId: string }>(
  proposals: Record<string, P>,
  messageOrder: readonly string[],
  nowMs: number,
): P | null {
  for (let i = messageOrder.length - 1; i >= 0; i -= 1) {
    const p = proposals[messageOrder[i]];
    if (p && proposalView(p, nowMs).canDecide) return p;
  }
  return null;
}

/** A proposal summary as the card shows it: the first sentence as the title, the rest as detail, the footer dropped. */
export function splitProposalSummary(content: string): { title: string; details: string[] } {
  const lines = content
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && l !== PROPOSAL_FOOTER);
  return { title: lines[0] ?? "", details: lines.slice(1) };
}

// ── streaming preview ──────────────────────────────────────────────────────

/**
 * The part of a streaming answer that is safe to lay out now. A table whose
 * separator row has not arrived yet — or a table row still being written — is
 * held back, so raw pipe characters never flash on screen before the table
 * renders as a table.
 */
export function stableStreamingText(text: string): string {
  const lines = text.split("\n");
  let end = lines.length;
  if (end > 0 && lines[end - 1].trimStart().startsWith("|")) end -= 1;
  let start = end;
  while (start > 0 && lines[start - 1].trimStart().startsWith("|")) start -= 1;
  if (start < end) {
    const block = lines.slice(start, end);
    if (block.length < 2 || !TABLE_SEPARATOR.test(block[1])) end = start;
  }
  return lines.slice(0, end).join("\n");
}
