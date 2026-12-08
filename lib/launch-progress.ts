// PURE: the steps of a launch and where each one is, for the progress view.
//
// It only RESTATES what the launch state already says (stored rows, never a guess
// from the request having been accepted): a step is done only when its object
// exists, active when it is next, failed when the launch says that is where it
// stopped, and "waiting" while no worker has claimed the job. Nothing here
// invents progress — a step with no evidence is pending.

export type StepStatus = "done" | "active" | "failed" | "pending" | "waiting";

export interface ProgressStep {
  key: string;
  label: string;
  status: StepStatus;
  /** One short line for what this step is, or what went wrong. */
  detail: string | null;
}

export interface MetaProgressInput {
  state: "not_launched" | "launching" | "launched" | "failed";
  created: readonly ("campaign" | "ad_set" | "ad")[];
  failedStep: "campaign" | "ad_set" | "ad" | null;
  /** Accepted, and no worker has claimed it after the grace period. */
  workerStalled?: boolean;
  failureMessage?: string | null;
}

const META_STEPS = [
  { key: "campaign", label: "Create the campaign", what: "Paused, with its budget and objective." },
  { key: "ad_set", label: "Create the ad set", what: "Audience, placements and schedule." },
  { key: "ad", label: "Create the ad", what: "Your image and text, as a paused ad." },
] as const;

/** Worker pickup, then the three creates in the order Meta needs them. */
export function metaLaunchProgress(input: MetaProgressInput): ProgressStep[] {
  const has = (key: string) => (input.created as readonly string[]).includes(key);
  const everythingDone = input.state === "launched";
  // A worker has clearly run if anything was created or a step failed.
  const workerRan = everythingDone || input.created.length > 0 || input.state === "failed";

  const steps: ProgressStep[] = [
    {
      key: "worker",
      label: "A worker picks the launch up",
      status: workerRan ? "done" : input.workerStalled ? "waiting" : input.state === "launching" ? "active" : "pending",
      detail: !workerRan && input.workerStalled ? "Nothing has picked it up. The background worker is not running." : null,
    },
  ];

  let reachedActive = false;
  for (const step of META_STEPS) {
    let status: StepStatus;
    let detail: string | null = step.what;
    if (everythingDone || has(step.key)) {
      status = "done";
    } else if (input.state === "failed" && input.failedStep === step.key) {
      status = "failed";
      detail = input.failureMessage ?? step.what;
    } else if (input.state === "launching" && workerRan && !reachedActive) {
      status = "active";
      reachedActive = true;
    } else {
      status = "pending";
    }
    steps.push({ key: step.key, label: step.label, status, detail });
  }
  return steps;
}

export interface GoogleProgressInput {
  state: "ready" | "needs_attention" | "submitted" | "launched" | "failed";
  workerStalled?: boolean;
  lastErrorCode?: string | null;
}

/**
 * A Google launch is ONE atomic request, so there are no per-object checkpoints to
 * show: submitted, picked up, created. Claiming more granularity than the system
 * records would be inventing progress.
 */
export function googleLaunchProgress(input: GoogleProgressInput): ProgressStep[] {
  const launched = input.state === "launched";
  const failed = input.state === "failed";
  const submitted = input.state === "submitted";
  return [
    {
      key: "submitted",
      label: "Launch submitted",
      status: launched || failed || submitted ? "done" : "pending",
      detail: null,
    },
    {
      key: "worker",
      label: "A worker picks the launch up",
      status: launched || failed ? "done" : submitted ? (input.workerStalled ? "waiting" : "active") : "pending",
      detail: submitted && input.workerStalled ? "Nothing has picked it up. The background worker is not running." : null,
    },
    {
      key: "campaign",
      label: "Google creates the campaign (paused)",
      status: launched ? "done" : failed ? "failed" : "pending",
      detail: failed
        ? "Google did not create it, so nothing exists on the account."
        : "Created in one request: the campaign, its ad groups, keywords and ads together, or nothing at all.",
    },
  ];
}
