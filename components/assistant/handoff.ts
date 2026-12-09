import type { PageSnapshot } from "../../lib/assistant/page/snapshot";

// ─────────────────────────────────────────────────────────────────────────────
// THE HAND-OFF FROM A PAGE TO THE ASSISTANT PAGE (NEW in Phase 9; no SaaS original).
//
// The SaaS assistant was a drawer over the page, so it read the page directly at the
// moment a question was sent. Here the assistant is its own Polaris page, `/app/assistant`
// (user decision 2026-12-04: no custom drawer), and a page cannot read another page's DOM.
// So the page the merchant is on captures the snapshot WHEN THEY PRESS "Ask the
// assistant", and hands it over in this tab's sessionStorage:
//   · `from` — the path (+ the app's own query) they were on, so the assistant resolves
//     the same context the drawer would have (`contextHintFromLocation`). It is a HINT:
//     the server still resolves every id through workspace-scoped reads;
//   · `question` — the question to send first (e.g. "explain this message…"), optional;
//   · `page` — the snapshot, optional. The assistant page sends it only while the
//     merchant leaves "use the page I came from" on, exactly like the drawer's toggle.
//
// One slot, taken ONCE (read + removed), and ignored after MAX_AGE_MS, so a reload or a
// later visit never re-sends an old question or an old page. Nothing here leaves the
// browser until the merchant's question is sent; the server scrubs the snapshot again.
// ─────────────────────────────────────────────────────────────────────────────

const KEY = "adpilot:assistant-handoff";
export const HANDOFF_MAX_AGE_MS = 10 * 60_000;

export interface AssistantHandoff {
  from: string;
  question?: string;
  page?: PageSnapshot | null;
  at: number;
}

/** Shopify's own launch parameters are not part of "where the merchant was". */
const SHOPIFY_PARAMS = new Set([
  "id_token",
  "hmac",
  "host",
  "shop",
  "embedded",
  "locale",
  "session",
  "timestamp",
  "protocol",
  "shopify-reload",
]);

/** The app path the merchant is on, without Shopify's launch parameters. */
export function currentAppLocation(loc: Pick<Location, "pathname" | "search"> = window.location): string {
  const params = new URLSearchParams(loc.search);
  for (const key of Array.from(params.keys())) if (SHOPIFY_PARAMS.has(key)) params.delete(key);
  const qs = params.toString();
  return qs ? `${loc.pathname}?${qs}` : loc.pathname;
}

/** Only a path inside this app is accepted as `from`. */
export function safeFrom(from: string | null | undefined): string | null {
  if (!from) return null;
  return /^\/app(?:[/?]|$)/.test(from) && !from.startsWith("//") ? from : null;
}

/** The assistant page's URL for a hand-off from `from`. */
export function assistantHref(from: string): string {
  const safe = safeFrom(from);
  return safe ? `/app/assistant?from=${encodeURIComponent(safe)}` : "/app/assistant";
}

export function saveHandoff(handoff: Omit<AssistantHandoff, "at">, now: number = Date.now()): void {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify({ ...handoff, at: now }));
  } catch {
    /* storage unavailable: the assistant opens without the page or the question */
  }
}

/** Read the hand-off ONCE: it is removed as it is read, and ignored when stale. */
export function takeHandoff(now: number = Date.now()): AssistantHandoff | null {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    window.sessionStorage.removeItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AssistantHandoff>;
    if (typeof parsed.at !== "number" || now - parsed.at > HANDOFF_MAX_AGE_MS || now < parsed.at) return null;
    const from = safeFrom(parsed.from);
    if (!from) return null;
    return {
      from,
      at: parsed.at,
      ...(typeof parsed.question === "string" && parsed.question.trim() ? { question: parsed.question } : {}),
      ...(parsed.page ? { page: parsed.page } : {}),
    };
  } catch {
    return null;
  }
}
