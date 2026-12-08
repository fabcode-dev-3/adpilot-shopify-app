// PURE: which connections need the merchant's attention right now, and what to say.
//
// Built only from the state machines' own verdicts (`needsReconnect`,
// `needsAttention` and their headline/detail sentences), so this banner can never
// disagree with the Settings cards it points at. An ABSENT connection is not a
// problem — both platforms are optional — and a connection that is merely
// "temporarily unreadable" is reported as attention, not as dead.

export interface ConnectionProblem {
  platform: "google" | "meta";
  label: string;
  /** The state machine's own headline, e.g. "Reconnect needed". */
  headline: string;
  detail: string;
  /** Re-authorizing is the fix (true) or something else is wrong (false). */
  reconnect: boolean;
  href: string;
}

interface ViewLike {
  headline: string;
  detail: string;
  needsReconnect: boolean;
  needsAttention: boolean;
}

export function connectionProblems(
  workspaceId: string,
  views: { google: ViewLike; meta: ViewLike },
): ConnectionProblem[] {
  const out: ConnectionProblem[] = [];
  const base = `/app/settings`;
  const add = (platform: "google" | "meta", label: string, view: ViewLike, anchor: string) => {
    if (!view.needsReconnect && !view.needsAttention) return;
    out.push({
      platform,
      label,
      headline: view.headline,
      detail: view.detail,
      reconnect: view.needsReconnect,
      href: `${base}#${anchor}`,
    });
  };
  add("google", "Google Ads", views.google, "google-ads");
  add("meta", "Meta Ads", views.meta, "meta-ads");
  return out;
}
