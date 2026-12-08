// Ported unchanged from ../adpilot-saas/components/campaigns/negatives-collapse.ts (Phase 7).
// ─────────────────────────────────────────────────────────────────────────────
// WHEN THE NEGATIVE LIST STARTS COLLAPSED, AND WHAT IT SAYS WHILE IT IS. **PURE.**
//
// A `.ts` beside the panel rather than inside it, for the reason this project
// has recorded twice: the test runner cannot parse `.tsx`, so a rule written in
// the component is a rule no test can reach — which is how "still haveno ad
// copy" shipped.
//
// ── COLLAPSED IS A STARTING POSITION, NEVER A STATE THE PANEL RE-IMPOSES ──
//
// The threshold decides the INITIAL state only. Re-deriving it as the list
// changes would collapse the list under a merchant who just added a sixth
// keyword and is looking at it — the panel would be undoing their own action.
// So this answers "how should it open", and the merchant's click owns it after
// that.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Above this many, the list opens collapsed.
 *
 * Five fits on screen beside everything else on the ad copy step; the flat list
 * this replaces ran to the length of however many negatives a generation
 * produced, which is what made the page scroll-heavy.
 */
export const NEGATIVES_COLLAPSE_THRESHOLD = 5;

/** Whether the stored list should open collapsed at this size. */
export function negativesStartCollapsed(count: number): boolean {
  return count > NEGATIVES_COLLAPSE_THRESHOLD;
}

/**
 * What the collapsed list says about itself.
 *
 * It reports the SPLIT, not just a total, because "whole campaign" and "one ad
 * group only" are different Google criteria and the difference is the thing a
 * merchant is deciding about. A bare count would hide exactly the fact that
 * makes the list worth opening — and the two headings it names are the same
 * two the expanded list uses, so nothing is renamed on the way down.
 */
export function collapsedNegativesSummary(
  campaignCount: number,
  adGroupCount: number,
): string {
  const total = campaignCount + adGroupCount;
  const noun = total === 1 ? "negative keyword" : "negative keywords";

  if (total === 0) return "No negative keywords yet.";
  if (adGroupCount === 0) return `${total} ${noun}, all on the whole campaign.`;
  if (campaignCount === 0) return `${total} ${noun}, all on one ad group only.`;
  return `${total} ${noun} — ${campaignCount} on the whole campaign, ${adGroupCount} on one ad group only.`;
}
