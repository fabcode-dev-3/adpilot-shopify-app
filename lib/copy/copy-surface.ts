// ─────────────────────────────────────────────────────────────────────────────
// WHICH AD COPY SCREEN A CAMPAIGN GETS. **PURE.**
//
// The backend decides its copy MODEL from one fact — does this campaign have
// per-ad-group copy rows (`assembleLaunchPlan`, the readiness screen and the
// policy review all derive it the same way). The UI cannot use that fact alone,
// because of the obvious bootstrap: a campaign with no group copy yet would be
// shown the campaign-level editor, and the merchant would have no way to create
// the first group's copy.
//
// So the screen needs one more question — "is there anything to migrate?" — and
// the answer is deliberately conservative:
//
//   · ANY per-group copy exists            → the group screen. The backend
//     already treats this campaign as group-based, so showing anything else
//     would edit text the launch does not send.
//   · CAMPAIGN-LEVEL COPY exists           → the legacy screen, untouched. A
//     build made before per-group copy existed keeps the editor it was written
//     in; nothing is migrated behind the merchant's back and nothing they
//     already approved changes shape.
//   · NEITHER, and the plan has ad groups  → the group screen. A fresh build
//     starts in the new model, which is how any campaign ever becomes
//     group-based.
//   · NEITHER, and no ad groups planned    → the legacy screen. There is no
//     group to write copy for, and the campaign-level editor is the only thing
//     that can produce anything at all.
//
// ── THE TRANSITIONAL CASE, STATED RATHER THAN HIDDEN ──
//
// In the third case the screen is group-based while the BACKEND still reports
// legacy (no rows yet). The two do not contradict each other — both say "this
// campaign has no ad copy" — and the first generation flips the backend over.
// It is called out here because it is the one state where the two rules give
// different answers, and a future reader deserves to know it is intentional.
// ─────────────────────────────────────────────────────────────────────────────

export type CopySurface = "group" | "campaign";

export interface CopySurfaceInput {
  /** How many ad groups already have their own copy row. */
  groupCopyCount: number;
  /** Whether the campaign-level `AdCopy` holds any headlines. */
  campaignHasCopy: boolean;
  /** How many ad groups the plan holds. */
  adGroupCount: number;
  /** Shopping and Performance Max carry no RSA and never get the group screen. */
  campaignType: string;
}

export function resolveCopySurface(input: CopySurfaceInput): CopySurface {
  // Only a Search campaign has a Responsive Search Ad per ad group. Shopping
  // has no ad text at all and Performance Max uses asset groups, which this
  // screen does not model — both keep the campaign-level editor.
  if (input.campaignType !== "rsa") return "campaign";
  if (input.groupCopyCount > 0) return "group";
  if (input.campaignHasCopy) return "campaign";
  return input.adGroupCount > 0 ? "group" : "campaign";
}
