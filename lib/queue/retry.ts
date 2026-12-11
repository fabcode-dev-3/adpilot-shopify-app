import type { ConnectionErrorCode } from "../domain/vocabulary";
import type { JobType } from "./job-types";

// ─────────────────────────────────────────────────────────────────────────────
// RETRY AND BACKOFF, AND — MORE IMPORTANTLY — WHAT MUST NOT BE RETRIED.
//
// The interesting half of a retry policy is the terminal set. A revoked refresh
// token does not become valid by being asked again: retrying it means N
// pointless calls to Google per job, per Workspace, per cron run, against an
// APP-LEVEL developer-token allowance (register item V1) that every other
// Workspace shares. That is how one Workspace's dead credential becomes every
// Workspace's rate limit — the exact failure isolation §3.6.1 requires us to
// prevent.
//
// SO TERMINAL IS ITS OWN JUDGEMENT, not `classified.requiresReconnect` reused.
// The two nearly coincide and mean different things: `requiresReconnect`
// answers "should the merchant reconnect", this answers "will asking again
// help". `service_disabled` separates them — the merchant should do nothing
// (it is OUR Cloud project that is misconfigured) and retrying will not fix it.
//
// FULL JITTER, and the jitter is INJECTABLE. Every worker retrying a shared
// third-party outage at the same exponential instants is a self-inflicted
// thundering herd; jitter is the standard answer. It is a parameter rather than
// a `Math.random()` call inside the function so the curve can be tested at both
// extremes — a randomised delay tested only at its mean is a delay nobody has
// actually checked the bounds of.
// ─────────────────────────────────────────────────────────────────────────────

/** Why a job attempt failed, in terms this module can decide on. */
export type FailureKind =
  /** A classified platform error. Carries the code. */
  | { kind: "platform"; code: ConnectionErrorCode }
  /** Our own per-workspace limiter said not yet. Carries when to come back. */
  | { kind: "rate_limited_locally"; retryAfterMs: number }
  /** The Workspace is gone, restored, or otherwise not eligible. */
  | { kind: "not_authorized" }
  /** A per-workspace daily or monthly cost ceiling would be breached. */
  | { kind: "cost_ceiling" }
  /** Another worker holds the claim. */
  | { kind: "claim_held" }
  /**
   * A THIRD-PARTY provider was unreachable, busy or unreadable — Anthropic,
   * Replicate. Step 6d.
   *
   * A SEPARATE KIND FROM `internal`, and the distinction earns a union member:
   * `internal` is documented as "a bug in our own handler", so reporting a
   * provider outage that way sends whoever reads the row hunting a defect that
   * is not there. It is retryable — but the CALLER decides whether a failure is
   * even handed over as this kind: a refused generation is `not_authorized` and
   * a breached ceiling is `cost_ceiling`, because retrying either spends a
   * merchant's allowance to be told the same thing twice.
   */
  | { kind: "provider_unavailable" }
  /** Anything else — a bug in our own handler, a database blip. */
  | { kind: "internal" };

/**
 * EVERY platform error code, classified. An EXHAUSTIVE `Record`, deliberately.
 *
 * `Record<ConnectionErrorCode, …>` means adding a value to
 * `CONNECTION_ERROR_CODE_VALUES` without deciding whether it is worth retrying
 * BREAKS THE BUILD. A `Set` of the terminal ones plus "everything else
 * retries" would compile perfectly and silently give the new code the retrying
 * default, which is the wrong default for a credential failure — three
 * pointless calls per job, per Workspace, per cron run, against an app-level
 * allowance every other Workspace shares.
 *
 * Each classification has a reason, because terminal means the work stops:
 *   invalid_grant        the refresh token is revoked or expired — gone for good
 *   insufficient_scope   the grant is narrower than the call needs — needs consent
 *   unauthenticated      the credential was rejected — reconnect, not retry
 *   permission_denied    the account does not permit this — reconnect or fix access
 *   account_suspended    Google suspended it — nothing we do changes that
 *   service_disabled     OUR Cloud project has the API off — an operator fixes it
 *   rate_limited         the definition of "try again later"
 *   network              transient by nature
 *   unknown              see the note on `isTerminalFailure` — retryable on purpose
 */
export const PLATFORM_FAILURE_CLASSIFICATION: Readonly<
  Record<ConnectionErrorCode, "terminal" | "retryable">
> = {
  invalid_grant: "terminal",
  insufficient_scope: "terminal",
  unauthenticated: "terminal",
  permission_denied: "terminal",
  account_suspended: "terminal",
  service_disabled: "terminal",
  rate_limited: "retryable",
  network: "retryable",
  unknown: "retryable",
  // A refused SETTING is refused again on every retry — only a change to the
  // campaign can clear it, so it is terminal and never re-sent on its own.
  invalid_request: "terminal",
  budget_too_low: "terminal",
  // The Meta app's own mode. Every retry is refused the same way until someone switches it Live.
  app_in_development: "terminal",
};

/**
 * `rate_limited`, `network` and `unknown` are the retryable codes.
 *
 * `unknown` is retryable on purpose, and it is the one worth arguing about. An
 * unclassified error is by definition one we do not understand, and the project
 * rule is that a failed read is never a finding — treating "we could not tell"
 * as "this will never work" would turn one bad response into a stopped
 * Workspace. It is bounded by the attempt count either way.
 */
export function isTerminalFailure(failure: FailureKind): boolean {
  switch (failure.kind) {
    case "platform":
      return PLATFORM_FAILURE_CLASSIFICATION[failure.code] === "terminal";
    case "not_authorized":
    case "cost_ceiling":
      // Both are refusals, not failures. A Workspace that is gone will not come
      // back, and a breached ceiling must refuse the NEW work rather than
      // re-attempt it repeatedly (§3.6.5).
      return true;
    case "rate_limited_locally":
    case "claim_held":
    case "provider_unavailable":
    case "internal":
      return false;
  }
}

export interface RetryPolicy {
  /** Total attempts, including the first. 1 means "never retried". */
  attempts: number;
  /** First backoff, doubled per attempt before jitter. */
  baseDelayMs: number;
  /** Ceiling on the pre-jitter delay, so attempt 12 is not four hours away. */
  maxDelayMs: number;
}

/**
 * Per job type, because the right answer differs by consequence of failure.
 *
 * `shop.redact` (the SaaS `workspace.hard_delete`, Phase 4) gets the most attempts:
 * it is the mechanism that makes Shopify's 30-day erasure obligation actually happen
 * (S5), and a cascade that quietly gives up leaves an uninstalled shop's data present
 * past that limit. Its credentials are already destroyed at uninstall, so the data is
 * inert, but retaining it is still a policy breach.
 */
export const RETRY_POLICIES: Readonly<Record<JobType, RetryPolicy>> = {
  "retention.sweep": { attempts: 3, baseDelayMs: 60_000, maxDelayMs: 15 * 60_000 },
  "shop.redact": { attempts: 5, baseDelayMs: 30_000, maxDelayMs: 30 * 60_000 },
  /**
   * The refresh keeper runs daily over a 14-day window, so a shop has ~14 daily chances
   * before its refresh token expires; three attempts per day is plenty.
   */
  "shopify.token_refresh": { attempts: 3, baseDelayMs: 60_000, maxDelayMs: 15 * 60_000 },
  "connection.verify": { attempts: 3, baseDelayMs: 30_000, maxDelayMs: 10 * 60_000 },
  /**
   * TWO ATTEMPTS, WHICH IS FEWER THAN ANYTHING ELSE HERE, DELIBERATELY.
   *
   * A launch creates a campaign that spends a merchant's money. The atomic
   * mutate means a failure leaves nothing behind, and the reconcile-by-name
   * read means a retry adopts rather than duplicates — but both of those are
   * safety nets, and a retry budget of five would be five chances for the one
   * failure mode they guard against (Google succeeded, our write did not) to
   * compound. One retry covers a transient network failure; beyond that a human
   * should look at it, and `launch_failed` is a resumable state.
   */
  "campaign.launch": { attempts: 2, baseDelayMs: 30_000, maxDelayMs: 2 * 60_000 },
  /**
   * FOUR ATTEMPTS — MORE THAN GOOGLE'S TWO, AND THAT IS DELIBERATE.
   *
   * Google's launch is one atomic mutate: a retry is only ever needed for a
   * transient failure, and extra attempts are extra chances for the one
   * non-atomic edge case to compound, so it gets two.
   *
   * Meta's launch is FOUR separate creates with no transaction. A failure
   * between steps is the normal failure mode, and each step reconciles by name
   * before creating — so a retry RESUMES rather than duplicating, and more
   * attempts genuinely increase the chance a merchant's ad ends up complete.
   * The safety that justifies this is the reconcile, not optimism.
   */
  "meta_campaign.launch": { attempts: 4, baseDelayMs: 30_000, maxDelayMs: 5 * 60_000 },
  /**
   * TWO ATTEMPTS, AND THE SECOND ONE COSTS MONEY — which is why there is no
   * third.
   *
   * Unlike a launch, a retried generation does not resume anything: it calls a
   * paid provider again and produces DIFFERENT output. So a retry is only
   * justified for a transient failure (the provider was busy, the network
   * dropped), and `retryDecision` classifies a cost-ceiling breach and a
   * refused request as terminal so neither is ever retried. The asset row's
   * `failed` status plus its classified code is what a merchant sees instead of
   * a silent stack of attempts against their allowance.
   */
  "creative.generate": { attempts: 2, baseDelayMs: 20_000, maxDelayMs: 2 * 60_000 },
  /**
   * THREE ATTEMPTS, because a retried sync genuinely RESUMES in the way that
   * matters. It re-walks from page one — there is no stored cursor — but every
   * page it rewrites is an upsert on `{workspaceId, shopifyProductId}`, so a
   * retry costs Admin API calls and changes nothing else. Unlike a creative
   * generation it spends no money and produces the same answer, and unlike a
   * launch it creates nothing on a merchant's account.
   */
  "shopify.product_sync": { attempts: 3, baseDelayMs: 30_000, maxDelayMs: 10 * 60_000 },
  /**
   * Same reasoning as the full sync: a retry is one idempotent read and upsert, and it
   * always reads the product's CURRENT state, so a late retry can only be fresher.
   */
  "shopify.product_refresh": { attempts: 3, baseDelayMs: 30_000, maxDelayMs: 5 * 60_000 },
};

export type RetryDecision =
  | { retry: true; delayMs: number; attempt: number }
  | { retry: false; reason: "terminal" | "attempts_exhausted" };

/**
 * Should this attempt be retried, and when.
 *
 * `attemptsMade` counts attempts already finished, so the first failure arrives
 * as 1. `jitter` is a value in [0, 1): full jitter multiplies the whole delay
 * rather than adding a fraction of it, which is what actually spreads a herd —
 * `delay * jitter`, not `delay + delay * jitter * 0.1`.
 *
 * A LOCAL RATE LIMIT IS NOT BACKED OFF EXPONENTIALLY. The limiter knows exactly
 * when the window rolls over, so the retry is scheduled for then. Doubling past
 * a known answer wastes the window.
 */
export function retryDecision(input: {
  jobType: JobType;
  failure: FailureKind;
  attemptsMade: number;
  jitter?: number;
}): RetryDecision {
  const policy = RETRY_POLICIES[input.jobType];

  if (isTerminalFailure(input.failure)) {
    return { retry: false, reason: "terminal" };
  }
  if (input.attemptsMade >= policy.attempts) {
    return { retry: false, reason: "attempts_exhausted" };
  }

  const attempt = input.attemptsMade + 1;

  if (input.failure.kind === "rate_limited_locally") {
    // Plus a second, so the retry lands after the window rather than on its
    // boundary, where a clock difference of a millisecond refuses it again.
    return { retry: true, delayMs: Math.max(0, input.failure.retryAfterMs) + 1_000, attempt };
  }

  const jitter = clampJitter(input.jitter);
  const exponential = Math.min(
    policy.baseDelayMs * 2 ** (input.attemptsMade - 1),
    policy.maxDelayMs,
  );

  // Floor at a quarter of the delay: full jitter's textbook form can return ~0,
  // and an immediate retry of a network failure is the one case where waiting
  // is definitely better than not.
  const floor = exponential / 4;
  return {
    retry: true,
    delayMs: Math.round(floor + (exponential - floor) * jitter),
    attempt,
  };
}

function clampJitter(jitter: number | undefined): number {
  if (jitter === undefined) return Math.random();
  if (!Number.isFinite(jitter)) return 0;
  return Math.min(Math.max(jitter, 0), 1);
}

/**
 * The BullMQ `attempts` value for a job type.
 *
 * Backoff itself is NOT delegated to BullMQ's built-in exponential strategy:
 * this module's decision depends on the classified failure, which BullMQ cannot
 * see. The worker calls `retryDecision` and either re-schedules with the delay
 * it returns or throws an unrecoverable error, so there is one policy rather
 * than one policy and a queue setting that disagrees with it.
 */
export function bullAttemptsFor(jobType: JobType): number {
  return RETRY_POLICIES[jobType].attempts;
}
