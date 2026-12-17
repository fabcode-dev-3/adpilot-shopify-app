// ─────────────────────────────────────────────────────────────────────────────
// WHY THE ANALYSIS STOPPED, AND WHAT THE MERCHANT CAN DO ABOUT IT. **PURE.**
//
// `POST keywords/analyze` already answers a refusal properly — a stated
// sentence, a classified `code`, and `retryable`. The keywords step was reading
// only the sentence and rendering it under "That did not work", so a daily
// spending ceiling and a dropped connection looked identical: same banner, same
// non-existent advice, no way to tell "wait until tomorrow" from "press it
// again".
//
// ── THE SERVER'S SENTENCE IS NEVER REWRITTEN ──
//
// `message` is passed through verbatim. The cost-ceiling wording in
// `lib/queue/cost.ts` already states the figure, that the request was refused
// rather than run, that no partial result was produced, that work in progress
// is unaffected, and when the ceiling resets — and it is careful to call the
// figure an estimate from a configured price list rather than a bill. Restating
// any of that here would be a second copy of a financial sentence, and the two
// would drift.
//
// What this adds is only what the server's sentence CANNOT know: that this is
// AutoAds AI's own usage limit rather than a Google Ads problem, and whether the
// batches already classified in this run survived.
//
// ── A NON-RETRYABLE REFUSAL OFFERS NO RETRY BUTTON ──
//
// `retryable: false` means an identical request gets an identical answer. A
// Retry button there is an invitation to spend the merchant's attention on a
// loop, so `canRetry` follows the server's own judgement rather than a guess
// made from the status code.
// ─────────────────────────────────────────────────────────────────────────────

/** The analyzer's own codes, plus the one this module adds for an unreadable body. */
export type AnalysisFailureCode =
  | "not_configured"
  | "rate_limited_locally"
  | "cost_ceiling"
  | "http"
  | "network"
  | "timeout"
  | "malformed_response"
  | "unknown";

export interface AnalysisFailure {
  code: AnalysisFailureCode;
  /** The server's own sentence, verbatim. Never reworded. */
  message: string;
  /** What the server said about trying again. */
  retryable: boolean;
  /** A heading that names the kind of problem rather than restating it. */
  title: string;
  /**
   * Facts the server's own sentence does not carry. Deliberately short — every
   * line here is one the message above does NOT already state.
   */
  notes: string[];
  /** Whether to offer a retry action at all. */
  canRetry: boolean;
}

const CODES: ReadonlySet<string> = new Set<AnalysisFailureCode>([
  "not_configured",
  "rate_limited_locally",
  "cost_ceiling",
  "http",
  "network",
  "timeout",
  "malformed_response",
]);

const TITLES: Record<AnalysisFailureCode, string> = {
  cost_ceiling: "Daily usage limit reached",
  not_configured: "The keyword analyzer is not set up",
  rate_limited_locally: "Too many analysis requests just now",
  http: "The AI service could not be reached",
  network: "The AI service could not be reached",
  timeout: "The AI service took too long to answer",
  malformed_response: "The AI service sent an answer this app could not read",
  unknown: "The analysis could not be completed",
};

/**
 * A refusal a merchant can act on.
 *
 * `classified` is how many keywords this run had already classified when it
 * stopped, and it decides one line: whether to say the completed batches were
 * kept. Saying it after a first-batch refusal would claim work that does not
 * exist; omitting it after four batches leaves a merchant assuming an hour of
 * classification was thrown away.
 */
export function readAnalysisFailure(input: {
  status: number;
  /** The parsed JSON body, or null when the response was not JSON at all. */
  body: unknown;
  classified?: number;
}): AnalysisFailure {
  const body = isRecord(input.body) ? input.body : null;

  const rawCode = typeof body?.code === "string" ? body.code : null;
  const code: AnalysisFailureCode =
    rawCode !== null && CODES.has(rawCode) ? (rawCode as AnalysisFailureCode) : "unknown";

  const serverMessage = typeof body?.error === "string" ? body.error.trim() : "";
  const message = serverMessage.length > 0 ? serverMessage : fallbackMessage(input.status);

  // The server's own judgement first. Inferring from the status is the fallback
  // for a crashed route that answered with no body at all, and it is the
  // conservative reading: a 5xx or a 429 may clear on its own, a 4xx will not.
  const retryable =
    typeof body?.retryable === "boolean"
      ? body.retryable
      : input.status === 429 || input.status >= 500;

  const notes: string[] = [];

  if (code === "cost_ceiling") {
    // The one fact the cost ledger's sentence cannot carry: which system
    // refused. Without it a merchant reads a spending refusal as an ad-account
    // problem and goes looking in Google Ads for something that is not there.
    notes.push(
      "This is AutoAds AI's own usage limit, not a problem with Google Ads — nothing is " +
        "wrong with your ad account, your campaign or your keywords.",
    );
  }

  const classified = Math.max(0, Math.floor(input.classified ?? 0));
  if (classified > 0) {
    notes.push(
      `The ${classified.toLocaleString("en-US")} keyword${classified === 1 ? "" : "s"} ` +
        "already classified in this run are saved. Running the analysis again continues " +
        "from where it stopped rather than starting over.",
    );
  }

  if (!retryable) {
    notes.push("Trying again right now would get the same answer.");
  }

  return {
    code,
    message,
    retryable,
    title: TITLES[code],
    notes,
    canRetry: retryable,
  };
}

/**
 * The sentence for a run that never reported `done`.
 *
 * Not a failure of the server's — the loop hit its own ceiling — so it is
 * stated separately rather than dressed up as one of the codes above.
 */
export function analysisStalledFailure(classified: number): AnalysisFailure {
  return readAnalysisFailure({
    status: 200,
    body: {
      error:
        "The analysis stopped before it finished. Nothing was lost — run it again to " +
        "continue from where it reached.",
      code: "unknown",
      retryable: true,
    },
    classified,
  });
}

function fallbackMessage(status: number): string {
  if (status === 504 || status === 502) {
    return (
      `The analysis timed out on the server (HTTP ${status}). Completed batches are ` +
      "saved — run it again to continue."
    );
  }
  return `The analysis could not be completed (HTTP ${status}).`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
