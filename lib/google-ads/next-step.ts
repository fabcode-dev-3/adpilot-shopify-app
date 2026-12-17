// ─────────────────────────────────────────────────────────────────────────────
// "WHAT DO I DO NEXT?" FOR A GOOGLE CAMPAIGN THAT HAS NOT LAUNCHED.
//
// A person who has never run an ad should never have to work out which step is
// unfinished. This reads the counts the campaign page already has and returns the ONE
// thing to do now, in plain words, with the place to do it. It decides nothing about
// whether a launch is allowed: the pre-launch review and the launch itself still gate
// that. It only orders the work. Pure: no I/O, no clock.
// ─────────────────────────────────────────────────────────────────────────────

export interface NextStepInput {
  workspaceId: string;
  pipelineId: string;
  campaignType: string;
  /** Shopping only: the Merchant Center feed label, when one is saved. */
  feedLabel: string | null;
  keywordsAdded: number;
  keywordsSelected: number;
  /** True when the copy is written per ad group. */
  groupBased: boolean;
  /** Per-ad-group copy: how many planned groups, and how many already have enough copy. */
  groupsTotal: number;
  groupsWithCopy: number;
  /** Campaign-level copy, for a campaign that is not group-based. */
  campaignCopySendable: boolean;
  stage: string;
  launched: boolean;
  /** Local store visits only: every required image role has at least one image. */
  imagesComplete?: boolean;
}

export type NextStepId =
  | "feed_label"
  | "add_keywords"
  | "select_keywords"
  | "write_copy"
  | "add_images"
  | "fix_launch"
  | "launch";

export interface NextStep {
  id: NextStepId;
  /** 1-based position among the three the merchant sees, and how many there are. */
  position: number;
  total: 3;
  title: string;
  detail: string;
  cta: string;
  href: string;
}

export function nextStepFor(input: NextStepInput): NextStep | null {
  if (input.launched) return null;
  const base = `/app`;
  const build = `${base}/pipelines/${input.pipelineId}`;

  // Shopping cannot be sent to Google without a feed label.
  if (input.campaignType === "shopping" && !input.feedLabel?.trim()) {
    return {
      id: "feed_label",
      position: 1,
      total: 3,
      title: "Add your product feed label",
      detail:
        "Google needs to know which products to show. Type it below and press Save. It is usually your country code, like IN, or the label set on your feed in Merchant Center.",
      cta: "Open Edit settings",
      href: `${base}/campaigns`,
    };
  }

  // App and Local store visits (Performance Max) campaigns have no keywords;
  // their first step is the ad text.
  const usesKeywords =
    input.campaignType !== "app" && input.campaignType !== "local" && input.campaignType !== "youtube";
  if (usesKeywords && input.keywordsAdded === 0) {
    return {
      id: "add_keywords",
      position: 1,
      total: 3,
      title: "Add your keywords",
      detail: "Keywords are the searches that should show your ad. Type a few, or upload a Keyword Planner file, and AutoAds AI will check them for you.",
      cta: "Add keywords",
      href: `${build}/keywords`,
    };
  }

  if (usesKeywords && input.keywordsSelected === 0) {
    return {
      id: "select_keywords",
      position: 1,
      total: 3,
      title: "Choose which keywords to launch",
      detail: "Tick the keywords you want the campaign to use, then continue. You can untick any later.",
      cta: "Choose keywords",
      href: `${build}/keywords`,
    };
  }

  const copyDone = input.groupBased
    ? input.groupsTotal > 0 && input.groupsWithCopy >= input.groupsTotal
    : input.campaignCopySendable;
  if (!copyDone) {
    const missing = input.groupBased ? input.groupsTotal - input.groupsWithCopy : 0;
    return {
      id: "write_copy",
      position: 2,
      total: 3,
      title: missing > 0 ? `Write the ad copy (${missing} ad group${missing === 1 ? "" : "s"} left)` : "Write your ad copy",
      detail: "The headlines and descriptions people will read. AutoAds AI can write them for you to review, and you can edit anything.",
      cta: "Write ad copy",
      href: `${build}/ad-copy`,
    };
  }

  // Local store visits (Performance Max) needs its images before it can launch.
  if ((input.campaignType === "local" || input.campaignType === "youtube") && input.imagesComplete !== true) {
    return {
      id: "add_images",
      position: 2,
      total: 3,
      title: input.campaignType === "youtube" ? "Add your logo" : "Add your images",
      detail:
        input.campaignType === "youtube"
          ? "Google shows your logo beside your video on YouTube. Upload it and crop it to a square."
          : "Google needs a landscape image, a square image and your logo, each in its exact shape. Upload them, generate them with AI or use a Shopify photo — you crop each one yourself.",
      cta: "Add images",
      href: `${build}/images`,
    };
  }

  if (input.stage === "launch_failed") {
    return {
      id: "fix_launch",
      position: 3,
      total: 3,
      title: "Fix what stopped the last launch",
      detail: "The last launch did not go through and nothing was created. Check the message below, fix it, and launch again.",
      cta: "See what went wrong",
      href: `${build}#launch`,
    };
  }

  return {
    id: "launch",
    position: 3,
    total: 3,
    title: "Review and launch",
    detail: "Everything is filled in. Check it with Google, then launch. The campaign is created paused, so nothing is charged until you turn it on.",
    cta: "Review and launch",
    href: `${build}#launch`,
  };
}
