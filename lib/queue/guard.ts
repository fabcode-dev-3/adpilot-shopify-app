import type { WorkspaceAttrs, GoogleAdsConnectionAttrs } from "../db/models";
import type { JobType } from "./job-types";
import type { AnyJobPayload, WorkspaceJobPayloadBase } from "./payload";

// ─────────────────────────────────────────────────────────────────────────────
// A JOB IS AUTHORIZED AT EXECUTION TIME, NEVER BY HAVING BEEN ENQUEUED.
//
// Ported from ../adpilot-saas/lib/queue/guard.ts and ADAPTED IN PHASE 4 (PLAN.md:
// "check that the store is installed instead of checking ownership").
//
// The SaaS authorized a job by (a) the Workspace still existing and not being
// soft-deleted, and (b) the enqueuing USER still owning it (or being a teammate). In
// this app the tenant is the Shopify installation:
//
//   · (a) becomes "the installation is LIVE" — `uninstalledAt` is null. S5: after
//     `app/uninstalled` every queued job is refused, because the credentials are gone
//     and the merchant has withdrawn the app.
//   · (b) has no equivalent that can be checked from a worker. Who may open the app is
//     decided by Shopify staff permissions (S6), and a worker holds no online session to
//     ask Shopify with. The enqueuer's staff `sub` stays in the payload for the audit
//     trail only. The installation being live IS the authority — the same authority
//     every request is checked against (`assertWorkspaceAccess`).
//
// `shop.redact` INVERTS the liveness requirement, as the SaaS `workspace.hard_delete`
// did: it requires an UNINSTALLED shop that is still uninstalled. A shop that reinstalled
// is a live installation again, and its pending erasure must abort — getting that
// backwards would erase a store that just came back. For the 25-day BACKSTOP trigger the
// window is re-checked here too (a job can sit in a queue); the `shop_redact` trigger is
// Shopify's own instruction and has no window of ours.
//
// A REFUSAL IS NOT A FAILURE. It returns a code, is audited, and does not retry.
// ─────────────────────────────────────────────────────────────────────────────

export type JobRefusalCode =
  | "workspace_gone"
  | "workspace_uninstalled"
  | "workspace_reinstalled"
  | "workspace_still_in_window"
  | "connection_absent"
  | "connection_no_credential";

export type JobAuthorization =
  | { ok: true; workspace: WorkspaceAttrs; connection: GoogleAdsConnectionAttrs | null }
  | { ok: false; code: JobRefusalCode; message: string };

export interface JobGuardPorts {
  /**
   * The Workspace by id, IN ANY STATE — including uninstalled. The guard must tell
   * "gone" from "uninstalled" from "live", which mean three different things here.
   */
  findWorkspaceAnyState(workspaceId: string): Promise<WorkspaceAttrs | null>;
  findGoogleConnection(workspaceId: string): Promise<GoogleAdsConnectionAttrs | null>;
}

/**
 * S5: the backstop erases any shop uninstalled more than 25 days ago, which keeps
 * erasure inside Shopify's 30-day limit even if `shop/redact` never arrives.
 * Replaces the SaaS `SOFT_DELETE_WINDOW_MS` (D11's 7-day recovery window).
 */
export const REDACT_BACKSTOP_WINDOW_MS = 25 * 24 * 60 * 60 * 1000;

export async function authorizeJob(
  ports: JobGuardPorts,
  input: { jobType: JobType; payload: AnyJobPayload | WorkspaceJobPayloadBase; now: Date },
): Promise<JobAuthorization> {
  const { workspaceId } = input.payload;

  const workspace = await ports.findWorkspaceAnyState(workspaceId);

  if (!workspace) {
    return {
      ok: false,
      code: "workspace_gone",
      message:
        "The store this job was queued for is no longer installed and its data has been " +
        "erased. The job was refused and will not be retried.",
    };
  }

  const uninstalledAt = workspace.uninstalledAt ?? null;

  if (input.jobType === "shop.redact") {
    if (uninstalledAt === null) {
      // Reinstalled after the erasure was queued. Refusing is the whole point.
      return {
        ok: false,
        code: "workspace_reinstalled",
        message:
          "This store reinstalled the app after its erasure was queued, so the erasure " +
          "was refused. Nothing was removed.",
      };
    }
    const trigger = (input.payload as { trigger?: unknown }).trigger;
    if (trigger === "backstop" && input.now.getTime() - uninstalledAt.getTime() < REDACT_BACKSTOP_WINDOW_MS) {
      return {
        ok: false,
        code: "workspace_still_in_window",
        message:
          "This store was uninstalled less than 25 days ago, so the backstop erasure was " +
          "refused. Nothing was removed.",
      };
    }
    return { ok: true, workspace, connection: null };
  }

  if (uninstalledAt !== null) {
    return {
      ok: false,
      code: "workspace_uninstalled",
      message:
        "This store uninstalled the app, so its queued work was refused. Nothing was " +
        "changed.",
    };
  }

  if (!JOB_TYPES_NEEDING_GOOGLE.has(input.jobType)) {
    return { ok: true, workspace, connection: null };
  }

  const connection = await ports.findGoogleConnection(workspaceId);

  if (!connection) {
    return {
      ok: false,
      code: "connection_absent",
      message: "No Google account is connected to this store, so the job was refused.",
    };
  }

  // PRESENCE ONLY. The guard never decrypts and never holds an envelope.
  const hasAdsCredential = Boolean(connection.refreshTokenEnc);
  if (!hasAdsCredential) {
    return {
      ok: false,
      code: "connection_no_credential",
      message:
        "This store's Google connection has no stored permission — it needs to be " +
        "reconnected. The job was refused.",
    };
  }

  return { ok: true, workspace, connection };
}

const JOB_TYPES_NEEDING_GOOGLE: ReadonlySet<JobType> = new Set<JobType>(["connection.verify"]);

/** A refusal is terminal: it is never retried. */
export function isRefusalTerminal(): true {
  return true;
}
