import type { PolicyStatus } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT A RELAUNCH WOULD SEND, AS COUNTS A MERCHANT CAN CHECK. **PURE.**
//
// ── WHY THIS IS COUNTS AND NOT A REASSURANCE ──
//
// A relaunch creates a brand-new campaign on a real budget, and the copy it
// sends is whatever is approved AT THAT MOMENT — not what the deleted campaign
// carried. So the one thing the confirmation has to answer is "what, exactly,
// is going out this time", and the honest form of that answer is numbers: 15
// headlines, 4 descriptions, 3 of 5 sitelinks approved.
//
// ── APPROVED AND UNAPPROVED ARE COUNTED SEPARATELY, ALWAYS ──
//
// `listApprovedAdAssets` is what the launch reads, so an unapproved sitelink is
// simply not sent. Showing only the approved count would make that invisible:
// a merchant who generated five sitelinks and approved three would read "3
// sitelinks" and never learn the other two were dropped. Both numbers are here,
// and the row says `Needs approval` when they differ — which is a STATEMENT,
// not a blocker. Extensions are optional to Google and refusing a relaunch over
// one would be this app inventing a requirement.
//
// ── NOTHING HERE DECIDES ANYTHING ──
//
// No gate, no availability, no "ready". The launch readiness verdict is
// `reviewLaunch`'s and the relaunch gate is `canRelaunch`'s; this is a
// description of stored state, and a second opinion living next to the real one
// is how the two come to disagree.
// ─────────────────────────────────────────────────────────────────────────────

export interface ApprovalCounts {
  headlineCount: number;
  descriptionCount: number;
  /** Whether the copy passes Google's own asset rules. From `isSendable`. */
  copySendable: boolean;
  sitelinksApproved: number;
  sitelinksTotal: number;
  calloutsApproved: number;
  calloutsTotal: number;
  snippetsApproved: number;
  snippetsTotal: number;
  policyStatus: PolicyStatus;
}

export type ApprovalTone =
  /** Everything of this kind is approved and would be sent. */
  | "ok"
  /** Some exist and are not approved, so they would be left out. */
  | "needs_approval"
  /** There are none at all. Never an error — extensions are optional. */
  | "absent";

export interface ApprovalRow {
  label: string;
  value: string;
  tone: ApprovalTone;
  /** One sentence of context. Always rendered, never a tooltip. */
  note: string;
}

/** Google's required RSA minimums, restated here only to phrase the counts. */
const TARGET_HEADLINES = 15;
const TARGET_DESCRIPTIONS = 4;

export function buildApprovalSummary(counts: ApprovalCounts): ApprovalRow[] {
  const rows: ApprovalRow[] = [];

  rows.push({
    label: "Headlines",
    value: `${counts.headlineCount}/${TARGET_HEADLINES} headlines`,
    // A headline has no approval flag — it is saved or it is not — so the
    // question for copy is whether Google would accept it, which is what
    // `copySendable` answers. Reporting it as "approved" would invent a state.
    tone: counts.headlineCount === 0 ? "absent" : counts.copySendable ? "ok" : "needs_approval",
    note:
      counts.headlineCount === 0
        ? "No headlines are saved, so there is nothing to send."
        : counts.copySendable
          ? "Saved and within Google's character limits."
          : "The saved copy does not yet pass Google's asset rules.",
  });

  rows.push({
    label: "Descriptions",
    value: `${counts.descriptionCount}/${TARGET_DESCRIPTIONS} descriptions`,
    tone:
      counts.descriptionCount === 0 ? "absent" : counts.copySendable ? "ok" : "needs_approval",
    note:
      counts.descriptionCount === 0
        ? "No descriptions are saved, so there is nothing to send."
        : "These are sent with every ad group in this build.",
  });

  rows.push(
    assetRow("Sitelinks", counts.sitelinksApproved, counts.sitelinksTotal),
    assetRow("Callouts", counts.calloutsApproved, counts.calloutsTotal),
    assetRow("Structured snippets", counts.snippetsApproved, counts.snippetsTotal),
  );

  rows.push({
    label: "Policy review",
    value: POLICY_VALUE[counts.policyStatus],
    // `unknown` and `pending` are NOT failures and do not read as ones — a
    // copy set nobody has reviewed blocks nothing, per the project's own "a
    // failed read is never a finding" rule applied to our own checks.
    tone:
      counts.policyStatus === "needs_revision" || counts.policyStatus === "manual_review"
        ? "needs_approval"
        : "ok",
    note: POLICY_NOTE[counts.policyStatus],
  });

  return rows;
}

function assetRow(label: string, approved: number, total: number): ApprovalRow {
  const unapproved = Math.max(total - approved, 0);
  const noun = label.toLowerCase();

  if (total === 0) {
    return {
      label,
      value: `No ${noun}`,
      tone: "absent",
      note: `This build has no ${noun}. They are optional — the campaign launches without them.`,
    };
  }

  if (unapproved === 0) {
    return {
      label,
      value: `${approved} ${approved === 1 ? singular(noun) : noun} approved`,
      tone: "ok",
      note: "All approved, so all of them are sent with the new campaign.",
    };
  }

  return {
    label,
    value: `${approved} of ${total} ${noun} approved`,
    tone: "needs_approval",
    note:
      `${unapproved} ${unapproved === 1 ? "is" : "are"} not approved and ${unapproved === 1 ? "is" : "are"} ` +
      "NOT sent. Approve them in Ad copy first if you want them on the new campaign.",
  };
}

function singular(noun: string): string {
  return noun.endsWith("s") ? noun.slice(0, -1) : noun;
}

const POLICY_VALUE: Record<PolicyStatus, string> = {
  passed: "Passed",
  needs_revision: "Issues found",
  manual_review: "Needs a human look",
  pending: "Review in progress",
  unknown: "Not reviewed",
};

const POLICY_NOTE: Record<PolicyStatus, string> = {
  passed: "This copy went through the policy review and nothing was flagged.",
  needs_revision:
    "The policy review flagged something in this copy. It does not block the relaunch — " +
    "Google makes its own decision — but it is worth reading first.",
  manual_review:
    "The policy review could not settle this copy on its own and asked for a human to read " +
    "it. It blocks nothing here.",
  pending: "A policy review is running. Nothing waits on it — the relaunch can go ahead.",
  unknown:
    "This copy has not been through a policy review. That blocks nothing; it just means " +
    "nothing has been checked.",
};

/**
 * Is anything approvable still waiting on a decision?
 *
 * DRIVES A LABEL, NOT A GATE. The confirm button stays enabled: an unapproved
 * extension is a choice the merchant already made by not approving it, and
 * refusing to relaunch over one would hold a campaign hostage to an optional
 * asset. What it earns is a visible `Needs approval` and a way straight to the
 * screen that clears it.
 */
export function needsApproval(counts: ApprovalCounts): boolean {
  return (
    counts.sitelinksApproved < counts.sitelinksTotal ||
    counts.calloutsApproved < counts.calloutsTotal ||
    counts.snippetsApproved < counts.snippetsTotal
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// THE STATE OF A RELAUNCH, AND WHAT EACH ONE MEANS.
// ─────────────────────────────────────────────────────────────────────────────

export type RelaunchState =
  /** Google says the campaign is gone. The only state that can relaunch. */
  | "deleted"
  /** Google says it is still there. Relaunching would double-spend. */
  | "live"
  /** Nobody has asked Google since it was launched, or the read failed. */
  | "unverified"
  /** Submitted, waiting on the worker. */
  | "relaunching"
  /** A new campaign has been recorded. */
  | "relaunched"
  /** The last attempt failed and nothing was replaced. */
  | "failed";

export interface RelaunchStateView {
  label: string;
  blurb: string;
}

export const RELAUNCH_STATE_VIEW: Record<RelaunchState, RelaunchStateView> = {
  deleted: {
    label: "Campaign deleted",
    blurb:
      "This campaign no longer exists in Google Ads, so nothing is spending. Relaunching " +
      "creates a NEW campaign from the keywords and ad copy approved right now — the deleted " +
      "one cannot be restored, by this app or in Google Ads.",
  },
  live: {
    label: "Still running",
    blurb:
      "Google Ads still has this campaign. Relaunching would leave two campaigns spending the " +
      "same budget, so it is not offered until the campaign is actually gone.",
  },
  unverified: {
    label: "Not confirmed",
    blurb:
      "Nothing has been read back from Google since this campaign was launched, so whether it " +
      "still exists is unknown. Refresh the status first — a campaign that could not be read " +
      "has not been assumed to be gone.",
  },
  relaunching: {
    label: "Relaunching…",
    blurb:
      "The replacement campaign has been submitted and is being created in the background. It " +
      "will be created PAUSED, so nothing spends until you resume it.",
  },
  relaunched: {
    label: "Relaunched",
    blurb:
      "A new campaign has been created on the account and this build now points at it. It is " +
      "PAUSED — nothing is spending until you resume it in Google Ads.",
  },
  failed: {
    label: "Relaunch failed",
    blurb:
      "The last attempt did not create a campaign. Nothing was changed: this build still " +
      "points at the campaign it did before, and nothing is spending.",
  },
};

/**
 * Which state a relaunch is in, from stored facts only.
 *
 * `verifiedDeleted` comes from `Campaign.localStatus === "removed"`, which the
 * reconcile route writes ONLY from a completed Google read. So "offer the
 * relaunch" traces back to Google having actually answered, never to a guess —
 * and the POST re-reads Google before creating anything regardless.
 */
export function relaunchState(input: {
  verifiedDeleted: boolean;
  statusConfirmedAt: string | Date | null;
  awaitingWorker: boolean;
  /** The recorded id has changed since this session submitted. */
  replaced: boolean;
  lastErrorCode: string | null;
}): RelaunchState {
  if (input.replaced) return "relaunched";
  if (input.awaitingWorker) return "relaunching";
  if (input.verifiedDeleted) return "deleted";
  if (input.lastErrorCode) return "failed";
  if (!input.statusConfirmedAt) return "unverified";
  return "live";
}
