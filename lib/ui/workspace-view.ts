import type { WorkspaceAttrs } from "../db/models";

// ─────────────────────────────────────────────────────────────────────────────
// What a page may show about the current workspace. Adapted from
// ../adpilot-saas/lib/ui/workspace-view.ts.
//
// Phase 2 scope: the shop identity only. The SaaS view also carries Google/Meta
// connection states and setup progress; those fields return with their modules
// (lib/workspace/connection-state.ts etc., Phase 3) — nothing is faked meanwhile.
//
// An explicit allow-list of fields, never the raw document: a page cannot accidentally
// render something added to the model later.
// ─────────────────────────────────────────────────────────────────────────────

export interface WorkspaceView {
  id: string;
  shopDomain: string;
  /** Absent until the Admin API shop query succeeds — the UI shows "—", never a guess. */
  name: string | null;
  websiteUrl: string | null;
  currencyCode: string | null;
  installedAt: string;
}

export function toWorkspaceView(ws: WorkspaceAttrs & { _id: string }): WorkspaceView {
  return {
    id: ws._id,
    shopDomain: ws.shopDomain,
    name: ws.name ?? null,
    websiteUrl: ws.websiteUrl ?? null,
    currencyCode: ws.currencyCode ?? null,
    installedAt: new Date(ws.installedAt).toISOString(),
  };
}
