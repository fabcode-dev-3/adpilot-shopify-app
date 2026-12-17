import type { GoogleConnectionView } from "../workspace/connection-state";
import type { MetaConnectionView } from "../workspace/meta-connection-state";
import { campaignTypeOptions } from "../google-ads/availability";
import { META_ADS_ENABLED } from "./features";
import type { StepItem, StepStatus } from "./steps";

// ─────────────────────────────────────────────────────────────────────────────
// THE GUIDED-SETUP PROJECTION. A PRESENTATION LAYER, NOT A GATE.
//
// It takes the two connection views the server already computes — the SAME pure
// functions the API routes call to refuse a request — and arranges them into an
// ordered checklist. It decides nothing: every `available`, every reason and
// every campaign-type verdict is read from `describeGoogleConnection`,
// `describeMetaConnection` and `campaignTypeOptions` rather than recomputed
// here, so the checklist and the API can never disagree about what a workspace
// may do.
//
// THE RULES THIS ENCODES, and they are the reason `required` is a field on
// each step rather than a consequence of its position:
//
//   · The business's details and website are the ONLY universal requirements.
//   · Google Ads is needed only for Google campaigns; Meta Ads only for Meta
//     campaigns. The two are independent — neither is required by the other,
//     and a workspace with EITHER one working can build.
//   · Shopping and Performance Max additionally need Merchant Center.
//   · So "ready" means "at least one campaign type is available", read from
//     the same verdicts the routes enforce — never "Google is connected".
//
// An optional step that has not been done is `skipped`, not `blocked`: "you have
// not connected Meta" is a choice, and rendering it as an outstanding failure is
// what turns a setup screen into a nag.
//
// PURE. No I/O, no clock, no env. Types only, so it can be imported by a server
// component or a client one.
// ─────────────────────────────────────────────────────────────────────────────

export interface SetupInput {
  workspaceId: string;
  workspaceName: string;
  websiteUrl: string;
  google: GoogleConnectionView;
  meta: MetaConnectionView;
}

export interface CampaignCapability {
  platform: "google" | "meta";
  /** The stored vocabulary value, so a caller can post it unchanged. */
  type: string;
  label: string;
  available: boolean;
  /** Non-null on EXACTLY the unavailable answers — the project-wide invariant. */
  reason: string | null;
}

export interface SetupProgress {
  steps: StepItem[];
  /** Required steps completed / required steps total. */
  requiredDone: number;
  requiredTotal: number;
  /** Optional steps completed, for "2 of 2 optional connections added". */
  optionalDone: number;
  optionalTotal: number;
  /** True when every REQUIRED step is done — i.e. this workspace can build. */
  ready: boolean;
  /** The one thing to do next. Null when setup is finished. */
  nextAction: { label: string; href: string; description: string } | null;
  /**
   * Every campaign type a merchant CHOOSES, with its live verdict. Never a
   * filtered-by-availability list. Google's App campaign is not one of them:
   * it is chosen as the App promotion OBJECTIVE under Search, so its verdict
   * is `appPromotion` below rather than a card here.
   */
  capabilities: CampaignCapability[];
  /** Can App promotion (a Google App campaign) be built now, and if not, why. */
  appPromotion: { available: boolean; reason: string | null };
  /** Can Local store visits (Performance Max with store goals) be built now. */
  localStoreVisits: { available: boolean; reason: string | null };
  /** Can YouTube (Demand Gen on YouTube only) be built now. */
  youtubeReach: { available: boolean; reason: string | null };
  /** Things a merchant should know about but that block nothing. */
  attention: { title: string; detail: string; href: string }[];
}

const META_LABEL = "Meta ad";

export function computeSetupProgress(input: SetupInput): SetupProgress {
  // Links are `/app/...` (S3); the workspace id no longer appears in a URL.
  const { websiteUrl, google, meta } = input;
  const settings = `/app/settings`;

  // ── the Google half ────────────────────────────────────────────────────
  const googleDone = google.state === "connected";

  const googleDetail =
    google.state === "connected_no_account"
      ? "Authorized. Choose which Ads account this workspace should use."
      : google.detail;

  // ── the Merchant half. Optional, and its ONLY consequence is Shopping/PMax.
  const merchantDone = google.merchant.state === "connected";
  const merchantStatus: StepStatus = merchantDone
    ? "done"
    : google.merchant.state === "error" || google.merchant.state === "revoked"
      ? "blocked"
      : "skipped";

  // ── the Meta half. Independent of everything above. ────────────────────
  const metaDone = meta.campaigns.available;

  // ── every campaign type, with the reason attached to the unavailable ones.
  //
  // Read from `campaignTypeOptions`, which is the function the pipelines route
  // gates on — so an option shown as available here is one the API will accept,
  // byte for byte, and one shown as unavailable carries the sentence the API
  // would refuse with.
  const googleOptions = campaignTypeOptions(google);
  // App promotion and Local store visits are OBJECTIVES under Search, built as
  // their own Google campaign types — so neither is a card here.
  const objectiveOnly = (type: "app" | "local" | "youtube") => {
    const option = googleOptions.find((candidate) => candidate.type === type);
    return option
      ? { available: option.availability.available, reason: option.availability.reason }
      : { available: false, reason: "Connect Google Ads first." };
  };
  const appPromotion = objectiveOnly("app");
  const localStoreVisits = objectiveOnly("local");
  const youtubeReach = objectiveOnly("youtube");
  const allCapabilities: CampaignCapability[] = [
    ...googleOptions.filter((option) => option.type !== "app" && option.type !== "local" && option.type !== "youtube").map((option) => ({
      platform: "google" as const,
      type: option.type,
      label: option.label,
      available: option.availability.available,
      reason: option.availability.reason,
    })),
    {
      platform: "meta" as const,
      type: "meta_ad",
      label: META_LABEL,
      available: meta.campaigns.available,
      reason: meta.campaigns.reason,
    },
  ];
  // Meta Ads is switched off (lib/ui/features.ts): its capability is not offered or counted.
  const capabilities = allCapabilities.filter((capability) => META_ADS_ENABLED || capability.platform !== "meta");

  // READY = at least one campaign type can be built, on EITHER platform.
  const ready = capabilities.some((capability) => capability.available);

  // An unconnected platform is "current" (a way forward) until the workspace
  // can build on the other one — then it is a choice, `skipped`, not a nag.
  const googleStatus: StepStatus = googleDone
    ? "done"
    : google.state === "error" || google.state === "revoked"
      ? "blocked"
      : google.state === "absent" && ready
        ? "skipped"
        : "current";

  const metaStatus: StepStatus = metaDone
    ? "done"
    : meta.state === "absent"
      ? ready
        ? "skipped"
        : "current"
      : meta.needsReconnect
        ? "blocked"
        : "current";

  const allSteps: StepItem[] = [
    {
      key: "business",
      label: "Business details",
      requirement: "required",
      status: "done",
      // Phase 3: always done — installing the app IS the Shopify connection (S4), and the
      // name comes from the store itself, so it is not renamed here (S8).
      detail: `${input.workspaceName} — taken from your Shopify store.`,
      href: settings,
    },
    {
      key: "website",
      label: "Website or store",
      requirement: "required",
      status: "done",
      detail: `${websiteUrl} — your store's primary domain. Ad copy and creative are grounded in this site.`,
      href: settings,
    },
    {
      key: "google",
      label: "Google Ads account",
      // Needed for GOOGLE campaigns only — not for Meta ones.
      requirement: "optional",
      status: googleStatus,
      detail: googleDetail,
      href:
        google.state === "connected_no_account"
          ? `/app/connections/google`
          : settings,
    },
    {
      key: "meta",
      label: "Meta ad account and Page",
      requirement: "optional",
      status: metaStatus,
      detail: metaDone
        ? meta.detail
        : meta.state === "absent"
          ? "Needed only for Meta campaigns. Google campaigns do not need it."
          : (meta.campaigns.reason ?? meta.detail),
      href:
        meta.accountPicker.available || meta.pagePicker.available
          ? `/app/connections/meta`
          : settings,
    },
    {
      key: "merchant",
      label: "Merchant Center product feed",
      requirement: "optional",
      status: merchantStatus,
      detail: merchantDone
        ? google.merchant.detail
        : "Only Shopping and Performance Max need this. Search campaigns work without it.",
      href: settings,
    },
    {
      key: "ready",
      label: "Ready to build",
      requirement: "required",
      status: ready ? "done" : "todo",
      detail: ready
        ? "This workspace can build campaigns now."
        : META_ADS_ENABLED
          ? "Available as soon as Google Ads or Meta Ads is connected — either one is enough."
          : "Available as soon as Google Ads is connected.",
      href: ready ? `/app/campaigns/new` : undefined,
    },
  ];

  // Meta Ads is switched off (lib/ui/features.ts): its setup step is not shown or counted.
  const steps = allSteps.filter((step) => META_ADS_ENABLED || step.key !== "meta");
  const required = steps.filter((step) => step.requirement === "required");
  const optional = steps.filter((step) => step.requirement === "optional");

  // ── the ONE next action. Ordered by what unblocks the most. ─────────────
  let nextAction: SetupProgress["nextAction"] = null;
  if (google.state === "connected_no_account") {
    // A Google connection STARTED and not finished — finish that first.
    nextAction = {
      label: "Choose an Ads account",
      href: `/app/connections/google`,
      description:
        "Google access is granted. Pick which of your Ads accounts this business should use.",
    };
  } else if (google.needsReconnect && !ready) {
    nextAction = {
      label: "Reconnect Google Ads",
      href: settings,
      description: google.detail,
    };
  } else if (ready) {
    nextAction = {
      label: "Create a campaign",
      href: `/app/campaigns/new`,
      description:
        "Setup is complete for at least one campaign type. Optional connections can be added later without redoing anything.",
    };
  } else if (meta.state !== "absent" && (meta.accountPicker.available || meta.pagePicker.available)) {
    // A Meta connection started and not finished.
    nextAction = {
      label: "Choose a Meta ad account and Page",
      href: `/app/connections/meta`,
      description: meta.campaigns.reason ?? meta.detail,
    };
  } else if (meta.state !== "absent" && meta.needsReconnect) {
    nextAction = {
      label: "Reconnect Meta Ads",
      href: settings,
      description: meta.detail,
    };
  } else if (google.state === "absent" && meta.state === "absent") {
    nextAction = {
      label: "Connect an ad account",
      href: settings,
      description: META_ADS_ENABLED
        ? "Connect Google Ads for Google campaigns, or Meta Ads for Meta campaigns — either one is enough to start."
        : "Connect Google Ads to start building campaigns.",
    };
  }

  // ── things worth saying that block nothing. ────────────────────────────
  const attention: SetupProgress["attention"] = [];
  if (meta.state === "expiring_soon") {
    attention.push({
      title: "Meta connection expires soon",
      detail: meta.detail,
      href: settings,
    });
  }
  if (meta.state === "insufficient_scope" || meta.state === "expired") {
    attention.push({ title: meta.headline, detail: meta.detail, href: settings });
  }
  if (google.state === "error") {
    attention.push({ title: google.headline, detail: google.detail, href: settings });
  }
  if (google.merchant.state === "id_only_no_consent" || google.merchant.state === "consent_only_no_id") {
    attention.push({
      title: google.merchant.headline,
      detail: google.merchant.detail,
      href: settings,
    });
  }

  return {
    steps,
    requiredDone: required.filter((step) => step.status === "done").length,
    requiredTotal: required.length,
    optionalDone: optional.filter((step) => step.status === "done").length,
    optionalTotal: optional.length,
    ready,
    nextAction,
    capabilities,
    appPromotion,
    localStoreVisits,
    youtubeReach,
    attention,
  };
}
