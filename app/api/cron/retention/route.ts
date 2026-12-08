import { NextResponse } from "next/server";
import { checkCronAuth } from "@/lib/queue/cron-auth";
import { fanOutToWorkspaces, summarizeFanOut, defaultClassify, type FanOutReport } from "@/lib/queue/fan-out";
import { enqueueWorkspaceJob, type EnqueueResult } from "@/lib/queue/enqueue";
import { periodicJobKey } from "@/lib/queue/claims";
import { isQueueConfigured, RedisNotConfiguredError } from "@/lib/queue/redis";
import { monthsAgo, findRule } from "@/lib/queue/retention";
import { REDACT_BACKSTOP_WINDOW_MS } from "@/lib/queue/guard";
import { listInstalledWorkspaceIds, listUninstalledBefore } from "@/lib/db/repo/workspaces";
import { listConnectionsWithRefreshExpiringBefore } from "@/lib/db/repo/shopify-connections";
import { REFRESH_KEEPER_WINDOW_MS } from "@/lib/shopify/refresh-keeper";
import { purgeAuditLogsBefore, appendAuditLog } from "@/lib/db/repo/audit";
import { purgeApplicationUsage } from "@/lib/db/repo/usage";
import { purgeExpiredOAuthFlows } from "@/lib/db/repo/oauth-flows";

// ─────────────────────────────────────────────────────────────────────────────
// THE DAILY CRON. Enumerate and enqueue (spec §3.6.2). Ported from
// ../adpilot-saas/app/api/cron/retention/route.ts and ADAPTED IN PHASE 4:
//
// INLINE (single bounded deletes, no per-workspace work):
//   · `audit_logs` older than 24 months (rows of LIVE installations — an erased shop's
//     rows are already gone, S5);
//   · the application-wide usage row;
//   · expired `oauth_flow_states` (restored in Phase 6 with S7): a backstop for an
//     environment where the TTL index has not been built.
//   Dropped from the SaaS: the password-reset-token purge (no passwords, S13).
//
// FANNED OUT, one job per workspace:
//   · `retention.sweep` for every INSTALLED shop;
//   · `shop.redact` (trigger `backstop`) for every shop uninstalled more than 25 days
//     ago — the S5 deletion backstop, which keeps erasure inside Shopify's 30 days even
//     if the `shop/redact` webhook never arrives. Replaces the SaaS soft-delete purge;
//   · `shopify.token_refresh` for every connection whose 90-day refresh token expires
//     within 14 days — the S4 refresh-token keeper.
//
// ONE WORKSPACE'S FAILURE NEVER STOPS THE RUN (`fanOutToWorkspaces`). IDEMPOTENT across
// duplicate deliveries: every job key is bucketed by day. THE RESPONSE CARRIES COUNTS
// AND CLASSIFIED REASONS — no shop domains, no names, no messages from elsewhere.
// ─────────────────────────────────────────────────────────────────────────────

export const dynamic = "force-dynamic";

function asFanOutOutcome(result: EnqueueResult) {
  return result.enqueued
    ? ({ outcome: "enqueued", jobId: result.jobId } as const)
    : result.reason === "duplicate"
      ? ({ outcome: "deduplicated" } as const)
      : ({ outcome: "skipped", reason: result.reason } as const);
}

export async function GET(request: Request) {
  const auth = checkCronAuth(request.headers.get("authorization"));
  if (!auth.ok) {
    return NextResponse.json({ error: auth.message, code: auth.code }, { status: auth.status });
  }

  const now = new Date();
  const swept: Record<string, number> = {};

  // ── the bounded global sweeps ─────────────────────────────────────────────
  const auditRule = findRule("audit_logs");
  if (auditRule?.window.kind === "months") {
    swept.audit_logs = await purgeAuditLogsBefore(monthsAgo(now, auditRule.window.months));
  }

  const usageRule = findRule("workspace_usage");
  if (usageRule?.window.kind === "months") {
    swept.application_usage = await purgeApplicationUsage(monthsAgo(now, usageRule.window.months));
  }

  swept.oauth_flow_states = await purgeExpiredOAuthFlows(now);

  // ── the fan-outs ──────────────────────────────────────────────────────────
  const installedIds = await listInstalledWorkspaceIds();
  const dueForErasure = await listUninstalledBefore(new Date(now.getTime() - REDACT_BACKSTOP_WINDOW_MS));
  const dueForRefresh = await listConnectionsWithRefreshExpiringBefore(
    new Date(now.getTime() + REFRESH_KEEPER_WINDOW_MS),
  );
  const installed = new Set(installedIds);
  // Only LIVE installations are refreshed; an uninstalled shop's credentials are gone.
  const refreshIds = dueForRefresh.filter((id) => installed.has(id));

  if (!isQueueConfigured()) {
    // DEGRADE WITH A STATED REASON rather than reporting a fan-out of zero.
    await appendAuditLog({
      workspaceId: null,
      userId: null,
      action: "cron.fan_out",
      outcome: "refused",
      detail: { cron: "retention", reason: "queue_not_configured", swept },
    });
    return NextResponse.json(
      {
        ok: false,
        cron: "retention",
        swept,
        queueAvailable: false,
        message: new RedisNotConfiguredError().message,
        wouldHaveEnqueued: {
          retentionSweeps: installedIds.length,
          shopErasures: dueForErasure.length,
          tokenRefreshes: refreshIds.length,
        },
      },
      { status: 503 },
    );
  }

  const base = { enqueuedAt: now.toISOString(), enqueuedByUserId: null };

  const sweepReport = await fanOutToWorkspaces(
    installedIds,
    async (workspaceId) =>
      asFanOutOutcome(
        await enqueueWorkspaceJob("retention.sweep", {
          ...base,
          workspaceId,
          jobKey: periodicJobKey("retention", now, "day"),
          trigger: "cron",
        }),
      ),
    { classify: defaultClassify },
  );

  const uninstalledAtById = new Map(dueForErasure.map((w) => [w._id, w.uninstalledAt]));
  const erasureReport = await fanOutToWorkspaces(
    dueForErasure.map((w) => w._id),
    async (workspaceId) => {
      const uninstalledAt = uninstalledAtById.get(workspaceId);
      if (!uninstalledAt) return { outcome: "skipped", reason: "reinstalled" };
      return asFanOutOutcome(
        await enqueueWorkspaceJob("shop.redact", {
          ...base,
          workspaceId,
          jobKey: periodicJobKey("redact-backstop", now, "day"),
          trigger: "backstop",
          uninstalledAt: uninstalledAt.toISOString(),
        }),
      );
    },
    { classify: defaultClassify },
  );

  const refreshReport = await fanOutToWorkspaces(
    refreshIds,
    async (workspaceId) =>
      asFanOutOutcome(
        await enqueueWorkspaceJob("shopify.token_refresh", {
          ...base,
          workspaceId,
          jobKey: periodicJobKey("token-refresh", now, "day"),
          trigger: "cron",
        }),
      ),
    { classify: defaultClassify },
  );

  const reports: FanOutReport[] = [sweepReport, erasureReport, refreshReport];
  await appendAuditLog({
    workspaceId: null,
    userId: null,
    action: "cron.fan_out",
    outcome: reports.some((r) => r.failed > 0) ? "failure" : "success",
    detail: {
      cron: "retention",
      swept,
      retentionSweeps: summarizeFanOut(sweepReport),
      shopErasures: summarizeFanOut(erasureReport),
      tokenRefreshes: summarizeFanOut(refreshReport),
      // Classified reasons and workspace ids only — never a message or a shop domain.
      failures: reports.flatMap((r) => r.failures),
    },
  });

  return NextResponse.json({
    ok: true,
    cron: "retention",
    at: now.toISOString(),
    swept,
    retentionSweeps: sweepReport,
    shopErasures: erasureReport,
    tokenRefreshes: refreshReport,
  });
}
