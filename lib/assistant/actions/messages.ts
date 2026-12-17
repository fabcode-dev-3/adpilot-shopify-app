// ─────────────────────────────────────────────────────────────────────────────
// GUIDED-ACTION WORDING AND OUTCOMES — the pure, client-importable half.
//
// The server (`flow.ts`) writes every action message from these constants, and
// the drawer classifies what it received with the same constants, so the two can
// never disagree about which message is a success, a failure, an interrupted
// action or a proposal that went out of date. No I/O, no `node:*` import:
// `flow.ts` hashes with `node:crypto`, so the client must never import it for a
// value — only for types.
// ─────────────────────────────────────────────────────────────────────────────

/** The result code of a crash-recovered proposal. */
export const INTERRUPTED_CODE = "interrupted";

export const INTERRUPTED_MESSAGE =
  "This change was interrupted before AutoAds AI recorded a result, so AutoAds AI can't say whether Meta received it. " +
  "It will not be retried. Check the campaign's stats page for its current state before asking again.";

/** Prefixes of the result message posted after a confirmation. */
export const DONE_PREFIX = "Done. ";
export const NOT_DONE_PREFIX = "Not done. ";

/** The last paragraph of every proposal summary. The card shows its own confirmation line instead. */
export const PROPOSAL_FOOTER = "Nothing has been changed yet. Confirm to send this to Meta, or cancel.";

export const CANCELLED_MESSAGE = "Cancelled. Nothing was sent to Meta.";
export const EXPIRED_MESSAGE =
  "This proposal expired before it was confirmed. Nothing was sent to Meta — ask again for a fresh proposal.";
export const STALE_PREFIX = "This proposal is out of date, so nothing was sent to Meta.";

// ── what a proposal came to ─────────────────────────────────────────────────

export type ProposalOutcome =
  | "awaiting"
  | "running"
  | "done"
  | "done_unverified"
  | "not_done"
  | "interrupted"
  | "outdated"
  | "expired"
  | "cancelled"
  | "replaced";

type Status = "proposed" | "executing" | "executed" | "failed" | "cancelled" | "expired" | "stale" | "superseded";

/** One outcome per proposal, derived from its stored status and result. The drawer renders this, never re-decides it. */
export function proposalOutcome(
  status: Status,
  result: { ok: boolean; code?: string | null; verified?: boolean | null } | null,
): ProposalOutcome {
  switch (status) {
    case "proposed":
      return "awaiting";
    case "executing":
      return "running";
    case "executed":
      return result?.verified === false ? "done_unverified" : "done";
    case "failed":
      return result?.code === INTERRUPTED_CODE ? "interrupted" : "not_done";
    case "stale":
      return "outdated";
    case "expired":
      return "expired";
    case "cancelled":
      return "cancelled";
    case "superseded":
      return "replaced";
  }
}

// ── what an `action` message is ─────────────────────────────────────────────

export type ActionMessageKind =
  /** Presents a proposal awaiting a decision. */
  | "proposal"
  /** The action ran and Meta confirmed it. */
  | "result_success"
  /** The action ran, or was attempted, and did not go through. */
  | "result_failure"
  /** Interrupted mid-action — the outcome is unknown. */
  | "result_unknown"
  /** Closed without running: cancelled, expired or out of date. Nothing was sent. */
  | "result_closed"
  /** An action was asked for and refused before any proposal existed. */
  | "refusal";

export function classifyActionMessage(content: string, presentsProposal: boolean): ActionMessageKind {
  if (presentsProposal) return "proposal";
  if (content.startsWith(DONE_PREFIX)) return "result_success";
  if (content.startsWith(NOT_DONE_PREFIX)) {
    return content.includes(INTERRUPTED_MESSAGE) ? "result_unknown" : "result_failure";
  }
  if (content === CANCELLED_MESSAGE || content === EXPIRED_MESSAGE || content.startsWith(STALE_PREFIX)) {
    return "result_closed";
  }
  return "refusal";
}
