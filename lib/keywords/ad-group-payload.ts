// ─────────────────────────────────────────────────────────────────────────────
// THE ANALYSIS'S GROUPING, AS THE `PUT /ad-groups` BODY. **PURE.**
//
// ── WHY THIS IS A TRANSFORM AND NOT A GROUPING ──
//
// It does not decide which keyword belongs where — `planAdGroups` already did
// that on the server, through the same `groupKeywordsForLaunch` the launch
// itself calls. This only reshapes that answer into the route's body. A client
// that re-derived the grouping would be the second implementation this project
// has twice recorded regretting: the reference had two copies of the rule and
// its review screen promised a structure the launch did not build.
//
// So the flow is GET the proposal, POST it back. The round trip is deliberate:
// the plan that gets saved is provably the plan the server computed.
//
// ── ORDER IS CARRIED, NOT RECOMPUTED ──
//
// The route assigns `position` from the array index, so the proposal's own
// order — `planAdGroups`'s order, which is `groupKeywordsForLaunch`'s
// first-seen order — is what gets stored. Sorting here would quietly renumber
// a merchant's ad groups on every re-analysis.
// ─────────────────────────────────────────────────────────────────────────────

export interface ProposedGroup {
  name: string;
  /** The landing page the planner resolved for this group, when it found one. */
  finalUrl?: string | null;
  keywords: readonly { _id: string }[];
}

export interface AdGroupPlanPayload {
  groups: { name: string; finalUrl: string | null }[];
  assignments: { keywordId: string; groupName: string }[];
}

/**
 * Reshape the server's proposal into the save body.
 *
 * Groups with no keywords are DROPPED. `planAdGroups` does not produce them,
 * but the route would happily store one and the readiness screen would then
 * report a blocker ("the ad group has no keywords") for a group nothing asked
 * for. Saving something that is immediately a blocker is worse than not saving
 * it.
 *
 * Assignments are sent EXPLICITLY rather than left for the route to re-derive,
 * because `setKeywordAdGroups` is what keeps `Keyword.adGroupId` pointing at
 * the row the plan just created — and the route only re-points keywords when
 * the body carries them.
 */
export function adGroupPlanPayload(groups: readonly ProposedGroup[]): AdGroupPlanPayload {
  const usable = groups.filter((group) => group.name.trim() && group.keywords.length > 0);

  return {
    groups: usable.map((group) => ({
      name: group.name.trim(),
      finalUrl: group.finalUrl ?? null,
    })),
    assignments: usable.flatMap((group) =>
      group.keywords.map((keyword) => ({
        keywordId: keyword._id,
        groupName: group.name.trim(),
      })),
    ),
  };
}
