import type { CampaignObjective } from "../domain/vocabulary";
import type { MetaGraphObjective } from "../domain/vocabulary";
import type { Availability } from "../workspace/connection-state";

// ─────────────────────────────────────────────────────────────────────────────
// THIS PROJECT'S OBJECTIVE → META'S OBJECTIVE, AND THE GATE IN FRONT OF IT.
//
// The Meta half of `lib/google-ads/objectives.ts`. The shared vocabulary
// (`sales` | `leads` | `website_traffic`) is ONE list used by both platforms;
// each translates it at its own transport boundary — the same discipline as
// keyword match types and Google's bidding strategies.
//
//   website_traffic → OUTCOME_TRAFFIC   + LINK_CLICKS
//   leads           → OUTCOME_LEADS     + LEAD_GENERATION
//   sales           → OUTCOME_SALES     + OFFSITE_CONVERSIONS
//
// ── THE GATE, AND WHY IT IS NOT A COPY OF THE GOOGLE ONE ──
//
// Google's gate asks the ACCOUNT a question: does it have a biddable
// conversion action, and has it recorded one recently? A failed read there is
// never a finding, so `unknown` refuses without concluding anything.
//
// **Meta's gate is about OUR OWN missing infrastructure, not the merchant's
// account**, and that difference is the whole reason this file exists rather
// than reusing `objectiveAvailability`:
//
//   · `OUTCOME_SALES` optimises on `OFFSITE_CONVERSIONS`, which requires a
//     `promoted_object` naming a **Pixel** and a conversion event. This project
//     has no pixel model, no pixel picker and no pixel field on
//     `MetaAdsConnection` — so there is nothing valid to send. The reference
//     project sends `env.pixelId` from a single-tenant environment variable,
//     which is precisely the shape this project exists to remove.
//   · `OUTCOME_LEADS` optimises on `LEAD_GENERATION`, which requires an instant
//     form on the Page. This project has no lead-form model either.
//
// So both were refused with a reason that says **it is our limitation**, not the
// merchant's. SINCE 2026-09-25 a Pixel can be selected per workspace
// (`act_<id>/adspixels`), and Sales launches once one is — see
// `metaObjectiveAvailability`. Leads is still refused for the reason above. Claiming "your account cannot do this" would be a finding we have
// not earned — the same rule as "a failed read is never a finding", applied to
// our own gaps instead of a provider's silence.
//
// The alternative — sending `OUTCOME_SALES` with no `promoted_object` — is
// worse than refusing: Meta accepts the campaign and the ad set then fails, or
// optimises against nothing while spending a real budget.
//
// `website_traffic` needs neither, so it is always available. It is the
// objective this step can honestly deliver, and the fallback the refusals name.
//
// PURE: no I/O. The gate is a function of what this codebase supports, which is
// why it takes no account state at all.
// ─────────────────────────────────────────────────────────────────────────────

export interface MetaObjectiveMapping {
  objective: MetaGraphObjective;
  /** The ad set's `optimization_goal`. */
  optimizationGoal: string;
  /** Meta charges per impression for every objective this project sends. */
  billingEvent: "IMPRESSIONS";
  /**
   * True when the ad set needs a `promoted_object` this project cannot build.
   * The gate below refuses exactly these.
   */
  requiresPromotedObject: boolean;
}

const MAPPING: Readonly<Record<CampaignObjective, MetaObjectiveMapping>> = {
  website_traffic: {
    objective: "OUTCOME_TRAFFIC",
    // LINK_CLICKS rather than LANDING_PAGE_VIEWS: the latter optimises for a
    // pixel-confirmed page load, so it quietly needs the pixel this project
    // does not have. LINK_CLICKS needs nothing beyond the ad's link.
    optimizationGoal: "LINK_CLICKS",
    billingEvent: "IMPRESSIONS",
    requiresPromotedObject: false,
  },
  leads: {
    objective: "OUTCOME_LEADS",
    optimizationGoal: "LEAD_GENERATION",
    billingEvent: "IMPRESSIONS",
    requiresPromotedObject: true,
  },
  sales: {
    objective: "OUTCOME_SALES",
    optimizationGoal: "OFFSITE_CONVERSIONS",
    billingEvent: "IMPRESSIONS",
    requiresPromotedObject: true,
  },
  // App promotion is GOOGLE-ONLY in AutoAds AI today. Meta's OUTCOME_APP_PROMOTION
  // needs a promoted_object naming an app registered with Meta, which this
  // project has no model or picker for — so it is mapped (the table must be
  // total) and REFUSED by both gates below, never offered in the Meta picker.
  app_promotion: {
    objective: "OUTCOME_APP_PROMOTION",
    optimizationGoal: "APP_INSTALLS",
    billingEvent: "IMPRESSIONS",
    requiresPromotedObject: true,
  },
  // Google-only in AutoAds AI today, like App promotion: mapped (the table must be
  // total) and REFUSED by both gates, never offered in the Meta picker.
  local_store_visits: {
    objective: "OUTCOME_AWARENESS",
    optimizationGoal: "REACH",
    billingEvent: "IMPRESSIONS",
    requiresPromotedObject: true,
  },
  // YouTube is Google's own; mapped (the table must be total) and refused.
  youtube_reach: {
    objective: "OUTCOME_AWARENESS",
    optimizationGoal: "REACH",
    billingEvent: "IMPRESSIONS",
    requiresPromotedObject: true,
  },
};

const META_LOCAL_STORE_REASON =
  "Local store visits on Meta need your store locations set up with Meta, which AutoAds AI " +
  "does not support yet. Google Local store visits campaigns are available.";

const META_YOUTUBE_REASON =
  "YouTube campaigns run on Google, not Meta. Choose Google Ads to build one.";

const META_APP_PROMOTION_REASON =
  "App promotion on Meta needs your app registered with Meta, which AutoAds AI does not " +
  "support yet. Google App promotion campaigns are available.";

export function metaObjectiveMapping(objective: CampaignObjective): MetaObjectiveMapping {
  return MAPPING[objective];
}

/** The workspace state a launch verdict depends on. Only the Pixel, today. */
export interface MetaObjectiveContext {
  /** The SELECTED, verified Pixel (`selectedMetaPixel`), or null/absent. */
  pixelId?: string | null;
}

/** The step a merchant takes to satisfy the Sales prerequisite. */
export const META_PIXEL_SETUP_STEP =
  "Choose this business's Meta Pixel in Settings → Meta Ads (Choose ad account and Page → Meta Pixel).";

/**
 * May this objective be LAUNCHED on Meta?
 *
 * The verdict the launch plan reads. Since 2026-09-25 Sales is launchable
 * WHEN A PIXEL IS SELECTED — the plan then sends
 * `promoted_object: { pixel_id, custom_event_type: "PURCHASE" }`. Without one
 * it is refused exactly as before (D47): OUTCOME_SALES with no promoted object
 * would optimise against nothing. Leads has no lead-form path and stays refused.
 */
export function metaObjectiveAvailability(
  objective: CampaignObjective,
  ctx: MetaObjectiveContext = {},
): Availability {
  const mapping = MAPPING[objective];
  if (!mapping.requiresPromotedObject) return { available: true, reason: null };
  if (objective === "app_promotion") return { available: false, reason: META_APP_PROMOTION_REASON };
  if (objective === "local_store_visits") return { available: false, reason: META_LOCAL_STORE_REASON };
  if (objective === "youtube_reach") return { available: false, reason: META_YOUTUBE_REASON };

  if (objective === "sales") {
    if (ctx.pixelId) return { available: true, reason: null };
    return {
      available: false,
      reason:
        "Sales campaigns on Meta optimise for purchases, so they need a Meta Pixel to " +
        `measure them, and none is selected for this business. ${META_PIXEL_SETUP_STEP} ` +
        "Website traffic campaigns need no Pixel, and Google Sales campaigns are unaffected.",
    };
  }

  return {
    available: false,
    reason:
      "Leads campaigns on Meta need an instant lead form on your Facebook Page to collect " +
      "leads into, and this app does not support that yet — this is a limitation here, " +
      "not a problem with your Meta account. Website traffic campaigns work now and need " +
      "neither. Google Leads campaigns are unaffected.",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// SELECTING AN OBJECTIVE IS NOT THE SAME QUESTION AS LAUNCHING IT (2026-09-25).
//
// `metaObjectiveAvailability` above is the LAUNCH gate and is unchanged: the
// launch plan still refuses Sales until a Pixel can be sent, because sending
// OUTCOME_SALES without one is the failure D47 exists to prevent.
//
// But the objective is a SETTING on a draft, and refusing to let a merchant
// even choose Sales hid the one thing standing in its way. So:
//
//   · Website traffic — selectable, launchable.
//   · Sales           — SELECTABLE. The launch step is gated, with the Pixel
//                       prerequisite stated where it is chosen.
//   · Leads           — NOT selectable: there is no lead-form path at all, so a
//                       Leads draft could never become anything.
//
// The mapping sent to Meta is untouched (traffic → OUTCOME_TRAFFIC/LINK_CLICKS,
// sales → OUTCOME_SALES/OFFSITE_CONVERSIONS).
// ─────────────────────────────────────────────────────────────────────────────

/** May a Meta draft be SET to this objective? (Launching is a separate gate.) */
export function metaObjectiveSelectable(objective: CampaignObjective): Availability {
  if (objective === "app_promotion") return { available: false, reason: META_APP_PROMOTION_REASON };
  if (objective === "local_store_visits") return { available: false, reason: META_LOCAL_STORE_REASON };
  if (objective === "youtube_reach") return { available: false, reason: META_YOUTUBE_REASON };
  if (objective === "leads") {
    return {
      available: false,
      reason:
        "Leads campaigns on Meta need an instant lead form on your Facebook Page, which " +
        "AutoAds AI does not support yet. Google Leads campaigns are unaffected.",
    };
  }
  return { available: true, reason: null };
}

/**
 * What must exist before a SELECTABLE objective can LAUNCH, or null when
 * nothing does (or it already exists). Worded as a requirement, not as
 * "not available".
 */
export function metaObjectivePrerequisite(
  objective: CampaignObjective,
  ctx: MetaObjectiveContext = {},
): string | null {
  if (!metaObjectiveSelectable(objective).available) return null;
  if (metaObjectiveAvailability(objective, ctx).available) return null;
  return (
    "Sales campaigns optimise for purchases, so Meta needs a Meta Pixel to measure them. " +
    `You can build this campaign now; launching it waits until a Pixel is selected. ${META_PIXEL_SETUP_STEP} ` +
    "Website traffic campaigns need no Pixel."
  );
}

/**
 * Every objective, for a picker. `availability` is the SELECTION verdict;
 * `prerequisite` names what the launch step will still require.
 */
export function metaObjectiveOptions(ctx: MetaObjectiveContext = {}): {
  objective: CampaignObjective;
  label: string;
  availability: Availability;
  prerequisite: string | null;
}[] {
  return (
    [
      ["website_traffic", "Website traffic"],
      ["sales", "Sales"],
      ["leads", "Leads"],
    ] as const
  ).map(([objective, label]) => ({
    objective,
    label,
    availability: metaObjectiveSelectable(objective),
    prerequisite: metaObjectivePrerequisite(objective, ctx),
  }));
}

/**
 * The default objective for a Meta pipeline.
 *
 * `website_traffic` — the one objective that is never refused, so a
 * pre-selection can never be an option the merchant is then told they cannot
 * use. Same reasoning as `defaultObjectiveFor` on the Google side.
 */
export function defaultMetaObjective(): CampaignObjective {
  return "website_traffic";
}
