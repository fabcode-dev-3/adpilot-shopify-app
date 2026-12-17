import {
  assembleMetaLaunchPlan,
  defaultMetaLaunchPorts,
  type MetaLaunchPorts,
  type MetaLaunchRefusal,
  type MetaLaunchRequest,
} from "./launch";
import { isSendableMetaPlan, type MetaLaunchPlan, type MetaPlanProblem } from "./campaign-plan";
import { launchReviewGate, type LaunchArea } from "./ad-preview";
import { adReviewFromRow } from "./ad-plan";
import { adFormatFromRow } from "./ad-format";
import { describeMetaConnection } from "../workspace/meta-connection-state";
import { toPublicMetaConnection } from "../workspace/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// THE META LAUNCH-READINESS RESULT. ONE ANSWER, READ BY EVERYONE.
//
// ── THE ROOT CAUSE THIS EXISTS FOR ──
//
// Three places decided "can this launch", and they did not agree:
//
//   · the PREVIEW screen computed its own requirements from the Ad images
//     view, which counts a card showing the PRODUCT'S OWN PHOTO as ready;
//   · the POST route checked only the connection and the review, then queued;
//   · the WORKER built the real plan, whose card resolver can only send an
//     APPROVED, STORED image — so a product-photo card was refused there
//     ("This carousel is not ready to send"), after the button was pressed.
//
// And the single-image launch never read the Ad images step at all, so an
// approved image was silently not sent.
//
// ── NOW ──
//
// This runs the WORKER'S OWN `assembleMetaLaunchPlan` in dry-run mode — every
// rule about what can be sent, none of the sending — plus the connection,
// review and already-launched gates the routes applied. The preview renders
// it, the GET check starts from it, the POST re-runs it before queueing, and
// the worker re-runs it immediately before its first Meta mutation. So the
// screen cannot say Ready when the launch would refuse.
//
// ── IT ADDS NO RULE OF ITS OWN BUT ONE ──
//
// Every blocker is a refusal the launch path already makes. The one addition is
// the rule the preview already enforced and the launch did not: a single-image
// ad with NO sendable picture is blocked rather than launched blank.
// ─────────────────────────────────────────────────────────────────────────────

export type ReadinessArea = LaunchArea | "meta";

export interface ReadinessFinding {
  area: ReadinessArea;
  /** The field or thing it is about, in a merchant's words. */
  field: string;
  /** What is wrong, specifically. */
  problem: string;
  /** Why it stops the launch (or, for a warning, why it is worth knowing). */
  why: string;
  /** The step that fixes it. Null for Meta's own findings, which name a field. */
  step: LaunchArea | null;
  /** Set when META said this (a validate-only refusal), so a re-check stays possible. */
  source?: "meta";
}

export interface MetaLaunchReadiness {
  /** Nothing blocks. The ONE value a Launch button or a launch route reads. */
  ready: boolean;
  blockers: ReadinessFinding[];
  warnings: ReadinessFinding[];
  /** A campaign AND its ad already exist on Meta. */
  alreadyLaunched: boolean;
  /** A campaign exists with no ad — a launch would RESUME, not start over. */
  resumable: boolean;
}

const WHY: Readonly<Record<string, string>> = {
  already_launched: "Launching again would create a second campaign spending the same budget.",
  pipeline_missing: "There is nothing to launch.",
  connection: "Meta ads are created on a Page, through an ad account, with a working connection.",
  no_creative: "An ad with no words has nothing to show.",
  bad_link_url: "The ad's button sends people there, so it must be a public https address.",
  review: "AutoAds AI does not submit wording its own review has not cleared for this exact text.",
  objective_unavailable: "Meta would optimise this objective against nothing and still spend.",
  bad_budget: "Meta needs a daily budget in the ad account's currency.",
  no_geo_target: "Meta needs at least one market to show the ad in.",
  unknown_country: "Meta needs a market it recognises.",
  ad_set: "Meta refuses an ad set with this setting.",
  creative: "Meta refuses an ad whose text is missing or past its limits.",
  no_page: "A Meta ad runs from a Facebook Page.",
  card_image: "Meta shows every card. A card with no sendable picture would be refused or run blank, and a carousel is sent whole or not at all.",
  card_headline: "Every carousel card needs its own headline.",
  card_link: "Every carousel card needs somewhere to send people.",
  image: "The picture shown in the preview is the picture that must be sent — AutoAds AI never launches an ad without it.",
  image_missing: "A single-image ad needs its picture. Launching without one would run an ad nobody approved.",
  platform: "Meta refused this in a validation pass.",
};

/** The step a plan problem is fixed on. */
function areaForProblem(problem: MetaPlanProblem): { area: LaunchArea; field: string; why: string } {
  switch (problem.kind) {
    case "objective_unavailable":
      return { area: "campaign", field: "Objective", why: WHY.objective_unavailable };
    case "bad_budget":
      return { area: "campaign", field: "Daily budget", why: WHY.bad_budget };
    case "no_geo_target":
      return { area: "ad_set", field: "Markets", why: WHY.no_geo_target };
    case "unknown_country":
      return { area: "ad_set", field: "Markets", why: WHY.unknown_country };
    case "ad_set":
      return { area: "ad_set", field: "Ad set", why: WHY.ad_set };
    case "creative":
      return { area: "ad", field: "Ad text", why: WHY.creative };
    case "no_page":
      return { area: "connection", field: "Facebook Page", why: WHY.no_page };
    case "image_invalid":
      return { area: "ad_images", field: "Ad image", why: WHY.image };
    case "carousel_card_invalid":
      return problem.field === "image"
        ? { area: "ad_images", field: "Card image", why: WHY.card_image }
        : problem.field === "link"
          ? { area: "ad", field: "Card link", why: WHY.card_link }
          : { area: "ad", field: "Carousel cards", why: WHY.card_headline };
  }
}

function findingsForRefusal(refusal: MetaLaunchRefusal): ReadinessFinding[] {
  const one = (area: LaunchArea, field: string, why: string): ReadinessFinding[] => [
    { area, field, problem: refusal.message, why, step: area },
  ];
  switch (refusal.code) {
    case "pipeline_missing":
      return one("campaign", "Campaign", WHY.pipeline_missing);
    case "already_launched":
      return one("campaign", "Campaign", WHY.already_launched);
    case "no_connection":
    case "no_account":
      return one("connection", "Meta connection", WHY.connection);
    case "no_creative":
      return one("ad", "Ad text", WHY.no_creative);
    case "bad_link_url":
      return one("campaign", "Destination", WHY.bad_link_url);
    case "plan_invalid":
      return refusal.problems.map((problem) => {
        const where = areaForProblem(problem);
        return { area: where.area, field: where.field, problem: problem.message, why: where.why, step: where.area };
      });
    case "platform":
      return [{ area: "meta", field: refusal.step, problem: refusal.message, why: WHY.platform, step: null }];
    // Produced by the live asset check, never by this database-only assembly —
    // listed so the switch stays exhaustive and the meaning is the same everywhere.
    case "assets":
      return refusal.findings.map((f) => ({ area: "connection" as const, field: f.field, problem: f.problem, why: WHY.connection, step: "connection" as const }));
  }
}

/**
 * The PURE half: the gates' answers in, one readiness out. Exported so the
 * composition is tested without a database.
 */
export function composeLaunchReadiness(input: {
  pipelineFound: boolean;
  alreadyLaunched: boolean;
  resumable: boolean;
  connection: { available: boolean; reason: string };
  review: { freshness: string; status: string };
  assembled:
    | { ok: true; plan: MetaLaunchPlan; isCarousel: boolean; imageHash: string | null }
    | { ok: false; refusal: MetaLaunchRefusal };
}): MetaLaunchReadiness {
  const blockers: ReadinessFinding[] = [];
  const warnings: ReadinessFinding[] = [];
  const done = (): MetaLaunchReadiness => ({
    ready: blockers.length === 0,
    blockers,
    warnings,
    alreadyLaunched: input.alreadyLaunched,
    resumable: input.resumable,
  });

  if (!input.pipelineFound) {
    blockers.push({ area: "campaign", field: "Campaign", problem: "This Meta campaign no longer exists.", why: WHY.pipeline_missing, step: "campaign" });
    return done();
  }
  if (input.alreadyLaunched) {
    blockers.push({
      area: "campaign",
      field: "Campaign",
      problem: "This Meta ad has already been launched.",
      why: WHY.already_launched,
      step: null,
    });
    return done();
  }

  if (!input.connection.available) {
    blockers.push({ area: "connection", field: "Meta connection", problem: input.connection.reason, why: WHY.connection, step: "connection" });
  }

  const gate = launchReviewGate({ reviewFreshness: input.review.freshness, reviewStatus: input.review.status });
  if (!gate.ok) {
    blockers.push({ area: "review", field: "Policy review", problem: gate.reason, why: WHY.review, step: "review" });
  }

  if (!input.assembled.ok) {
    // The connection refusals repeat what the state view above already said.
    const repeats = !input.connection.available && (input.assembled.refusal.code === "no_connection" || input.assembled.refusal.code === "no_account");
    if (!repeats) blockers.push(...findingsForRefusal(input.assembled.refusal));
    return done();
  }

  const { plan } = input.assembled;
  if (!isSendableMetaPlan(plan)) {
    for (const problem of plan.problems) {
      const where = areaForProblem(problem);
      blockers.push({ area: where.area, field: where.field, problem: problem.message, why: where.why, step: where.area });
    }
  }

  // THE ONE RULE THE PREVIEW ENFORCED AND THE LAUNCH DID NOT: a single-image
  // ad goes out with its picture, or not at all.
  if (!input.assembled.isCarousel && !input.assembled.imageHash) {
    blockers.push({
      area: "ad_images",
      field: "Ad image",
      problem: "This ad has no image that can be sent. Approve one on the Ad images step.",
      why: WHY.image_missing,
      step: "ad_images",
    });
  }

  for (const warning of plan.warnings) {
    // The missing-image warning is the blocker above when it applies.
    if (warning.field === "image") continue;
    warnings.push({ area: "ad", field: "Ad text", problem: warning.message, why: "It will still launch, but Meta may clip it in the feed.", step: "ad" });
  }

  return done();
}

/**
 * THE AUTHORITATIVE CHECK. Free: database reads and a dry-run plan — no Graph
 * call, no model call, no upload. Safe on a page load.
 */
export async function checkMetaLaunchReadiness(
  request: Omit<MetaLaunchRequest, "dryRun">,
  ports: MetaLaunchPorts = defaultMetaLaunchPorts(),
): Promise<MetaLaunchReadiness> {
  const pipeline = await ports.findPipeline(request.workspaceId, request.metaPipelineId);
  if (!pipeline) {
    return composeLaunchReadiness({
      pipelineFound: false,
      alreadyLaunched: false,
      resumable: false,
      connection: { available: true, reason: "" },
      review: { freshness: "current", status: "passed" },
      assembled: { ok: false, refusal: { code: "pipeline_missing", message: "This Meta campaign no longer exists." } },
    });
  }

  const existing = await ports.findCampaignForPipeline(request.workspaceId, request.metaPipelineId);
  const existingAd = existing ? await ports.findAdForCampaign(request.workspaceId, existing._id) : null;

  const connection = await ports.findConnection(request.workspaceId);
  const view = describeMetaConnection(connection ? toPublicMetaConnection(connection) : null);

  const adRow = await ports.findAdPlan(request.workspaceId, request.metaPipelineId);
  const review = adReviewFromRow(adRow);
  const isCarousel = adFormatFromRow(adRow).format === "carousel";

  const assembled = await assembleMetaLaunchPlan({ ...request, dryRun: true }, ports);

  return composeLaunchReadiness({
    pipelineFound: true,
    alreadyLaunched: Boolean(existing && existingAd),
    resumable: Boolean(existing && !existingAd),
    connection: { available: view.campaigns.available, reason: view.campaigns.reason ?? "" },
    review: { freshness: review.freshness, status: review.status },
    assembled: assembled.ok
      ? {
          ok: true,
          plan: assembled.assembled.plan,
          isCarousel,
          imageHash: assembled.assembled.creative.imageHash ?? null,
        }
      : assembled,
  });
}
