// PURE: the quick-jump list and how it is searched. Names and links only — nothing
// from an ad platform, nothing credential-like. The page-level destinations are
// derived from the workspace id; campaign entries come from the workspace's own
// database rows.

export interface JumpItem {
  id: string;
  label: string;
  /** A short second line: what kind of thing this is. */
  hint: string;
  href: string;
  /** Used to group results. */
  group: "Pages" | "Campaigns";
}

export function pageItems(): JumpItem[] {
  const base = "/app";
  const page = (slug: string, label: string, hint: string, path: string): JumpItem => ({
    id: `page:${slug}`,
    label,
    hint,
    href: `${base}${path}`,
    group: "Pages",
  });
  return [
    page("dashboard", "Dashboard", "Overview of this business", ""),
    page("campaigns", "Campaigns", "In progress, launched and on your ad accounts", "/campaigns"),
    page("new", "Create a campaign", "Start a new Google or Meta campaign", "/campaigns/new"),
    page("optimization", "Optimization", "Recommendations", "/recommendations"),
    page("reports", "Reports", "Daily figures", "/reports"),
    page("start", "Getting started", "Setup checklist", "/setup"),
    page("settings", "Settings", "Connections and business details", "/settings"),
    page("google", "Google Ads connection", "Connect, re-authenticate or change account", "/settings#google-ads"),
    page("meta", "Meta Ads connection", "Connect or change ad account, Page and Pixel", "/settings#meta-ads"),
  ];
}

// `businessItems` (switch to another business) is not ported: one installation is one
// store, and there is no workspace switching (Rule 2).

const norm = (text: string): string => text.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").trim();

/**
 * Ranks items against a query. Every word of the query must appear (so "meta
 * conn" finds "Meta Ads connection"); a label that STARTS with the query ranks
 * above one that merely contains it, and a label match above a hint-only match.
 * An empty query returns the items in their given order. At most `limit` results.
 */
export function searchJump(items: readonly JumpItem[], query: string, limit = 8): JumpItem[] {
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return items.slice(0, limit);

  const scored: { item: JumpItem; score: number; index: number }[] = [];
  items.forEach((item, index) => {
    const label = norm(item.label);
    const hint = norm(item.hint);
    const haystack = `${label} ${hint}`;
    if (!words.every((word) => haystack.includes(word))) return;
    let score = 0;
    if (label.startsWith(words.join(" "))) score += 100;
    else if (label.includes(words.join(" "))) score += 60;
    for (const word of words) {
      if (label.includes(word)) score += 10;
      else score += 2;
    }
    scored.push({ item, score, index });
  });

  return scored
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map((entry) => entry.item);
}

/** Moves a highlighted row up or down, wrapping at both ends. */
export function moveHighlight(current: number, count: number, direction: 1 | -1): number {
  if (count <= 0) return 0;
  return (current + direction + count) % count;
}
