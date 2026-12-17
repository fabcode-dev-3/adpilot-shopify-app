// ─────────────────────────────────────────────────────────────────────────────
// CAMPAIGN NAMES AS THE ASSISTANT MAY REPEAT THEM. Pure.
//
// A campaign's stored name can carry AutoAds AI's own reconcile marker —
// `[pipeline <id>]` on Google, `[meta <id>]` on Meta campaigns created before
// the Meta name change. Put into the fact sheet verbatim, the model repeats it
// ("Testing-SAAS [pipeline c0faf539-…]"), and the reply checker then — rightly
// — refuses the whole answer for exposing an internal id. Reproduced on
// "which campaign is live right now?", 2026-09-25.
//
// Stripped HERE, where names enter the Assistant's knowledge, so the model is
// never shown the id at all. The stored name, the account and every other
// screen are untouched; the checker's id guard stays as the backstop.
// ─────────────────────────────────────────────────────────────────────────────

const MARKER = /\s*\[(?:pipeline|meta)\s+[^\]]*\]\s*/gi;

export function assistantCampaignName(stored: string | null | undefined, fallback?: string | null): string {
  const clean = (value: string | null | undefined) => (value ?? "").replace(MARKER, " ").replace(/\s+/g, " ").trim();
  return clean(stored) || clean(fallback) || "Unnamed campaign";
}
