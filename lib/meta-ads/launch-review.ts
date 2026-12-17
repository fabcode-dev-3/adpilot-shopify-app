import type { LaunchArea } from "./ad-preview";
import type { ReadinessFinding } from "./launch-readiness";
import type { MetaLaunchRefusal } from "./launch";

// ─────────────────────────────────────────────────────────────────────────────
// THE META LAUNCH REVIEW: WHAT BLOCKS, WHAT IS WORTH KNOWING, AND WHETHER THE
// BUTTON MAY BE PRESSED. **PURE — no I/O, no clock, no React.**
//
// ── IT DECIDES NOTHING — EVERY BLOCKER IS THE SERVER'S ──
//
// Blockers come ONLY from `checkMetaLaunchReadiness`, the one result the POST
// route and the worker also enforce — so this screen cannot call a campaign
// Ready that the launch would refuse. (It used to assemble blockers from its
// own requirements list, which is exactly how a product-photo card read
// "ready" here and was refused at launch.) This module adds WARNINGS the
// screen knows about and nothing that gates, merges Meta's validate-only
// answer, and says whether Launch may be pressed.
//
// ── ONE GATE: THE SERVER'S ──
//
// Launch is enabled exactly when `checkMetaLaunchReadiness` — the result the
// POST re-runs before it queues and the worker re-runs before its first Meta
// mutation — reports no blocker. "Validate with Meta" runs Meta's validate-only
// check early; its refusals become blockers like any other. Not run, it still
// cannot be skipped: the POST runs the SAME Meta check before it queues (a
// refusal comes back as a 409 with these blockers), and the launch validates
// the ad creative before its first create — so a Page permission refused by
// Meta blocks here, never after the campaign and ad set exist.
//
// ── WHY THIS IS A `.ts` ──
//
// jiti cannot parse `.tsx`, so a rule inside the modal is a rule no test can load.
// ─────────────────────────────────────────────────────────────────────────────

export type LaunchReviewArea = LaunchArea | "meta";

export interface LaunchFinding {
  area: LaunchReviewArea;
  /** A few words naming what is wrong. */
  title: string;
  /** What is wrong, specifically — from the rule that found it. */
  detail: string;
  /** Why it stops the launch, when the rule says. */
  why?: string;
  /** Meta said this — re-running "Validate with Meta" is how it is re-checked. */
  fromMeta?: boolean;
}

export interface LaunchReview {
  blockers: LaunchFinding[];
  warnings: LaunchFinding[];
}

export const AREA_LABEL: Readonly<Record<LaunchReviewArea, string>> = {
  connection: "Meta connection",
  campaign: "Campaign",
  ad_set: "Ad set",
  ad: "Ad + creative",
  ad_images: "Ad images",
  review: "Policy & review",
  meta: "Meta's check",
};

const FIX_LABEL: Readonly<Record<LaunchReviewArea, string>> = {
  connection: "Fix the Meta connection",
  campaign: "Fix in Campaign",
  ad_set: "Fix in Ad set",
  ad: "Fix in Ad + creative",
  ad_images: "Fix in Ad images",
  review: "Go to the review",
  meta: "",
};

/**
 * Where a finding is fixed. `null` for Meta's own check, whose problems name
 * their field but not a step — the finding says what, and the merchant goes to
 * whichever step owns it.
 */
export function launchFixTarget(
  area: LaunchReviewArea,
  workspaceId: string,
  metaPipelineId: string,
): { href: string; label: string } | null {
  const base = `/app/meta-pipelines/${metaPipelineId}`;
  const href: Record<LaunchReviewArea, string | null> = {
    // The Page and ad account are the WORKSPACE's, chosen on its connection screen.
    connection: `/app/connections/meta`,
    campaign: base,
    ad_set: `${base}/ad-set`,
    ad: `${base}/ad`,
    ad_images: `${base}/ad-images`,
    review: `${base}/review`,
    meta: null,
  };
  const target = href[area];
  return target ? { href: target, label: FIX_LABEL[area] } : null;
}

export function buildLaunchReview(input: {
  /** THE AUTHORITATIVE RESULT — `checkMetaLaunchReadiness`. Its blockers are the only blockers. */
  readiness: { blockers: readonly ReadinessFinding[]; warnings: readonly ReadinessFinding[] };
  adSetWarnings: readonly { message: string }[];
  adSetConfigured: boolean;
  review: {
    freshness: string;
    status: string;
    /** Warning findings on a CURRENT review. Zero when stale. */
    warnings: number;
  };
  /** Per product: problems with its approved image (never blocking, D61). */
  imageWarnings: readonly { product: string; message: string }[];
  /** Placements shown with another shape standing in. */
  substituted: readonly string[];
}): LaunchReview {
  const asFinding = (finding: ReadinessFinding): LaunchFinding => ({
    area: finding.area,
    title: finding.field,
    detail: finding.problem,
    why: finding.why,
  });
  const blockers: LaunchFinding[] = input.readiness.blockers.map(asFinding);
  const warnings: LaunchFinding[] = input.readiness.warnings.map(asFinding);

  // ── WARNINGS THE SCREEN KNOWS ABOUT. None of these can gate. ─────────────
  if (input.review.freshness === "current" && input.review.warnings > 0) {
    warnings.push({
      area: "review",
      title: `${input.review.warnings} wording warning${input.review.warnings === 1 ? "" : "s"}`,
      detail: "The review found nothing blocking. Warnings do not hold the launch up, but are worth reading.",
    });
  } else if (input.review.freshness === "current" && input.review.status === "manual_review") {
    warnings.push({
      area: "review",
      title: "Only the automatic checks ran",
      detail: "Nothing blocking was found, but the written review could not complete, so this has not had a second read.",
    });
  }

  if (!input.adSetConfigured) {
    warnings.push({
      area: "ad_set",
      title: "Default audience",
      detail: "No ad set was saved, so AutoAds AI's defaults are used — ages 18–65, all genders, automatic placements.",
    });
  }
  for (const warning of input.adSetWarnings) {
    warnings.push({ area: "ad_set", title: "Ad set", detail: warning.message });
  }

  for (const warning of input.imageWarnings) {
    warnings.push({ area: "ad_images", title: warning.product, detail: warning.message });
  }
  if (input.substituted.length > 0) {
    warnings.push({
      area: "ad_images",
      title: "Missing shapes",
      detail: `No picture made for ${input.substituted.join(", ")} — another shape stands in, and Meta will crop it to fit.`,
    });
  }

  return { blockers, warnings };
}

/**
 * THE SERVER'S OWN REFUSAL, when a Launch press came back 409 with blockers.
 *
 * The page's readiness was computed at load; the POST re-runs it, and if the
 * data changed in between, ITS blockers are the truth. They replace the stored
 * ones outright rather than merging, so the screen shows exactly what the gate
 * said and can never keep claiming Ready over a refusal.
 */
export function withServerRefusal(
  review: LaunchReview,
  blockers: readonly ReadinessFinding[] | null,
): LaunchReview {
  if (!blockers || blockers.length === 0) return review;
  return {
    blockers: blockers.map((finding) => ({
      area: finding.area,
      title: finding.field,
      detail: finding.problem,
      why: finding.why,
      fromMeta: finding.source === "meta",
    })),
    warnings: review.warnings,
  };
}

/** Meta's validate-only answer, as the launch route's GET returns it. */
export interface MetaLaunchCheck {
  ready: boolean;
  message?: string;
  problems?: string[];
  warnings?: string[];
  alreadyLaunched?: boolean;
  /** Structured blockers, routed to the step that fixes each. Preferred over `problems`. */
  blockers?: ReadinessFinding[];
}

/** Classified codes that are about the CONNECTION (account, Page, permission), not the ad. */
const CONNECTION_CODES = new Set(["permission_denied", "insufficient_scope", "invalid_grant", "unauthenticated"]);

const STEP_FIELD: Readonly<Record<string, string>> = {
  campaign: "Campaign",
  ad_set: "Ad set",
  ad_creative: "Ad creative",
  ad: "Ad",
};

/**
 * Meta's validate-only refusal, as structured blockers. ONE mapping for the
 * "Validate with Meta" GET and the POST's gate, so both say the same thing and
 * route to the same Fix. A permission refusal is the CONNECTION's to fix (the
 * account, the Page or the grant), so it points at the Meta connection screen.
 */
export function metaRefusalFindings(refusal: MetaLaunchRefusal): ReadinessFinding[] {
  const why =
    "Meta refused this in a validation pass. Launching now would create part of the " +
    "campaign and then stop — so AutoAds AI does not launch it. Nothing has been created.";
  if (refusal.code === "plan_invalid") {
    return refusal.problems.map((problem) => ({
      area: "meta" as const,
      field: "Meta's check",
      problem: problem.message,
      why,
      step: null,
      source: "meta" as const,
    }));
  }
  if (refusal.code === "assets") {
    // Meta's own report about the saved ad account or Page — each one names
    // what to change, and the Fix goes to the Meta connection screen, where
    // the ad account and Page are chosen.
    return refusal.findings.map((finding) => ({
      area: "connection" as const,
      field: finding.field,
      problem: finding.problem,
      why:
        "Meta reports this about the ad account or the Page this campaign uses. AutoAds AI " +
        "checked it before creating anything, so nothing has been created.",
      step: "connection" as const,
      source: "meta" as const,
    }));
  }
  if (refusal.code === "platform") {
    const connection = CONNECTION_CODES.has(refusal.classifiedCode);
    return [
      {
        area: connection ? "connection" : "meta",
        field: connection
          ? `Meta permission to create the ${STEP_FIELD[refusal.step]?.toLowerCase() ?? "ad"}`
          : (STEP_FIELD[refusal.step] ?? "Meta's check"),
        problem: refusal.message,
        why,
        step: connection ? "connection" : null,
        source: "meta",
      },
    ];
  }
  return [{ area: "meta", field: "Meta's check", problem: refusal.message, why, step: null, source: "meta" }];
}

/**
 * The stored review plus Meta's answer, once there is one.
 *
 * Meta's problems BLOCK — it is the second gate. They carry the route's own
 * sentences and no step, because Meta names a field, not a screen.
 */
export function withMetaCheck(review: LaunchReview, check: MetaLaunchCheck | null): LaunchReview {
  if (!check) return review;
  const blockers = [...review.blockers];
  const warnings = [...review.warnings];
  if (!check.ready && !check.alreadyLaunched && check.blockers?.length) {
    for (const finding of check.blockers) {
      blockers.push({ area: finding.area, title: finding.field, detail: finding.problem, why: finding.why, fromMeta: true });
    }
  } else if (!check.ready && !check.alreadyLaunched) {
    const problems = check.problems?.length ? check.problems : [check.message ?? "Meta would not create this."];
    for (const problem of problems) {
      blockers.push({ area: "meta", title: "Meta would refuse this", detail: problem });
    }
  }
  for (const warning of check.warnings ?? []) {
    warnings.push({ area: "meta", title: "From Meta's check", detail: warning });
  }
  return { blockers, warnings };
}

export type LaunchReadinessState = "launched" | "launching" | "not_ready" | "ready";

export interface LaunchReadiness {
  state: LaunchReadinessState;
  label: string;
  tone: "success" | "danger" | "warning" | "neutral";
  explanation: string;
  /** The ONE thing the Launch button reads. */
  canLaunch: boolean;
  /** Why it cannot be pressed, for the button's title. Null when it can. */
  disabledReason: string | null;
}

export function launchReadiness(input: {
  review: LaunchReview;
  check: MetaLaunchCheck | null;
  /**
   * THE REAL LAUNCH STATE (`metaLaunchState`), never inferred from a request
   * having been accepted. `launching` is "accepted and running"; only
   * `launched` — campaign + ad set + ad recorded — is a result.
   */
  launch: "not_launched" | "launching" | "launched" | "failed";
}): LaunchReadiness {
  if (input.launch === "launched" || input.check?.alreadyLaunched) {
    return {
      state: "launched",
      label: "Launched",
      tone: "success",
      explanation:
        "The campaign, its ad set and its ad all exist on your Meta account, paused. Launching again would create a second campaign on the same budget.",
      canLaunch: false,
      disabledReason: "Already launched.",
    };
  }
  if (input.launch === "launching") {
    return {
      state: "launching",
      label: "Launching…",
      // NOT SUCCESS. Accepted is not launched — the result arrives when every
      // step has finished, or when one fails.
      tone: "neutral",
      explanation:
        "Request accepted. AutoAds AI is creating the campaign, ad set and ad on Meta, all paused — this is not a result yet. It updates here when every step has finished, or names the step that failed.",
      canLaunch: false,
      disabledReason: "A launch is already running.",
    };
  }
  const blocking = input.review.blockers.length;
  if (blocking > 0) {
    return {
      state: "not_ready",
      label: "Not ready to launch",
      tone: "danger",
      explanation: `${blocking} thing${blocking === 1 ? "" : "s"} must be fixed before this campaign can launch. Each one below links to the step that fixes it.`,
      canLaunch: false,
      disabledReason: "Fix the blocking items first.",
    };
  }
  return {
    state: "ready",
    label: "Ready to launch",
    tone: "success",
    explanation: input.check?.ready
      ? "Nothing blocking, and Meta accepted the request in a validation pass. Launching creates the campaign, ad set and ad paused — Meta reviews the ad after it is submitted."
      : "Nothing blocking. Launching creates the campaign, ad set and ad paused, and Meta validates each one as it is created — Validate with Meta first if you want its answer now. Meta reviews the ad after it is submitted.",
    canLaunch: true,
    disabledReason: null,
  };
}
