// ─────────────────────────────────────────────────────────────────────────────
// ASSISTANT RETENTION FOR LIVE PLATFORM FIGURES — pure, client-safe.
//
// THE TRACE. A live Google read made for a question (`intel/sources.ts`) is
// never stored: its rows are rendered into the facts, sent to the model, and
// dropped. The only place such a figure could persist is the ANSWER TEXT,
// which is saved as an assistant message (13 months, `lib/queue/retention.ts`).
//
// THE POLICY (spec §3.5, normative):
//   · Class key: "TRANSIENT = read per request, NEVER STORED".
//   · Row 24: "Per-ad metrics, `ad_strength`" → TRANSIENT.
//   · Per-ad-group metrics are NOT LISTED, and "a field that is not listed is
//     not permitted" to carry Google data into MongoDB.
//   · Row 23: per-keyword metrics, spend-ranked and capped at 50 → PERSIST,
//     bounded. An answer shows at most 25 keyword rows.
//
// THE DECISION — and a correction of Phase C, which kept the text for 24 hours.
// A 24-hour window is still storage, and "never stored" permits none. So:
//   · An ANSWERED turn built from a live per-ad or per-ad-group read is SAVED
//     as `WITHHELD_LIVE_FIGURES_TEXT` — the figures never reach the database.
//     The real answer is returned in THIS response only (JSON or the stream's
//     `done`) and shown in the open drawer; a reload shows the placeholder.
//   · The question, the message row, its `seq` and context are kept, and prompt
//     history reads the placeholder — so no later turn carries those figures.
//   · Live KEYWORD answers and every saved-data answer keep 13 months, unchanged.
//
// `redactExpired` / `TRANSIENT_REDACTED_TEXT` remain ONLY to clean rows written
// under the superseded 24-hour rule (Phase C); nothing new is written that way.
// ─────────────────────────────────────────────────────────────────────────────

/** @deprecated The superseded Phase C window. Kept so rows written under it are still cleaned. */
export const ASSISTANT_TRANSIENT_ANSWER_HOURS = 24;

export const TRANSIENT_REDACTED_TEXT =
  "This answer quoted live Google Ads figures for individual ads or ad groups. AutoAds AI does not keep those figures, " +
  "so the answer is no longer shown. Ask again to see the current numbers.";

/** What is SAVED in place of an answer that quoted TRANSIENT live figures. */
export const WITHHELD_LIVE_FIGURES_TEXT =
  "This answer quoted live Google Ads figures for individual ads or ad groups. AutoAds AI shows those figures only " +
  "while you are looking at them and does not store them, so the answer itself was not saved. Ask again to see the current numbers.";

/** Live reads whose figures may never be stored (§3.5.2 row 24, and unlisted ad-group metrics). Keyword reads may. */
export const NON_PERSISTABLE_LIVE_READS: Readonly<Record<string, string>> = {
  google_ad_metrics: "Quoted live Google Ads per-ad figures (TRANSIENT, spec §3.5.2 row 24)",
  google_ad_group_metrics: "Quoted live Google Ads per-ad-group figures (not listed in spec §3.5.2 — not permitted to persist)",
};

/**
 * Whether an answered turn's text must be WITHHELD from storage, and why.
 * Null → store the answer as usual.
 */
export function withheldReasonFor(liveRead: string | null, readOk: boolean): string | null {
  if (!liveRead || !readOk) return null;
  return NON_PERSISTABLE_LIVE_READS[liveRead] ?? null;
}

/** A message as it may be SHOWN or reused at `now`: transient text past its expiry is replaced. */
export function redactExpired<M extends { content: string; transientUntil?: Date | string | null }>(message: M, now: Date): M {
  if (!message.transientUntil) return message;
  return new Date(message.transientUntil).getTime() <= now.getTime() ? { ...message, content: TRANSIENT_REDACTED_TEXT } : message;
}

// ── existing campaigns (not created in AutoAds AI) ─────────────────────────────
//
// Every figure about a campaign AutoAds AI did not launch is read live and is NOT in
// the §3.5.2 table at all (it lists what we PERSIST for campaigns the workspace
// launched). "A field that is not listed is not permitted", so an ANSWER quoting
// such figures is never saved: the placeholder is stored, the real answer is
// returned in the response only. The question, the row and its context are kept.

export const WITHHELD_EXTERNAL_TEXT =
  "This answer quoted live figures for a campaign that already exists on your ad account. AutoAds AI shows those figures " +
  "only while you are looking at them and does not store them, so the answer itself was not saved. Ask again to see the current numbers.";

export const EXTERNAL_WITHHELD_REASON =
  "Quoted live figures for a campaign not created in AutoAds AI (not listed in spec §3.5.2 — not permitted to persist)";
