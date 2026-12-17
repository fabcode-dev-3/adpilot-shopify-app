// PURE: turns the text of an error message into "what to do next".
//
// The server's messages are already written for people, but several still carry
// internal vocabulary (a provider code, a numbered Meta error, "reconnect" with no
// way to do it from where you are). This reads the TEXT, never a platform payload,
// and adds one plain sentence and, where there is a real place to go, a link.
//
// It only ever ADDS a next step beneath the original message. It never rewrites or
// hides what the server said, so nothing is lost if a pattern is wrong; an
// unrecognised message gets no extra step rather than a guessed one.

export interface NextStep {
  /** One plain sentence: what this means and what to do. */
  hint: string;
  /** A place to go, when there is one. `path` is relative to the workspace. */
  action?: { label: string; workspacePath: string };
}

interface Rule {
  test: RegExp;
  step: NextStep;
}

// Ordered: the first match wins, so the more specific patterns come first.
const RULES: Rule[] = [
  {
    test: /deleted_client|oauth client was deleted/i,
    step: {
      hint:
        "Google's app credentials for this AutoAds AI installation are no longer valid. " +
        "This is a setup problem on the server, not something wrong with your account — ask whoever runs this AutoAds AI to update the Google OAuth client, then reconnect.",
    },
  },
  {
    test: /unauthorized_client|older google app configuration/i,
    step: {
      hint: "This connection was made before the Google app configuration changed. Reconnect it once and it will work again.",
      action: { label: "Reconnect Google Ads", workspacePath: "/settings#google-ads" },
    },
  },
  {
    test: /1487194|#200|permission error|restricted to certain account types|page relationship|different business/i,
    step: {
      hint:
        "Meta will not let this ad account run ads from this Page. Open your Meta connection and choose a Page that belongs to (or is shared with) the same business as the ad account.",
      action: { label: "Open Meta connection", workspacePath: "/connections/meta" },
    },
  },
  {
    test: /invalid_grant|no longer authorized|permission was withdrawn|google rejected this connection/i,
    step: {
      hint: "Google no longer accepts this connection — the permission was withdrawn or expired. Reconnect to continue.",
      action: { label: "Reconnect Google Ads", workspacePath: "/settings#google-ads" },
    },
  },
  {
    test: /meta[^.]*(reconnect|expired|token)|(reconnect|expired|token)[^.]*meta/i,
    step: {
      hint: "Meta no longer accepts this connection. Reconnect it from Settings.",
      action: { label: "Reconnect Meta", workspacePath: "/settings#meta-ads" },
    },
  },
  {
    test: /cost ceiling|daily (ai )?allowance|spending (limit|ceiling)|usage allowance/i,
    step: { hint: "You have reached this business's AI usage limit for now. It resets daily — try again later, or ask an admin to raise it." },
  },
  {
    test: /rate limit|too many requests|slow down/i,
    step: { hint: "That was too many requests in a short time. Wait a minute and try again." },
  },
  {
    test: /not configured/i,
    step: { hint: "This feature is not switched on for this installation. Ask whoever runs this AutoAds AI to configure it." },
  },
  {
    test: /worker/i,
    step: { hint: "Background jobs are not being picked up. Ask whoever runs this AutoAds AI to check that the worker is running." },
  },
];

/** The next step for a message, or null when nothing here is recognised. */
export function friendlyNextStep(message: string | null | undefined): NextStep | null {
  const text = (message ?? "").trim();
  if (!text) return null;
  for (const rule of RULES) {
    if (rule.test.test(text)) return rule.step;
  }
  return null;
}

/**
 * True when a pathname is inside the embedded app. Phase 3 (S3): pages live under
 * `/app` and the workspace is the session's, so there is no id in the path to read.
 * Replaces the SaaS `workspaceIdFromPath`.
 */
export function isAppPath(pathname: string): boolean {
  return /^\/app(?:\/|$)/.test(pathname);
}

/** The link for a step's action on a given page, or null outside the embedded app. */
export function nextStepHref(step: NextStep, pathname: string): string | null {
  if (!step.action) return null;
  return isAppPath(pathname) ? `/app${step.action.workspacePath}` : null;
}
