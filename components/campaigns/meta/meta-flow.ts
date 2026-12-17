// Ported from the SaaS `components/campaigns/meta/meta-flow.ts` (Phase 8). Changed only by
// S3: `metaFlowSteps` no longer takes a `workspaceId` (it existed only to build URLs) and the
// hrefs are `/app/meta-pipelines/{id}/...`. Steps, order, labels, hints and "done" rules are
// unchanged.
//
// ─────────────────────────────────────────────────────────────────────────────
// THE META FLOW, NAMED ONCE. **PURE — no JSX, no React.**
//
// ── WHY THIS EXISTS ──
//
// The three levels Meta actually creates — campaign, ad set, ad — each got their
// own screen in Steps 6e–6g, and the campaign page ALSO carried a full creative
// editor and a "Creative Studio" panel from Step 6d. So the same four fields
// were editable in two places, the image lived on a third, and nothing on screen
// said which order any of it went in. A merchant could not tell what they had
// finished.
//
// One list, one order, one source of truth for the labels and the links:
//
//     Campaign → Ad Set → Ad + Creative → Review → Preview → Launch
//
// ── DONE MEANS DONE, NOT VISITED ──
//
// Each step's `done` is computed by the PAGE from stored state — an ad set row
// exists, the ad has copy, a review is current — never from whether somebody has
// opened the screen. A tick for a step nobody completed is worse than no tick at
// all, because it is the one signal a merchant trusts.
//
// ── PREVIEW AND LAUNCH ARE LISTED AND NOT LINKED ──
//
// They are named so the flow is complete and a merchant can see what is coming,
// and they carry no href because neither is built. A step that looks clickable
// and does nothing teaches people to stop trusting the rail.
//
// ── WHY THIS IS A `.ts` BESIDE THE COMPONENT ──
//
// The test runner (jiti) cannot parse `.tsx`, so a rule exported from one is a
// rule no test can load — and this file IS the rule. The project already settles
// this the same way in `launched-rows.ts` and `keywords/helpers.ts`.
// ─────────────────────────────────────────────────────────────────────────────

export type MetaFlowStepId =
  | "campaign"
  | "ad_set"
  | "ad"
  | "ad_images"
  | "review"
  | "preview";

export interface MetaFlowStep {
  id: MetaFlowStepId;
  label: string;
  /** Absent for a step with no screen yet. Rendered as plain text. */
  href?: string;
  /** Completed, from STORED state. Never "has been opened". */
  done: boolean;
  /** One short sentence: what this step is for, or what it is waiting on. */
  hint: string;
}

export function metaFlowSteps(input: {
  metaPipelineId: string;
  /** The ad set has been saved at least once. */
  adSetSaved: boolean;
  /** The ad set is sendable — no blocking problem. */
  adSetReady: boolean;
  /** All three creative fields carry text. */
  adWritten: boolean;
  /** Every product the ad advertises has a picture. */
  adImagesReady: boolean;
  /** How many scopes have one, for the step's own hint. */
  adImagesCount: { ready: number; total: number };
  /** A review exists AND still describes the current text. */
  reviewCurrent: boolean;
  /** The review found nothing blocking. */
  reviewClean: boolean;
  launched: boolean;
}): MetaFlowStep[] {
  const base = `/app/meta-pipelines/${input.metaPipelineId}`;

  return [
    {
      id: "campaign",
      label: "Campaign",
      href: base,
      // The campaign exists, or there would be no flow to render.
      done: true,
      hint: "Objective, budget and the page the ad sends people to.",
    },
    {
      id: "ad_set",
      label: "Ad set",
      href: `${base}/ad-set`,
      done: input.adSetSaved && input.adSetReady,
      hint: input.adSetSaved
        ? "Who sees the ad, where it can appear, and when it runs."
        : "Not set up yet — AutoAds AI would use its defaults.",
    },
    {
      id: "ad",
      label: "Ad + creative",
      href: `${base}/ad`,
      done: input.adWritten,
      hint: input.adWritten
        ? "The words and the image a person actually sees."
        : "Nothing written yet.",
    },
    {
      id: "ad_images",
      label: "Ad images",
      href: `${base}/ad-images`,
      // DONE MEANS EVERY CARD HAS A PICTURE, never "the screen was opened". A
      // carousel with nine of ten is not nine-tenths done — the tenth card runs
      // blank — so this is the same all-or-nothing the readiness gate applies.
      done: input.adImagesReady,
      hint: input.adImagesReady
        ? "Every product in this ad has a picture."
        : input.adImagesCount.total > 0
          ? `${input.adImagesCount.ready} of ${input.adImagesCount.total} products have an image.`
          : "The picture each product shows.",
    },
    {
      id: "review",
      label: "Review",
      href: `${base}/review`,
      done: input.reviewCurrent && input.reviewClean,
      hint: input.reviewCurrent
        ? "AutoAds AI has checked this wording."
        : "AutoAds AI checks the wording before you submit it.",
    },
    {
      id: "preview",
      // ── ONE FINAL STEP, NOT TWO ────────────────────────────────────────
      //
      // Launch was its own step in the rail and was never a screen: the button
      // has always lived under the preview. A rail entry that is not somewhere
      // a merchant can go is a step they keep waiting to reach, and it made the
      // flow read as seven when it is six.
      label: "Preview & launch",
      href: `${base}/preview`,
      // DONE MEANS LAUNCHED. Looking at a preview finishes nothing — this step
      // is finished when the campaign exists on Meta.
      done: input.launched,
      hint: input.launched
        ? "Created on Meta — paused until you resume it."
        : "See the ad as it will appear, check it, then launch it — paused.",
    },
  ];
}

/**
 * What the merchant should do next, and where.
 *
 * Returns the FIRST unfinished step that has a screen — so a Save can hand off
 * to something real rather than saying "you're done" beside an ad set nobody
 * filled in. `null` means every buildable step is finished and what remains is
 * Preview and Launch, neither of which exists yet.
 */
export function nextMetaStep(steps: MetaFlowStep[]): MetaFlowStep | null {
  return steps.find((step) => !step.done && step.href) ?? null;
}
