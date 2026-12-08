import { eraseShop } from "../../db/cascade";
import { drainWorkspaceJobs } from "../enqueue";
import { JOB_TYPE_VALUES } from "../job-types";
import type { JobHandler } from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// Erase one uninstalled shop (S5). Replaces the SaaS `workspace.hard_delete` handler
// (Phase 4).
//
// THE GUARD HAS ALREADY RE-CHECKED that the shop is still uninstalled (a reinstall
// aborts the erasure) and, for the backstop, that 25 days have passed.
//
// ORDER: drain this shop's waiting/delayed jobs from every queue FIRST, then `eraseShop`
// (credentials → full cascade incl. Cloudinary and audit rows → non-identifying deletion
// receipt). Draining is best effort, as in the SaaS: an ACTIVE job cannot be removed, and
// is stopped by the guard instead (`workspace_gone` once the Workspace row is gone, or
// `workspace_uninstalled` before that). Because the queues were drained here, the
// receipt does not list `redis_queued_jobs` as a pending step.
//
// IDEMPOTENT: `eraseShop` on an already-erased shop reports `nothing_to_erase`.
//
// NO SUCCESS AUDIT ROW (see `execute.ts`): the erasure deletes this workspace's audit
// rows, and the deletion receipt is the only record S5 allows to survive.
// ─────────────────────────────────────────────────────────────────────────────

export const shopRedactHandler: JobHandler<"shop.redact"> = async (ctx) => {
  const workspaceId = ctx.payload.workspaceId;

  let drained = 0;
  for (const jobType of JOB_TYPE_VALUES) {
    drained += await drainWorkspaceJobs(jobType, workspaceId);
  }

  const outcome = await eraseShop(ctx.workspace.shopDomain, ctx.payload.trigger, ctx.now, { queuesDrained: true });

  return {
    ok: true,
    detail: { trigger: ctx.payload.trigger, outcome: outcome.kind, queuedJobsDrained: drained },
  };
};
