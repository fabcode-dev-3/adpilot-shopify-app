// Ported UNCHANGED from ../adpilot-saas/components/campaigns/adcopy/messages.ts (Phase 7).
// ─────────────────────────────────────────────────────────────────────────────
// SENTENCES THE AD COPY SCREEN BUILDS. **PURE, and in a `.ts` on purpose.**
//
// Two reasons this is not inline JSX:
//
//   1. A sentence assembled from prose interleaved with `{expressions}` has
//      spacing that depends on where the lines happen to wrap. This one
//      rendered "still haveno ad copy" in the browser, and would have broken
//      again the next time somebody reformatted the file.
//   2. The test runner cannot parse `.tsx`, which is why every pure helper in
//      this codebase lives beside its component as a `.ts` — see
//      `campaigns/launched-rows.ts` and `campaigns/keywords/helpers.ts`. A
//      string nobody can test is a string that stays wrong.
// ─────────────────────────────────────────────────────────────────────────────

/** "N ad groups still have no ad copy…", as one string. */
export function missingCopyMessage(missing: number): string {
  const subject = missing === 1 ? "1 ad group still has" : `${missing} ad groups still have`;
  return (
    `${subject} no ad copy. Every ad group needs its own before this campaign can launch — ` +
    "an ad group with no ad cannot serve, and AutoAds AI will not send another group's copy in " +
    "its place."
  );
}
