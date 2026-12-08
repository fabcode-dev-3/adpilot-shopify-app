// ─────────────────────────────────────────────────────────────────────────────
// PER-WORKSPACE DAILY AND MONTHLY COST CEILINGS (spec §3.6.5).
//
// The rate limiter bounds CALL RATE; this bounds MONEY. They are different
// controls and neither substitutes for the other: 120 Claude calls an hour is a
// reasonable rate and an unreasonable monthly bill, and one very large crawl is
// a low rate and a real cost.
//
// THE BREACH BEHAVIOUR IS SPELLED OUT BY THE SPEC AND IMPLEMENTED LITERALLY:
//   · refuse the NEW work with a clear message   → `reserve` returns a refusal
//                                                   carrying a sentence a user
//                                                   can act on
//   · never truncate or fabricate a result       → nothing here returns a
//                                                   partial anything; a refusal
//                                                   is a refusal
//   · never fail a launch already in progress    → `record` mode increments
//                                                   WITHOUT a ceiling check, so
//                                                   work that already passed the
//                                                   gate completes and its cost
//                                                   is still accounted for
//
// EVERY FIGURE BELOW IS OUR OWN CONFIGURATION, NOT A MEASURED OR PROVIDER-
// REPORTED PRICE. That distinction is the project's "two voices" rule applied
// to money: these are `assumed`, and anything shown to a user must say so.
// There is no billing integration in v1, so a spend figure derived from this
// table is an ESTIMATE FROM A CONFIGURED PRICE LIST and must never be presented
// as a bill. Presenting it as one would be exactly the "launder a guess into
// evidence" failure the rule exists to prevent.
//
// MICROS OF USD, INTEGER. Floating-point money accumulates error under `$inc`
// over thousands of increments, and a ceiling compared against a drifting float
// is a ceiling nobody can reason about. 1 USD = 1_000_000 micros.
// ─────────────────────────────────────────────────────────────────────────────

export const COST_PROVIDER_VALUES = [
  "firecrawl",
  "dataforseo",
  "anthropic",
  "replicate",
  "google_ads",
  "merchant_api",
  "s3",
  "resend",
  "meta_graph",
  "shopify_admin",
] as const;

export type CostProvider = (typeof COST_PROVIDER_VALUES)[number];

export const MICROS_PER_USD = 1_000_000;

/**
 * Configured per-unit estimates. See the header: these are assumptions.
 *
 * `google_ads` and `merchant_api` are ZERO on purpose rather than omitted —
 * their calls cost no money, and they are still METERED because the app-level
 * developer-token allowance is the scarce shared resource (register item V1).
 * A zero-cost provider with a real operation count is precisely what V1's
 * "instrument per-Workspace and total operation counts from day one" asks for.
 */
export const PROVIDER_UNIT_COST_MICROS: Readonly<Record<CostProvider, number>> = {
  firecrawl: 5_000,
  dataforseo: 3_000,
  anthropic: 20_000,
  replicate: 40_000,
  google_ads: 0,
  merchant_api: 0,
  // ZERO, like the Google entries and for the same reason: a Graph call costs
  // no money and is still METERED, because the app-level rate allowance is the
  // scarce shared resource. The operation COUNT is the point — it is what makes
  // per-Workspace Meta usage answerable, the same instrumentation register item
  // V1 asks for on the Google side.
  meta_graph: 0,
  // Shopify's Admin API costs no money either. Metered at zero for the same
  // reason `meta_graph` is: the OPERATION COUNTERS are what make per-Workspace
  // Shopify usage answerable, which is the instrumentation register item V1
  // asks for on the Google side.
  shopify_admin: 0,
  s3: 100,
  resend: 500,
};

export interface CostCeilings {
  /** `null` means NO CEILING for this window — metering still happens. */
  dailyMicros: number | null;
  monthlyMicros: number | null;
}

/**
 * The default ceiling for a Workspace: $5/day, $60/month.
 *
 * A per-Workspace override belongs on the Workspace document and arrives with
 * billing (§6 defers plans entirely). Until then every Workspace gets the same
 * ceiling, which is the correct behaviour for a product with no plans: the
 * ceiling is a blast-radius control, not a pricing tier.
 */
export const DEFAULT_COST_CEILINGS: CostCeilings = {
  dailyMicros: 5 * MICROS_PER_USD,
  monthlyMicros: 60 * MICROS_PER_USD,
};

/** The env vars that override the defaults above. */
export const DAILY_CEILING_ENV = "AI_COST_CEILING_DAILY_USD";
export const MONTHLY_CEILING_ENV = "AI_COST_CEILING_MONTHLY_USD";

/** Values that turn a window's ceiling OFF rather than setting a number. */
const DISABLED_VALUES = new Set(["off", "none", "unlimited", "disabled", "0"]);

/**
 * One configured ceiling, in micros.
 *
 * Returns `undefined` when the variable is UNSET — which is different from
 * `null`. Unset means "use the default"; `null` means "somebody deliberately
 * turned this off". Collapsing the two would make a typo in the variable name
 * silently disable a spend limit.
 *
 * `0` is read as OFF rather than as "refuse everything". A zero ceiling would
 * reject every call the app makes, which is not a configuration anyone wants,
 * and a product that bricks itself on a plausible-looking value is worse than
 * one that takes the charitable reading and says so in the log.
 */
export function parseCeilingUsd(raw: string | undefined | null): number | null | undefined {
  const value = (raw ?? "").trim().toLowerCase();
  if (value.length === 0) return undefined;
  if (DISABLED_VALUES.has(value)) return null;

  const usd = Number(value);
  if (!Number.isFinite(usd) || usd < 0) {
    // A malformed value falls back to the DEFAULT, never to "unlimited". The
    // failure mode of a typo must not be an uncapped bill.
    return undefined;
  }
  return Math.round(usd * MICROS_PER_USD);
}

/**
 * The ceilings in force, read from the environment at CALL TIME.
 *
 * ── WHY THIS IS CONFIGURABLE AT ALL ──
 *
 * $5/day is a sensible blast-radius control for a deployment and a genuine
 * obstruction on a development machine, where one afternoon of exercising ad
 * copy, extensions and the policy review legitimately exceeds it — and the
 * refusal then looks like a broken feature rather than a budget.
 *
 * ── WHAT DISABLING DOES AND DOES NOT DO ──
 *
 * It removes the GATE for that window and nothing else. Every call is still
 * metered, still costed against the configured price list, still written to the
 * `WorkspaceUsage` ledger per workspace and per provider, and still counted in
 * the application-wide row. Turning the ceiling off makes spend UNBLOCKED, not
 * UNMEASURED — the figures a later billing or observability feature needs are
 * unaffected.
 *
 * Read per call rather than frozen at import so a value changed in `.env` takes
 * effect on the next request instead of needing a rebuild.
 */
export function configuredCostCeilings(
  // A plain record rather than `NodeJS.ProcessEnv`: this reads two keys and has
  // no use for the rest, and demanding the full type would make every caller
  // (and every test) supply `NODE_ENV` to ask a question about a ceiling.
  env: Record<string, string | undefined> = process.env,
): CostCeilings {
  const daily = parseCeilingUsd(env[DAILY_CEILING_ENV]);
  const monthly = parseCeilingUsd(env[MONTHLY_CEILING_ENV]);
  return {
    dailyMicros: daily === undefined ? DEFAULT_COST_CEILINGS.dailyMicros : daily,
    monthlyMicros: monthly === undefined ? DEFAULT_COST_CEILINGS.monthlyMicros : monthly,
  };
}

export type CostScope = "day" | "month";

/**
 * Period labels are UTC, and that is a decision rather than a default.
 *
 * The alternative is the Workspace's own `timeZone` — but that value is CACHED
 * FROM GOOGLE (§3.5.2 lists it as display-only config), so a ceiling keyed on
 * it would move when an account is reconnected, would differ between a
 * connected and an unconnected Workspace, and would be undefined for a
 * Workspace with no connection at all. A ceiling whose window depends on
 * platform-authored data is a ceiling that can be shifted by reconnecting.
 */
export function dayPeriod(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export function monthPeriod(now: Date): string {
  return now.toISOString().slice(0, 7);
}

export function periodFor(scope: CostScope, now: Date): string {
  return scope === "day" ? dayPeriod(now) : monthPeriod(now);
}

export function ceilingFor(scope: CostScope, ceilings: CostCeilings): number | null {
  return scope === "day" ? ceilings.dailyMicros : ceilings.monthlyMicros;
}

/** Cost of `units` calls to a provider, in micros. */
export function estimateCostMicros(provider: CostProvider, units = 1): number {
  if (!Number.isFinite(units) || units < 0) {
    throw new RangeError("Cost units must be a non-negative finite number.");
  }
  return Math.round(PROVIDER_UNIT_COST_MICROS[provider] * units);
}

// ── the ledger port ─────────────────────────────────────────────────────────

export interface LedgerIncrementInput {
  /** `null` means the APPLICATION-WIDE row (register item V1's total). */
  workspaceId: string | null;
  scope: CostScope;
  period: string;
  provider: CostProvider;
  costMicros: number;
  operations: number;
  /** When present, the increment is refused if it would exceed this. */
  ceilingMicros: number | null;
}

export type LedgerIncrementResult =
  | { ok: true; totalMicros: number }
  | { ok: false; code: "ceiling_reached"; totalMicros: number };

export interface CostLedger {
  /**
   * Add to a period's total, ATOMICALLY, refusing if `ceilingMicros` would be
   * exceeded.
   *
   * The conditional increment must be one operation. A read-then-write lets two
   * concurrent jobs both see room and both spend — the same race the OAuth
   * nonce and the job claim avoid, and the one that costs actual money.
   */
  increment(input: LedgerIncrementInput): Promise<LedgerIncrementResult>;
}

export type CostVerdict =
  | {
      allowed: true;
      costMicros: number;
      dayTotalMicros: number;
      monthTotalMicros: number;
    }
  | {
      allowed: false;
      scope: CostScope;
      costMicros: number;
      ceilingMicros: number;
      totalMicros: number;
      message: string;
    };

export interface ReserveCostInput {
  workspaceId: string;
  provider: CostProvider;
  units?: number;
  ceilings?: CostCeilings;
  now?: Date;
  /**
   * `"reserve"` checks the ceilings and refuses new work on breach.
   * `"record"` accounts for work ALREADY IN PROGRESS and never refuses — the
   * literal implementation of "never fail a launch already in progress".
   */
  mode?: "reserve" | "record";
}

/**
 * Account for a third-party call against a Workspace's ceilings.
 *
 * DAY FIRST, THEN MONTH, WITH A ROLLBACK. Two ceilings mean two conditional
 * increments, and the second can fail after the first succeeded — which would
 * charge a Workspace for work that was then refused, and, repeated, would
 * exhaust a daily ceiling entirely with refusals. So a monthly refusal releases
 * the daily reservation. This is the one place in this project that resembles a
 * transaction, and it is done with compensating increments rather than a
 * multi-document transaction, per the standing rule (`findOneAndUpdate`, never
 * a raw transaction).
 *
 * THE APPLICATION-WIDE ROW IS NEVER A GATE. It is incremented for V1's total
 * operation count and its ceiling is `null`, so one Workspace can never be
 * refused because of what the rest of the application spent — that would be a
 * cross-tenant coupling, and the failure isolation requirement forbids it.
 */
export async function reserveWorkspaceCost(
  ledger: CostLedger,
  input: ReserveCostInput,
): Promise<CostVerdict> {
  const now = input.now ?? new Date();
  const ceilings = input.ceilings ?? configuredCostCeilings();
  const costMicros = estimateCostMicros(input.provider, input.units ?? 1);
  const mode = input.mode ?? "reserve";
  const operations = Math.max(1, Math.round(input.units ?? 1));

  const dayResult = await ledger.increment({
    workspaceId: input.workspaceId,
    scope: "day",
    period: dayPeriod(now),
    provider: input.provider,
    costMicros,
    operations,
    ceilingMicros: mode === "reserve" ? ceilings.dailyMicros : null,
  });

  if (!dayResult.ok) {
    // A refusal can only come back when a ceiling was actually in force, so the
    // `?? 0` is unreachable — it exists because the type allows `null` and a
    // non-null assertion here would be a claim rather than a check.
    return refusal("day", costMicros, ceilings.dailyMicros ?? 0, dayResult.totalMicros);
  }

  const monthResult = await ledger.increment({
    workspaceId: input.workspaceId,
    scope: "month",
    period: monthPeriod(now),
    provider: input.provider,
    costMicros,
    operations,
    ceilingMicros: mode === "reserve" ? ceilings.monthlyMicros : null,
  });

  if (!monthResult.ok) {
    // Compensate: the day reservation was for work that is not going to happen.
    await ledger.increment({
      workspaceId: input.workspaceId,
      scope: "day",
      period: dayPeriod(now),
      provider: input.provider,
      costMicros: -costMicros,
      operations: -operations,
      ceilingMicros: null,
    });
    return refusal("month", costMicros, ceilings.monthlyMicros ?? 0, monthResult.totalMicros);
  }

  // The application-wide counters. Not a gate — see the doc comment.
  await ledger.increment({
    workspaceId: null,
    scope: "day",
    period: dayPeriod(now),
    provider: input.provider,
    costMicros,
    operations,
    ceilingMicros: null,
  });
  await ledger.increment({
    workspaceId: null,
    scope: "month",
    period: monthPeriod(now),
    provider: input.provider,
    costMicros,
    operations,
    ceilingMicros: null,
  });

  return {
    allowed: true,
    costMicros,
    dayTotalMicros: dayResult.totalMicros,
    monthTotalMicros: monthResult.totalMicros,
  };
}

/**
 * Give back a reservation for work that did not happen.
 *
 * Needed because the ceiling is checked BEFORE the call and the call can fail —
 * a network error must not permanently consume a Workspace's budget. Called by
 * the worker on a failed attempt that spent nothing.
 */
export async function releaseWorkspaceCost(
  ledger: CostLedger,
  input: { workspaceId: string; provider: CostProvider; units?: number; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();
  const costMicros = estimateCostMicros(input.provider, input.units ?? 1);
  const operations = Math.max(1, Math.round(input.units ?? 1));

  for (const workspaceId of [input.workspaceId, null]) {
    for (const scope of ["day", "month"] as const) {
      await ledger.increment({
        workspaceId,
        scope,
        period: periodFor(scope, now),
        provider: input.provider,
        costMicros: -costMicros,
        operations: -operations,
        ceilingMicros: null,
      });
    }
  }
}

function refusal(
  scope: CostScope,
  costMicros: number,
  ceilingMicros: number,
  totalMicros: number,
): CostVerdict {
  const window = scope === "day" ? "daily" : "monthly";
  return {
    allowed: false,
    scope,
    costMicros,
    ceilingMicros,
    totalMicros,
    message:
      `This workspace has reached its ${window} usage ceiling of ` +
      `${formatUsd(ceilingMicros)} (estimated, from a configured price list — not a bill). ` +
      "The request was refused rather than run: nothing was changed, no partial result " +
      "was produced, and work already in progress is unaffected. " +
      `The ${window} ceiling resets at the start of the next ${scope === "day" ? "day" : "month"} (UTC).`,
  };
}

export function formatUsd(micros: number): string {
  return `$${(micros / MICROS_PER_USD).toFixed(2)}`;
}

// ── an in-memory ledger, for tests ──────────────────────────────────────────

/**
 * Faithful to the Mongo implementation in one respect that matters: the
 * conditional increment is checked and applied without an interleaving point,
 * so a test can assert the ceiling holds rather than assert the mock's shape.
 */
export class MemoryCostLedger implements CostLedger {
  private readonly rows = new Map<string, { costMicros: number; operations: number }>();

  private key(input: LedgerIncrementInput): string {
    return `${input.workspaceId ?? "__app__"}|${input.scope}|${input.period}`;
  }

  async increment(input: LedgerIncrementInput): Promise<LedgerIncrementResult> {
    const key = this.key(input);
    const row = this.rows.get(key) ?? { costMicros: 0, operations: 0 };
    const next = row.costMicros + input.costMicros;

    if (input.ceilingMicros !== null && next > input.ceilingMicros) {
      return { ok: false, code: "ceiling_reached", totalMicros: row.costMicros };
    }

    // Never negative: a release for a reservation that a period rollover has
    // already dropped must not produce a credit the Workspace can spend.
    const applied = { costMicros: Math.max(0, next), operations: Math.max(0, row.operations + input.operations) };
    this.rows.set(key, applied);
    return { ok: true, totalMicros: applied.costMicros };
  }

  /** Test seam. */
  total(workspaceId: string | null, scope: CostScope, period: string): number {
    return this.rows.get(`${workspaceId ?? "__app__"}|${scope}|${period}`)?.costMicros ?? 0;
  }

  operations(workspaceId: string | null, scope: CostScope, period: string): number {
    return this.rows.get(`${workspaceId ?? "__app__"}|${scope}|${period}`)?.operations ?? 0;
  }
}
