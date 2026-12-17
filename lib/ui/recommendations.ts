import type { GoogleConnectionView } from "../workspace/connection-state";
import type { MetaConnectionView } from "../workspace/meta-connection-state";
import type { SetupProgress } from "./setup-progress";

// ─────────────────────────────────────────────────────────────────────────────
// OPTIMIZATION SUGGESTIONS, DERIVED FROM STATE THIS APP ALREADY KNOWS.
//
// ── WHAT THIS IS NOT ──
//
// It is NOT a bid or budget optimizer, and it does not pretend to be one. There
// is no recommendation engine in this build: no account read, no benchmark, no
// model. A page that invented "increase budget by 20%" from nothing would be
// fabricating advice about a merchant's money, which is the same offence as
// fabricating a metric.
//
// ── WHAT IT IS ──
//
// Every item below is a FACT ABOUT THIS WORKSPACE that the app can state
// truthfully and that has a concrete next action:
//
//   · a required connection missing, broken, or half-finished;
//   · a campaign type unavailable, with the platform's own reason;
//   · a build sitting unfinished at a known stage;
//   · a launched campaign that is still paused — which is the DESIGNED end
//     state of a launch, so it is reported as "waiting for you", never as a
//     problem;
//   · a Meta token approaching its ~60-day expiry.
//
// When there is nothing true to say, it returns an empty list and the page says
// so. An empty optimization list is an honest answer.
//
// PURE. No I/O, no clock beyond the `now` a caller passes in.
// ─────────────────────────────────────────────────────────────────────────────

export type RecommendationKind = "setup" | "unlock" | "unfinished" | "launch" | "attention";
export type RecommendationImpact = "blocking" | "opportunity" | "informational";

export interface Recommendation {
  id: string;
  kind: RecommendationKind;
  impact: RecommendationImpact;
  title: string;
  /** Why this is being said. Always a fact, never an estimate. */
  detail: string;
  action: { label: string; href: string } | null;
}

export interface RecommendationInput {
  workspaceId: string;
  setup: SetupProgress;
  google: GoogleConnectionView;
  meta: MetaConnectionView;
  /** Google campaign builds, as stored. */
  pipelines: { _id: string; name: string; stage: string; campaignType: string }[];
  /** Meta ad builds, as stored. */
  metaPipelines: { _id: string; name: string; stage: string }[];
  /** Launched Google campaigns, as last confirmed. */
  campaigns: { _id: string; campaignName: string; localStatus: string }[];
  /** Launched Meta campaigns, as last confirmed. */
  metaCampaigns: { _id: string; name?: string | null; localStatus: string }[];
}

export function buildRecommendations(input: RecommendationInput): Recommendation[] {
  // Links are `/app/...` (S3); the workspace id no longer appears in a URL.
  const { setup, google, meta } = input;
  const settings = `/app/settings`;
  const out: Recommendation[] = [];

  // ── 1. required setup that is genuinely blocking ───────────────────────
  if (!setup.ready && setup.nextAction) {
    out.push({
      id: "setup-required",
      kind: "setup",
      impact: "blocking",
      title: setup.nextAction.label,
      detail: setup.nextAction.description,
      action: { label: setup.nextAction.label, href: setup.nextAction.href },
    });
  }

  // ── 2. connections that need a human but are not the required path ─────
  for (const item of setup.attention) {
    out.push({
      id: `attention-${item.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      kind: "attention",
      impact: "informational",
      title: item.title,
      detail: item.detail,
      action: { label: "Open settings", href: item.href },
    });
  }

  // ── 3. campaign types that are unavailable, with the platform's reason ──
  //
  // Only surfaced once the REQUIRED path is done: telling a merchant with no
  // Google connection that Shopping needs Merchant Center is advice they cannot
  // act on, and the availability module orders its own refusals the same way.
  if (setup.ready) {
    for (const capability of setup.capabilities) {
      if (capability.available || capability.reason === null) continue;
      out.push({
        id: `unlock-${capability.platform}-${capability.type}`,
        kind: "unlock",
        impact: "opportunity",
        title: `${capability.label} is not available yet`,
        detail: capability.reason,
        action: { label: "Open settings", href: settings },
      });
    }
  }

  // ── 4. builds left unfinished, named by the stage they stopped at ───────
  for (const pipeline of input.pipelines) {
    if (pipeline.stage === "launched" || pipeline.stage === "launch_pending") continue;
    const detail =
      pipeline.stage === "draft"
        ? "This build has no keywords yet. Add keywords, then ad copy, then review it."
        : pipeline.stage === "keywords_ready"
          ? "Keywords are in. Write or generate the ad copy to move it to review."
          : pipeline.stage === "copy_ready"
            ? "Keywords and copy are ready. Review it and launch — it will be created paused."
            : "The last launch attempt failed. Open the build to see what the platform refused.";
    out.push({
      id: `pipeline-${pipeline._id}`,
      kind: pipeline.stage === "launch_failed" ? "attention" : "unfinished",
      impact: pipeline.stage === "launch_failed" ? "informational" : "opportunity",
      title: `Finish “${pipeline.name}”`,
      detail,
      action: {
        label: "Open build",
        href: `/app/pipelines/${pipeline._id}`,
      },
    });
  }

  for (const pipeline of input.metaPipelines) {
    if (pipeline.stage === "launched" || pipeline.stage === "launch_pending") continue;
    const detail =
      pipeline.stage === "draft"
        ? "This Meta ad has no creative yet. Write the copy, or generate variants in the Studio."
        : pipeline.stage === "creative_ready"
          ? "Creative is ready. Review it and launch — it will be created paused."
          : "The last launch attempt failed. Open the build to see what Meta refused.";
    out.push({
      id: `meta-pipeline-${pipeline._id}`,
      kind: pipeline.stage === "launch_failed" ? "attention" : "unfinished",
      impact: pipeline.stage === "launch_failed" ? "informational" : "opportunity",
      title: `Finish “${pipeline.name}”`,
      detail,
      action: {
        label: "Open build",
        href: `/app/meta-pipelines/${pipeline._id}`,
      },
    });
  }

  // ── 5. launched campaigns still paused.
  //
  // REPORTED, NOT NAGGED. Paused is the designed outcome of a launch — AutoAds AI
  // creates every campaign paused on purpose — so this exists to tell a
  // merchant the ball is in their court, and it deliberately offers no button
  // that would resume spend from inside AutoAds AI.
  const pausedGoogle = input.campaigns.filter((campaign) => campaign.localStatus === "paused");
  const pausedMeta = input.metaCampaigns.filter((campaign) => campaign.localStatus === "paused");
  const pausedCount = pausedGoogle.length + pausedMeta.length;
  if (pausedCount > 0) {
    out.push({
      id: "paused-campaigns",
      kind: "launch",
      impact: "informational",
      title:
        pausedCount === 1
          ? "One launched campaign is still paused"
          : `${pausedCount} launched campaigns are still paused`,
      detail:
        "AutoAds AI creates every campaign paused so nothing spends unexpectedly. As last " +
        "confirmed, these have not been resumed — do that in Google Ads or Meta when you are " +
        "ready for them to spend.",
      action: { label: "See campaigns", href: `/app/campaigns` },
    });
  }

  // ── 6. the Meta expiry window, which the state machine already computes ──
  if (meta.state === "expiring_soon" && meta.daysUntilExpiry !== null) {
    out.push({
      id: "meta-expiry",
      kind: "attention",
      impact: "informational",
      title: `Reconnect Meta within ${meta.daysUntilExpiry} day(s)`,
      detail: meta.detail,
      action: { label: "Open settings", href: settings },
    });
  }

  if (google.state === "connected" && google.merchant.state === "absent" && setup.ready) {
    // Not a duplicate of item 3: that one fires per campaign TYPE, this one
    // explains the single connection that unlocks both of them at once.
    const already = out.some((item) => item.id.startsWith("unlock-google-"));
    if (!already) {
      out.push({
        id: "merchant-opportunity",
        kind: "unlock",
        impact: "opportunity",
        title: "Shopping and Performance Max need a product feed",
        detail:
          "This workspace has no Merchant Center account linked. Linking one is a separate, " +
          "optional permission and does not affect the Search campaigns you can already build.",
        action: { label: "Open settings", href: settings },
      });
    }
  }

  // Blocking first, then opportunities, then information — the order a merchant
  // should read them in.
  const rank: Record<RecommendationImpact, number> = {
    blocking: 0,
    opportunity: 1,
    informational: 2,
  };
  return out.sort((a, b) => rank[a.impact] - rank[b.impact]);
}
