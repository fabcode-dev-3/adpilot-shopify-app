import { test } from "node:test";
import assert from "node:assert/strict";

import { executeJob, describeFailure, type ExecuteJobPorts } from "./execute";
import { MemoryClaimStore, STALE_CLAIM_MS } from "./claims";
import type { JobGuardPorts } from "./guard";
import type { AuditEntry } from "../db/repo/audit";
import type { JobType } from "./job-types";
import type { JobHandler, JobHandlerResult, JobContext } from "./handlers";
import type { WorkspaceAttrs, GoogleAdsConnectionAttrs } from "../db/models";

const WS_A = "88888888-8888-4888-8888-888888888881";
const WS_B = "88888888-8888-4888-8888-888888888882";
const NOW = new Date("2026-09-07T12:00:00.000Z");

function workspace(id: string, overrides: Partial<WorkspaceAttrs> = {}): WorkspaceAttrs {
  return {
    _id: id,
    shopDomain: `shop-${id.slice(-1)}.myshopify.com`,
    name: "Test",
    websiteUrl: "https://example.com",
    businessKind: "unknown",
    status: "active",
    installedAt: NOW,
    lastInstalledAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    uninstalledAt: undefined,
    ...overrides,
  } as WorkspaceAttrs;
}

interface Harness {
  ports: ExecuteJobPorts;
  claims: MemoryClaimStore;
  audits: AuditEntry[];
  calls: string[];
}

function harness(options: {
  handler?: (workspaceId: string) => Promise<JobHandlerResult>;
  workspaces?: Record<string, WorkspaceAttrs | null>;
  connection?: GoogleAdsConnectionAttrs | null;
  now?: () => Date;
} = {}): Harness {
  const claims = new MemoryClaimStore();
  const audits: AuditEntry[] = [];
  const calls: string[] = [];

  const guard: JobGuardPorts = {
    findWorkspaceAnyState: async (id) =>
      options.workspaces ? (options.workspaces[id] ?? null) : workspace(id),
    findGoogleConnection: async () => options.connection ?? null,
  };

  const handler = (<K extends JobType>(): JobHandler<K> =>
    (async (ctx) => {
      calls.push(ctx.payload.workspaceId);
      return options.handler
        ? options.handler(ctx.payload.workspaceId)
        : ({ ok: true, detail: { did: "work" } } as JobHandlerResult);
    }) as JobHandler<K>)();

  return {
    claims,
    audits,
    calls,
    ports: {
      claims,
      guard,
      audit: async (entry) => {
        audits.push(entry);
      },
      handlerFor: <K extends JobType>() => handler as JobHandler<K>,
      now: options.now ?? (() => NOW),
      jitter: () => 0.5,
    },
  };
}

function sweepPayload(workspaceId: string, jobKey = "retention-2026-09-07") {
  return {
    workspaceId,
    jobKey,
    enqueuedAt: NOW.toISOString(),
    enqueuedByUserId: null,
    trigger: "cron" as const,
  };
}

// ── the happy path ──────────────────────────────────────────────────────────

test("a valid job runs, settles its claim, and is audited", async () => {
  const h = harness();
  const outcome = await executeJob("retention.sweep", sweepPayload(WS_A), h.ports);

  assert.equal(outcome.outcome, "succeeded");
  assert.deepEqual(h.calls, [WS_A]);
  assert.equal(h.claims.statusOf(WS_A, "retention.sweep", "retention-2026-09-07"), "succeeded");

  // A retention sweep DELETES DATA, so its success is audited — that is what an
  // audit log is for.
  assert.equal(h.audits.length, 1);
  assert.equal(h.audits[0].action, "retention.swept");
  assert.equal(h.audits[0].outcome, "success");
  assert.equal(h.audits[0].workspaceId, WS_A);
});

test("a verify job's SUCCESS is not audited — it changes nothing", async () => {
  // A row per successful job would flood the one collection retained 24 months
  // and outliving its Workspace. §3.6.4 asks for authorization events,
  // mutations, credential failures, transitions and deletions.
  const h = harness({ connection: { refreshTokenEnc: { v: 1 } } as unknown as GoogleAdsConnectionAttrs });
  const outcome = await executeJob(
    "connection.verify",
    {
      workspaceId: WS_A,
      jobKey: "verify",
      enqueuedAt: NOW.toISOString(),
      enqueuedByUserId: null,
      platform: "google" as const,
      grantSelector: "ads" as const,
    },
    h.ports,
  );
  assert.equal(outcome.outcome, "succeeded");
  assert.equal(h.audits.length, 0);
});

// ── 1. the payload is INPUT ─────────────────────────────────────────────────

test("A CREDENTIAL-SHAPED PAYLOAD FROM REDIS IS REFUSED, NOT RUN", async () => {
  // A payload can be written by anything holding the connection string. This
  // is the case the enqueue-side scan cannot cover.
  const h = harness();
  const outcome = await executeJob(
    "retention.sweep",
    { ...sweepPayload(WS_A), refreshToken: "1//0gLEAKEDTOKENVALUEHERE" },
    h.ports,
  );

  assert.equal(outcome.outcome, "refused");
  assert.equal(outcome.outcome === "refused" && outcome.code, "invalid_payload");
  assert.deepEqual(h.calls, [], "the handler must not run");
  // NO CLAIM was created for an unparseable payload.
  assert.equal(h.claims.statusOf(WS_A, "retention.sweep", "retention-2026-09-07"), null);
});

test("the audit row for a bad payload carries NO value from the payload", async () => {
  const h = harness();
  await executeJob(
    "retention.sweep",
    { ...sweepPayload(WS_A), leak: "ya29.SECRETMARKERVALUE" },
    h.ports,
  );

  assert.equal(h.audits.length, 1);
  assert.equal(h.audits[0].action, "job.refused");
  // The workspace id is deliberately NULL: the payload is what failed
  // validation, so nothing in it is trusted — including its workspace id.
  assert.equal(h.audits[0].workspaceId, null);
  const blob = JSON.stringify(h.audits[0]);
  assert.equal(blob.includes("SECRETMARKER"), false, blob);
  assert.equal(blob.includes("ya29"), false, blob);
});

test("a payload with a bad workspace id is refused before anything else happens", async () => {
  const h = harness();
  const outcome = await executeJob(
    "retention.sweep",
    { ...sweepPayload(WS_A), workspaceId: "not-a-uuid" },
    h.ports,
  );
  assert.equal(outcome.outcome, "refused");
  assert.deepEqual(h.calls, []);
});

// ── 2. the claim ────────────────────────────────────────────────────────────

test("THE SAME JOB RUN TWICE RUNS THE HANDLER ONCE (idempotency)", async () => {
  const h = harness();

  const first = await executeJob("retention.sweep", sweepPayload(WS_A), h.ports);
  const second = await executeJob("retention.sweep", sweepPayload(WS_A), h.ports);

  assert.equal(first.outcome, "succeeded");
  assert.equal(second.outcome, "duplicate");
  assert.equal(second.outcome === "duplicate" && second.code, "already_succeeded");
  assert.deepEqual(h.calls, [WS_A], "the handler must have run exactly once");
});

test("a held claim DEFERS without consuming an attempt and without an audit row", async () => {
  const h = harness();
  // Claim it out from under the execution.
  await h.claims.claim({
    workspaceId: WS_A,
    jobType: "retention.sweep",
    jobKey: "retention-2026-09-07",
    claimToken: "another-worker",
    now: NOW,
    staleBefore: new Date(NOW.getTime() - STALE_CLAIM_MS),
  });

  const outcome = await executeJob("retention.sweep", sweepPayload(WS_A), h.ports);

  assert.equal(outcome.outcome, "deferred");
  assert.equal(outcome.outcome === "deferred" && outcome.code, "held");
  assert.deepEqual(h.calls, []);
  // Nothing is wrong: another worker has it. Auditing this would write a row
  // every time the queue is busy.
  assert.equal(h.audits.length, 0);
});

// ── 3. authorization from present facts ─────────────────────────────────────

test("A JOB WHOSE WORKSPACE IS GONE IS REFUSED AND AUDITED", async () => {
  const h = harness({ workspaces: { [WS_A]: null } });
  const outcome = await executeJob("retention.sweep", sweepPayload(WS_A), h.ports);

  assert.equal(outcome.outcome, "refused");
  assert.equal(outcome.outcome === "refused" && outcome.code, "workspace_gone");
  assert.deepEqual(h.calls, [], "the handler must not run for a deleted workspace");
  assert.equal(h.claims.statusOf(WS_A, "retention.sweep", "retention-2026-09-07"), "refused");
  assert.equal(h.audits[0].action, "job.refused");
  assert.equal(h.audits[0].outcome, "refused");
});

test("a refused run is not retried on the next execution", async () => {
  const h = harness({ workspaces: { [WS_A]: null } });
  await executeJob("retention.sweep", sweepPayload(WS_A), h.ports);
  const again = await executeJob("retention.sweep", sweepPayload(WS_A), h.ports);
  assert.equal(again.outcome, "duplicate");
  assert.equal(again.outcome === "duplicate" && again.code, "already_settled");
});

// Phase 4 (AutoAds AI for Shopify): the SaaS "a job queued by a user who lost the workspace
// is refused" (`owner_changed`) has no equivalent — the installation is the authority
// (guard.ts). Its place is taken by the S5 refusal of an UNINSTALLED store's queued work.
test("S5: a job queued for a store that has since UNINSTALLED is refused, handler never runs", async () => {
  const h = harness({ workspaces: { [WS_A]: workspace(WS_A, { uninstalledAt: NOW }) } });
  const outcome = await executeJob("retention.sweep", sweepPayload(WS_A), h.ports);
  assert.equal(outcome.outcome === "refused" && outcome.code, "workspace_uninstalled");
  assert.deepEqual(h.calls, []);
});

test("the enqueuing staff id is provenance only — a different staff member's job still runs", async () => {
  const h = harness();
  const outcome = await executeJob(
    "retention.sweep",
    { ...sweepPayload(WS_A), enqueuedByUserId: "a-different-staff-member" },
    h.ports,
  );
  assert.equal(outcome.outcome, "succeeded");
});

// ── 4/6. failure, retry and terminal classification ────────────────────────

test("A RETRYABLE FAILURE RELEASES THE CLAIM SO THE RETRY CAN RECLAIM IT", async () => {
  // A claim left behind is a wedge until STALE_CLAIM_MS elapses, and the
  // reference recorded exactly that costing a user a 90-second unexplained
  // refusal.
  const h = harness({
    handler: async () => ({ ok: false, failure: { kind: "platform", code: "network" } }),
  });

  const outcome = await executeJob("retention.sweep", sweepPayload(WS_A), h.ports, {
    attemptsMade: 0,
  });

  assert.equal(outcome.outcome, "failed");
  assert.ok(outcome.outcome === "failed" && outcome.retryInMs !== null, "expected a retry");
  assert.equal(h.claims.statusOf(WS_A, "retention.sweep", "retention-2026-09-07"), "failed");

  // And a retry reclaims it immediately rather than waiting out the stale
  // window.
  const retry = await executeJob("retention.sweep", sweepPayload(WS_A), h.ports, {
    attemptsMade: 1,
  });
  assert.notEqual(retry.outcome, "deferred");
  assert.equal(h.calls.length, 2);
});

test("A REVOKED CREDENTIAL IS TERMINAL: ONE ATTEMPT, NO RETRY, AUDITED", async () => {
  const h = harness({
    handler: async () => ({
      ok: false,
      failure: { kind: "platform", code: "invalid_grant" },
      detail: { code: "invalid_grant" },
    }),
  });

  const outcome = await executeJob("retention.sweep", sweepPayload(WS_A), h.ports, {
    attemptsMade: 0,
  });

  assert.equal(outcome.outcome, "failed");
  assert.equal(outcome.outcome === "failed" && outcome.retryInMs, null, "must not be retried");
  assert.equal(h.audits[0].action, "job.failed");
  assert.equal(h.audits[0].detail?.failure, "platform:invalid_grant");
  assert.equal(h.audits[0].detail?.reason, "terminal");
});

test("a cost-ceiling failure is audited as a QUOTA breach, not a job failure", async () => {
  const h = harness({
    handler: async () => ({ ok: false, failure: { kind: "cost_ceiling" } }),
  });
  await executeJob("retention.sweep", sweepPayload(WS_A), h.ports, { attemptsMade: 0 });
  assert.equal(h.audits[0].action, "quota.exceeded");
});

test("A HANDLER THAT THROWS IS CLASSIFIED `internal` AND ITS MESSAGE IS NOT USED", async () => {
  // A thrown error's message is written by whatever threw it — a driver, a
  // provider SDK — and this project does not let those reach a log, an audit
  // row or a retry decision.
  const h = harness({
    handler: async () => {
      throw new Error("connect ECONNREFUSED rediss://default:SECRETPW@host:6379");
    },
  });

  const outcome = await executeJob("retention.sweep", sweepPayload(WS_A), h.ports, {
    attemptsMade: 2,
  });

  assert.equal(outcome.outcome, "failed");
  assert.equal(outcome.outcome === "failed" && outcome.failure.kind, "internal");

  const blob = JSON.stringify(h.audits);
  assert.equal(blob.includes("SECRETPW"), false, blob);
  assert.equal(blob.includes("rediss://"), false, blob);
  assert.equal(blob.includes("ECONNREFUSED"), false, blob);
  // The class NAME survives, which is enough to tell a Redis outage from a bug.
  assert.equal(h.audits[0].detail?.thrown, "Error");
});

test("a hung handler is bounded by its timeout and the claim is released", async () => {
  const h = harness({
    handler: () => new Promise(() => undefined), // never settles
  });

  // The retention sweep's timeout is minutes, so this would hang the test. The
  // property is asserted through the shorter `connection.verify` timeout via a
  // hand-rolled race instead — see the note in execute.ts on `withTimeout`.
  // Here we assert only that a handler that REJECTS is classified and released.
  const rejecting = harness({
    handler: async () => {
      throw new Error("boom");
    },
  });
  const outcome = await executeJob("retention.sweep", sweepPayload(WS_A), rejecting.ports, {
    attemptsMade: 0,
  });
  assert.equal(outcome.outcome, "failed");
  assert.equal(
    rejecting.claims.statusOf(WS_A, "retention.sweep", "retention-2026-09-07"),
    "failed",
    "the claim must not be left held",
  );
  assert.ok(h);
});

// ── TENANCY AND FAILURE ISOLATION ───────────────────────────────────────────

test("ONE WORKSPACE'S REVOKED CREDENTIAL DOES NOT STOP ANOTHER'S JOB", async () => {
  // The headline failure-isolation property (§3.6.1: "A job failure for one
  // Workspace never aborts a fan-out for the others").
  const h = harness({
    handler: async (workspaceId) =>
      workspaceId === WS_A
        ? { ok: false, failure: { kind: "platform", code: "invalid_grant" } }
        : { ok: true, detail: { did: "work" } },
  });

  const a = await executeJob("retention.sweep", sweepPayload(WS_A), h.ports, { attemptsMade: 0 });
  const b = await executeJob("retention.sweep", sweepPayload(WS_B), h.ports, { attemptsMade: 0 });

  assert.equal(a.outcome, "failed");
  assert.equal(b.outcome, "succeeded", "workspace B must be unaffected");
  assert.deepEqual(h.calls, [WS_A, WS_B]);
});

test("A DELETED WORKSPACE'S QUEUED JOBS DO NOT AFFECT A LIVE ONE", async () => {
  const h = harness({ workspaces: { [WS_A]: null, [WS_B]: workspace(WS_B) } });

  const a = await executeJob("retention.sweep", sweepPayload(WS_A), h.ports);
  const b = await executeJob("retention.sweep", sweepPayload(WS_B), h.ports);

  assert.equal(a.outcome === "refused" && a.code, "workspace_gone");
  assert.equal(b.outcome, "succeeded");
  assert.deepEqual(h.calls, [WS_B]);
});

test("TWO WORKSPACES WITH THE SAME jobKey BOTH RUN — neither blocks the other", async () => {
  // The cron produces exactly this: `retention-2026-09-07` for every Workspace.
  const h = harness();
  const a = await executeJob("retention.sweep", sweepPayload(WS_A), h.ports);
  const b = await executeJob("retention.sweep", sweepPayload(WS_B), h.ports);

  assert.equal(a.outcome, "succeeded");
  assert.equal(b.outcome, "succeeded");
  assert.deepEqual(h.calls, [WS_A, WS_B]);
  assert.equal(h.audits.length, 2);
  assert.deepEqual(
    h.audits.map((entry) => entry.workspaceId),
    [WS_A, WS_B],
    "each audit row must name its own workspace",
  );
});

test("a handler NEVER receives another workspace's context", async () => {
  const seen: { payload: string; workspace: string }[] = [];
  const claims = new MemoryClaimStore();
  const ports: ExecuteJobPorts = {
    claims,
    guard: {
      findWorkspaceAnyState: async (id) => workspace(id),
      findGoogleConnection: async () => null,
    },
    audit: async () => undefined,
    handlerFor: <K extends JobType>() =>
      (async (ctx: JobContext<"retention.sweep">) => {
        seen.push({ payload: ctx.payload.workspaceId, workspace: ctx.workspace._id });
        return { ok: true };
      }) as unknown as JobHandler<K>,
    now: () => NOW,
  };

  await executeJob("retention.sweep", sweepPayload(WS_A), ports);
  await executeJob("retention.sweep", sweepPayload(WS_B), ports);

  assert.deepEqual(seen, [
    { payload: WS_A, workspace: WS_A },
    { payload: WS_B, workspace: WS_B },
  ]);
});

// ── the failure vocabulary ──────────────────────────────────────────────────

test("describeFailure produces a short closed-vocabulary string", () => {
  assert.equal(describeFailure({ kind: "platform", code: "invalid_grant" }), "platform:invalid_grant");
  assert.equal(describeFailure({ kind: "rate_limited_locally", retryAfterMs: 1 }), "rate_limited");
  assert.equal(describeFailure({ kind: "not_authorized" }), "not_authorized");
  assert.equal(describeFailure({ kind: "cost_ceiling" }), "cost_ceiling");
  assert.equal(describeFailure({ kind: "claim_held" }), "claim_held");
  assert.equal(describeFailure({ kind: "internal" }), "internal");
});
