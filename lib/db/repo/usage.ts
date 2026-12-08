import { connectMongo } from "../mongo";
import { WorkspaceUsage, USAGE_PROVIDERS, type WorkspaceUsageAttrs } from "../models";
import {
  COST_PROVIDER_VALUES,
  type CostLedger,
  type CostProvider,
  type LedgerIncrementInput,
  type LedgerIncrementResult,
  type CostScope,
} from "../../queue/cost";

// ─────────────────────────────────────────────────────────────────────────────
// THE DURABLE COST LEDGER (spec §3.6.5). Atomic conditional increments.
//
// TWO OPERATIONS, AND THE ORDER MATTERS:
//
//   1. an UNCONDITIONAL upsert that only ever `$setOnInsert`s — it creates the
//      period row if it does not exist and changes nothing if it does;
//   2. a CONDITIONAL `$inc` filtered on `costMicros: { $lte: ceiling - amount }`.
//
// Why not one conditional upsert: an upsert whose filter includes
// `costMicros: { $lte: … }` INSERTS a fresh row when the condition fails, which
// would reset a Workspace that had just hit its ceiling back to zero. That is
// the single worst possible bug in a spending limit — the breach is what clears
// it — so the row's existence and the increment are separated deliberately.
//
// STEP 2 IS ATOMIC, which is the property that matters. Two concurrent jobs
// cannot both see room and both spend: Mongo applies one `findOneAndUpdate` at
// a time, so the second one's filter is evaluated against the first one's
// result.
//
// THE PROVIDER NAME BECOMES A DOTTED `$inc` PATH (`operations.anthropic`), so
// it is validated against the closed provider set FIRST. An unvalidated key in
// a dotted path is an update-operator injection; the check makes it a refusal.
//
// `workspaceId: null` IS THE APPLICATION ROW (register item V1). Its ceiling is
// always null, so it can never gate a Workspace — see the model header.
// ─────────────────────────────────────────────────────────────────────────────

export class UsageLedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageLedgerError";
  }
}

export const mongoCostLedger: CostLedger = {
  async increment(input: LedgerIncrementInput): Promise<LedgerIncrementResult> {
    if (!USAGE_PROVIDERS.has(input.provider)) {
      // Refused rather than coerced: this value becomes part of an update path.
      throw new UsageLedgerError(
        "Unknown cost provider. Providers are a closed set (lib/queue/cost.ts) because " +
          "the name becomes a dotted $inc path.",
      );
    }
    if (!Number.isInteger(input.costMicros) || !Number.isInteger(input.operations)) {
      throw new UsageLedgerError("Cost micros and operation counts must be integers.");
    }

    await connectMongo();

    const identity = {
      workspaceId: input.workspaceId,
      scope: input.scope,
      period: input.period,
    };
    const now = new Date();

    // ── 1. ensure the row exists, changing nothing if it already does ───────
    await WorkspaceUsage.updateOne(
      identity,
      { $setOnInsert: { ...identity, costMicros: 0, createdAt: now, updatedAt: now } },
      { upsert: true },
    );

    // ── 2. the atomic conditional increment ────────────────────────────────
    const filter: Record<string, unknown> = { ...identity };
    if (input.ceilingMicros !== null && input.costMicros > 0) {
      // Room for THIS increment specifically, so a large call is refused at the
      // same threshold a small one is allowed through.
      filter.costMicros = { $lte: input.ceilingMicros - input.costMicros };
    }

    const updated = await WorkspaceUsage.findOneAndUpdate(
      filter,
      {
        $inc: {
          costMicros: input.costMicros,
          [`operations.${input.provider}`]: input.operations,
        },
        $set: { updatedAt: now },
      },
      { new: true, projection: { costMicros: 1 } },
    ).lean<Pick<WorkspaceUsageAttrs, "costMicros">>();

    if (!updated) {
      // The conditional filter did not match: the ceiling would be breached.
      // Report the CURRENT total so the caller's message can be specific.
      const current = await WorkspaceUsage.findOne(identity, { costMicros: 1 }).lean<
        Pick<WorkspaceUsageAttrs, "costMicros">
      >();
      return {
        ok: false,
        code: "ceiling_reached",
        totalMicros: current?.costMicros ?? 0,
      };
    }

    return { ok: true, totalMicros: updated.costMicros };
  },
};

/** One Workspace's counters for a period. Workspace-scoped read. */
export async function findWorkspaceUsage(
  workspaceId: string,
  scope: CostScope,
  period: string,
): Promise<WorkspaceUsageAttrs | null> {
  await connectMongo();
  return WorkspaceUsage.findOne({ workspaceId, scope, period }).lean<WorkspaceUsageAttrs>();
}

/**
 * The application-wide counters for a period — register item V1's total.
 *
 * A DELIBERATE, NARROW EXCEPTION to the "always filter on workspaceId" rule,
 * and it is not really one: the row it reads has `workspaceId: null`, so the
 * filter IS `{ workspaceId: null }` and it can never return a tenant's row.
 * It holds our own call counts, no platform-authored data, and is never shown
 * to a tenant (§3.6.3's prohibition is on cross-workspace features, not on
 * knowing how much of our own developer-token allowance we have used).
 */
export async function findApplicationUsage(
  scope: CostScope,
  period: string,
): Promise<WorkspaceUsageAttrs | null> {
  await connectMongo();
  return WorkspaceUsage.findOne({ workspaceId: null, scope, period }).lean<WorkspaceUsageAttrs>();
}

/** The 13-month sweep, for one Workspace. */
export async function purgeUsageForWorkspace(
  workspaceId: string,
  cutoff: Date,
): Promise<number> {
  await connectMongo();
  const result = await WorkspaceUsage.deleteMany({
    workspaceId,
    createdAt: { $lt: cutoff },
  });
  return result.deletedCount ?? 0;
}

/** The application row's own sweep. Same window; `workspaceId: null` only. */
export async function purgeApplicationUsage(cutoff: Date): Promise<number> {
  await connectMongo();
  const result = await WorkspaceUsage.deleteMany({
    workspaceId: null,
    createdAt: { $lt: cutoff },
  });
  return result.deletedCount ?? 0;
}

/** Part of the Workspace-deletion cascade. */
export async function deleteUsageForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await WorkspaceUsage.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}

/**
 * Read a usage row's per-provider operation counts as a plain record.
 *
 * THIS EXISTS BECAUSE `.lean()` DOES NOT RETURN A `Map`, AND A CALLER WHO
 * ASSUMED IT DID WOULD CRASH AT RUNTIME. `operations` is declared as a Mongoose
 * `Map`, so a hydrated document hands back a real `Map` with `.get()` — but
 * every read in this repository uses `.lean()`, which bypasses hydration and
 * returns the raw BSON document, where the field is a PLAIN OBJECT. So
 * `row.operations.get("google_ads")` typechecks against `WorkspaceUsageAttrs`
 * and throws "is not a function" against the value it actually receives.
 *
 * Found by the Step-4 live verification, which did exactly that. It is the same
 * shape of trap as the verify-and-repair rule in CLAUDE.md: the schema says one
 * thing and the value at runtime is another, with no error in between.
 *
 * So this is the ONE reader. It handles both shapes, defaults every provider in
 * the closed set to 0 — an unset counter is zero here, which is the one place
 * that is true rather than the "unset is never zero" rule's exception, because
 * a provider we never called was genuinely called zero times — and ignores any
 * key outside the set rather than trusting the document's own field names.
 */
export function operationsOf(
  row: Pick<WorkspaceUsageAttrs, "operations"> | null | undefined,
): Record<CostProvider, number> {
  const out = Object.fromEntries(
    COST_PROVIDER_VALUES.map((provider) => [provider, 0]),
  ) as Record<CostProvider, number>;

  const raw = row?.operations;
  if (!raw) return out;

  const entries: [string, unknown][] =
    raw instanceof Map ? [...raw.entries()] : Object.entries(raw as Record<string, unknown>);

  for (const [key, value] of entries) {
    if (!USAGE_PROVIDERS.has(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) {
      out[key as CostProvider] = value;
    }
  }

  return out;
}
