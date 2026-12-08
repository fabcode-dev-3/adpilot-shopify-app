import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { COST_PROVIDER_VALUES } from "../../queue/cost";

// ─────────────────────────────────────────────────────────────────────────────
// PER-WORKSPACE COST AND OPERATION COUNTERS (spec §3.6.5, register item V1).
//
// WHY MONGO AND NOT REDIS. The rate limiter lives in Redis because losing a
// short window costs nothing. A cost ceiling is different: if the ledger is
// evicted, lost to a restart, or reset by a cache flush, the ceiling silently
// LIFTS — and a spending limit that quietly stops applying is worse than no
// limit, because nobody is watching a control they believe is in place. So the
// ledger is durable, and its increments are `findOneAndUpdate`, which is atomic
// per the standing rule against raw transactions.
//
// `workspaceId: null` IS THE APPLICATION-WIDE ROW, and it is not a gap.
// `AuditLog` already establishes this shape in this codebase for the same
// reason — some rows describe something above the tenant boundary. Register
// item V1's "meanwhile" is explicit that this must exist: "instrument
// per-Workspace AND total operation counts from day one so the application can
// be made with real figures", because the developer token's allowance is
// app-level.
//
// THE APP ROW IS NEVER A CEILING. It is written with `ceilingMicros: null`, so
// one Workspace can never be refused because of what other Workspaces spent.
// That would be a cross-tenant coupling and the failure-isolation requirement
// forbids it. The app row is for capacity planning, not for gating.
//
// AND IT IS NOT A CROSS-WORKSPACE PRODUCT FEATURE. §3.6.3 prohibits
// benchmarks, "accounts like yours" and shared learning derived from more than
// one Workspace's platform data. This row holds OUR OWN call counts and OUR OWN
// configured cost estimates — no Google- or Meta-authored value, nothing
// derived from any Workspace's platform data, and nothing shown to any tenant.
//
// `costMicros` IS AN INTEGER OF USD MICROS, from a CONFIGURED price list. It is
// an estimate and never a bill; anything rendering it must say so (the project's
// derived-vs-assumed rule applied to money).
// ─────────────────────────────────────────────────────────────────────────────

const workspaceUsageSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  /** Null means the application-wide row. See the header. */
  workspaceId: { type: String, ref: "Workspace", default: null, index: true },

  scope: { type: String, enum: ["day", "month"], required: true },
  /** `YYYY-MM-DD` or `YYYY-MM`, UTC. See `dayPeriod` for why UTC. */
  period: { type: String, required: true },

  /** Integer micros of USD. Estimated from a configured price list. */
  costMicros: { type: Number, required: true, default: 0 },

  /**
   * Calls per provider, so `google_ads` can be counted even though it costs no
   * money — that count is what register item V1 actually needs.
   *
   * Incremented with dotted `$inc` paths. Safe from path injection because
   * `CostProvider` is a closed set validated before the update is built.
   */
  operations: {
    type: Map,
    of: Number,
    default: () => new Map<string, number>(),
  },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

// One row per (workspace, scope, period). THE UPSERT TARGET, so it must be
// unique or two concurrent increments create two rows and each sees half the
// spend — which would double the effective ceiling.
workspaceUsageSchema.index({ workspaceId: 1, scope: 1, period: 1 }, { unique: true });
// The 13-month sweep.
workspaceUsageSchema.index({ createdAt: 1 });

export type WorkspaceUsageAttrs = InferSchemaType<typeof workspaceUsageSchema>;

/** Exported so the repository can validate a provider before building a path. */
export const USAGE_PROVIDERS: ReadonlySet<string> = new Set<string>(COST_PROVIDER_VALUES);

export const WorkspaceUsage =
  (mongoose.models.WorkspaceUsage as mongoose.Model<WorkspaceUsageAttrs>) ||
  mongoose.model<WorkspaceUsageAttrs>("WorkspaceUsage", workspaceUsageSchema, "workspace_usage");
