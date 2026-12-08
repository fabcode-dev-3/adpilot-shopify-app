import type { CampaignObjective } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// WHICH OBJECTIVE TO SUGGEST, FROM WHAT THE CRAWL FOUND. **PURE.**
//
// ── THIS IS A HINT, AND §1 IS WHY THAT WORD MATTERS ──
//
// `Workspace.businessKind` "is a hint for onboarding copy and ad-copy
// vocabulary — it NEVER gates a feature", and "a `businessKind`-based branch in
// business logic is a bug". Preselecting a dropdown and printing the word
// "Recommended" beside one option is neither: every objective stays in the
// list, stays selectable, and stays launchable, and the merchant changes it
// with one click. What decides whether an objective can actually be USED is
// `lib/google-ads/objectives.ts` and the account's own conversion tracking —
// neither of which can see this field, asserted by their own tests.
//
// So the guarantee is structural rather than careful: this module returns a
// SUGGESTION and a SENTENCE. It has no access to availability, it is not
// consulted at launch, and nothing downstream reads it. If it returned nonsense
// the worst outcome is a dropdown that opens on the wrong row.
//
// ── ONLY `services` GETS A RECOMMENDATION, AND THAT IS DELIBERATE ──
//
// A services business is the case the neutral default is actually wrong for: a
// plumber or an agency is not trying to sell a basket, they are trying to be
// contacted, and Leads is the objective that says so.
//
// `ecommerce` deliberately gets NONE. Sales is the obvious parallel and it is
// the wrong suggestion to make blind: Sales bids for conversions, so it needs
// conversion tracking the account may not have — and a merchant who takes the
// suggestion on a freshly connected account gets a campaign optimising against
// nothing. Website traffic works on any account, which is why it is the
// standing default, and a shop that wants Sales chooses it knowing why.
//
// `unknown` gets none for the plainest reason of all: nothing was measured, so
// there is nothing to recommend from. A guess dressed as a recommendation is
// the "two voices" rule broken — ⓘ assumed presented in the ✨ derived voice.
// ─────────────────────────────────────────────────────────────────────────────

export interface ObjectiveHint {
  /** Which objective to open the form on. Never restricts the others. */
  objective: CampaignObjective;
  /**
   * Whether this is a RECOMMENDATION or merely the standing default.
   *
   * The UI shows the "Recommended" badge and the reason only when true, so a
   * neutral default never wears the derived voice.
   */
  recommended: boolean;
  /** Why, in one sentence. Null when nothing was derived. Rendered as-is. */
  reason: string | null;
}

/** What every workspace opens on when nothing is known. Works on any account. */
export const DEFAULT_OBJECTIVE: CampaignObjective = "website_traffic";

/**
 * `string`, not `BusinessKind`, and that is the same call `shouldReplaceBusinessKind`
 * made for the same reason: `InferSchemaType` widens an `enum` path to `string`,
 * so `string` is what a caller actually holds. Narrowing the parameter would
 * only move the cast to the call site, which is how an unvalidated value gets
 * asserted into a union — and an unrecognised one here must fall through to the
 * neutral default rather than throw.
 */
export function objectiveHint(businessKind: string | null | undefined): ObjectiveHint {
  if (businessKind === "services") {
    return {
      objective: "leads",
      recommended: true,
      reason:
        "Your website reads as service-based, so Leads is suggested — it bids for people " +
        "making an enquiry rather than for traffic. Change it if you would rather start " +
        "with clicks; every objective is available.",
    };
  }

  // ecommerce and unknown alike. See the header for why each gets no
  // recommendation rather than a different one.
  return { objective: DEFAULT_OBJECTIVE, recommended: false, reason: null };
}
