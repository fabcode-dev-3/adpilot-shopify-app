import { describeMetaFailureCode } from "./error-details";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT A META LAUNCH IS, RIGHT NOW. **PURE — stored facts in, one state out.**
//
// ── THE DEFECT THIS REPLACES ──
//
// Every Meta page computed `launched = Boolean(campaignRow) || stage === "launched"`.
// A campaign row is the launch's FIRST checkpoint (D45), so a launch that
// created the campaign and then failed at the ad set read as "This ad has been
// launched" everywhere — while the pipeline itself said the attempt failed.
//
// ── THE RULE ──
//
//   launched     the AD row exists — the last of the three creates, and the
//                ad cannot exist without its ad set and campaign. Nothing less.
//   launching    a launch was accepted and has not reached an outcome yet.
//   failed       the last attempt failed. Any objects it did create are listed,
//                so the screen never claims the whole campaign exists.
//   not_launched nothing has been attempted.
//
// A campaign row with no ad and no failure recorded (a run cut off mid-way) is
// `failed` too — incomplete is not launched, and the retry resumes it.
// ─────────────────────────────────────────────────────────────────────────────

export type MetaLaunchStep = "campaign" | "ad_set" | "ad";

export type MetaLaunchStateKind = "not_launched" | "launching" | "launched" | "failed";

export interface MetaLaunchState {
  state: MetaLaunchStateKind;
  /** The Meta objects that exist, in creation order. Never claims one it has not got. */
  created: MetaLaunchStep[];
  /** The step that failed, when known. */
  failedStep: MetaLaunchStep | null;
  /** The stored classified code — never Meta's own text. */
  failureCode: string | null;
  /** OUR sentence for it. */
  failureMessage: string | null;
  /** True when a retry would RESUME (reuse what exists) rather than start over. */
  resumable: boolean;
}

export const STEP_LABEL: Readonly<Record<MetaLaunchStep, string>> = {
  campaign: "the campaign",
  ad_set: "the ad set",
  ad: "the ad",
};

export function metaLaunchState(input: {
  stage: string;
  hasCampaign: boolean;
  hasAdSet: boolean;
  hasAd: boolean;
  lastErrorCode: string | null;
  /** The step of the most recent FAILED change-log row, when there is one. */
  failedStep: MetaLaunchStep | null;
  /** The launch job's claim row: `queued` (no row yet) | `claimed` | `failed` | `succeeded` | null. */
  jobStatus: string | null;
}): MetaLaunchState {
  const created: MetaLaunchStep[] = [];
  if (input.hasCampaign) created.push("campaign");
  if (input.hasAdSet) created.push("ad_set");
  if (input.hasAd) created.push("ad");

  const base = { created, resumable: input.hasCampaign && !input.hasAd };

  // LAUNCHED MEANS ALL THREE EXIST. The ad is the last create and cannot exist
  // without the other two, so its row is the whole claim.
  if (input.hasAd) {
    return { ...base, state: "launched", failedStep: null, failureCode: null, failureMessage: null, resumable: false };
  }

  // IN FLIGHT: accepted and not yet at an outcome. A failed claim row wins over
  // a stale `launch_pending` stage — the worker finished, even if the stage
  // write raced it.
  if (input.stage === "launch_pending" && input.jobStatus !== "failed") {
    return { ...base, state: "launching", failedStep: null, failureCode: null, failureMessage: null };
  }

  if (input.stage === "launch_failed" || input.hasCampaign || input.jobStatus === "failed") {
    const code = input.lastErrorCode ?? null;
    const step = input.failedStep ?? nextStep(created);
    return {
      ...base,
      state: "failed",
      failedStep: step,
      failureCode: code,
      failureMessage: describeFailure(code, step, created),
    };
  }

  return { ...base, state: "not_launched", failedStep: null, failureCode: null, failureMessage: null };
}

/** The step after the last one that exists — where an interrupted run stopped. */
function nextStep(created: readonly MetaLaunchStep[]): MetaLaunchStep {
  if (!created.includes("campaign")) return "campaign";
  if (!created.includes("ad_set")) return "ad_set";
  return "ad";
}

function describeFailure(
  code: string | null,
  step: MetaLaunchStep,
  created: readonly MetaLaunchStep[],
): string {
  const reason = describeMetaFailureCode(code);
  const where = `It stopped at ${STEP_LABEL[step]}.`;
  const what =
    created.length === 0
      ? "Nothing was created on Meta."
      : `Already on Meta, paused: ${created.map((s) => STEP_LABEL[s]).join(" and ")} — launching again reuses ${created.length === 1 ? "it" : "them"} and creates only what is missing.`;
  return `${reason} ${where} ${what}`;
}
