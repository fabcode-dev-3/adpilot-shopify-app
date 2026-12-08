import { connectMongo } from "../mongo";
import {
  AuditLog,
  type AuditLogAttrs,
  type AuditAction,
  type AuditOutcome,
  type AuditPlatform,
} from "../models";
import { isDeniedKey } from "../serialize";

export interface AuditEntry {
  /** Null only for an event with no valid Workspace to point at. */
  workspaceId: string | null;
  /** Null for a system or cron action. */
  userId: string | null;
  action: AuditAction;
  outcome: AuditOutcome;
  platform?: AuditPlatform | null;
  detail?: Record<string, unknown>;
}

/**
 * Strip anything the credential deny-list matches, at ONE level and nested.
 *
 * The audit log records THAT something happened, never the secret it happened
 * to. Scrubbing here rather than trusting call sites is the point: an audit
 * writer that depended on every caller remembering would be the weakest link in
 * the deny-list, and it is the one collection that outlives the Workspace.
 */
export function scrubAuditDetail(detail: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (isDeniedKey(key)) {
      out[key] = "[redacted]";
      continue;
    }
    if (value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)) {
      out[key] = scrubAuditDetail(value as Record<string, unknown>);
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * Append one entry.
 *
 * NEVER THROWS. An audit write failing must not fail the operation it is
 * describing — a user should not be unable to rename a Workspace because the
 * log is unavailable. The failure is reported to the server console and the
 * caller continues.
 */
export async function appendAuditLog(entry: AuditEntry): Promise<void> {
  try {
    await connectMongo();
    await AuditLog.create({
      workspaceId: entry.workspaceId,
      userId: entry.userId,
      action: entry.action,
      outcome: entry.outcome,
      platform: entry.platform ?? null,
      detail: entry.detail ? scrubAuditDetail(entry.detail) : undefined,
      createdAt: new Date(),
    });
  } catch (err) {
    console.error(
      `[audit] failed to record ${entry.action} (${entry.outcome}) for workspace ` +
        `${entry.workspaceId ?? "—"}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

export async function listAuditForWorkspace(
  workspaceId: string,
  limit = 50,
): Promise<AuditLogAttrs[]> {
  await connectMongo();
  return AuditLog.find({ workspaceId })
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 200))
    .lean<AuditLogAttrs[]>();
}

/**
 * Remove audit rows older than `cutoff` — the §3.6.4 24-month window.
 *
 * NO `workspaceId` FILTER, AND THAT IS DELIBERATE RATHER THAN AN OVERSIGHT.
 * The audit log is the one collection that OUTLIVES its Workspace (spec §5.2
 * step 6): after a cascade its rows point at a workspace id that no longer
 * resolves, so a per-workspace sweep could never reach exactly the rows the
 * 24-month window exists to bound.
 *
 * What keeps it inside tenancy invariant 1 is the SHAPE of the operation, not a
 * filter: it deletes by age, returns a COUNT, and never returns a document. It
 * reads no tenant data and cannot be used to read across tenants. The same
 * reasoning is recorded beside the policy row in lib/queue/retention.ts
 * (`AUDIT_SWEEP_NOTE`), so the two cannot drift.
 *
 * It does not delete its own `retention.swept` record: that row is written
 * AFTER the sweep, with a `createdAt` of now.
 */
/**
 * SHOPIFY APP ADDITION (S5): a workspace's audit rows are deleted by the shop/redact
 * cascade. Shopify requires all of a shop's data gone within 30 days of uninstall, so the
 * SaaS rule "the audit log outlives its workspace" does not hold here. The deletion
 * receipt is what survives.
 */
export async function deleteAuditForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await AuditLog.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}

export async function purgeAuditLogsBefore(cutoff: Date): Promise<number> {
  await connectMongo();
  const result = await AuditLog.deleteMany({ createdAt: { $lt: cutoff } });
  return result.deletedCount ?? 0;
}
