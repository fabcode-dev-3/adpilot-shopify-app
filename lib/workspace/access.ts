import { findInstalledWorkspaceByShop } from "../db/repo/workspaces";
import type { WorkspaceAttrs } from "../db/models";
import { RETRY_HEADER, requireShopSession, type ShopSession } from "../shopify-auth/session";

// ─────────────────────────────────────────────────────────────────────────────
// THE ONLY PLACE A SHOP IS MAPPED TO A WORKSPACE (CLAUDE.md §3).
//
// Rewritten from ../adpilot-saas/lib/workspace/access.ts. The helper NAMES are kept
// (`assertWorkspaceAccess`, `tryWorkspaceAccess`, `WorkspaceAccessError`) so ported routes
// change little, but the INPUT is now the verified Shopify session, not a user id plus a
// workspace id from the URL. There is no URL workspace id anywhere (S3).
//
//   · no session                 → 401 + retry header (App Bridge gets a new token);
//   · session, no installed row  → 409 "open the app from your Shopify admin" (the entry
//                                  page runs ensureInstalled; an API call does not).
// ─────────────────────────────────────────────────────────────────────────────

export class WorkspaceAccessError extends Error {
  readonly status: 401 | 409;
  constructor(status: 401 | 409, message: string) {
    super(message);
    this.name = "WorkspaceAccessError";
    this.status = status;
  }
}

/** Every Shopify staff member who can open the app has the same access (no SaaS roles). */
export type WorkspaceRole = "staff";

export async function resolveWorkspaceAccess(
  session: ShopSession | null | undefined,
): Promise<{ workspace: WorkspaceAttrs; role: WorkspaceRole }> {
  if (!session) throw new WorkspaceAccessError(401, "Your Shopify session could not be verified.");
  const workspace = await findInstalledWorkspaceByShop(session.shop);
  if (!workspace) {
    throw new WorkspaceAccessError(409, "AutoAds AI is not set up for this store yet. Open it from your Shopify admin.");
  }
  return { workspace, role: "staff" };
}

export async function assertWorkspaceAccess(session: ShopSession | null | undefined): Promise<WorkspaceAttrs> {
  return (await resolveWorkspaceAccess(session)).workspace;
}

export async function tryWorkspaceAccess(session: ShopSession | null | undefined): Promise<WorkspaceAttrs | null> {
  try {
    return await assertWorkspaceAccess(session);
  } catch (err) {
    if (err instanceof WorkspaceAccessError) return null;
    throw err;
  }
}

export function accessErrorResponse(err: WorkspaceAccessError): Response {
  return Response.json(
    { error: err.status === 401 ? "unauthorized" : "not_installed", message: err.message },
    { status: err.status, headers: err.status === 401 ? { [RETRY_HEADER]: "1" } : undefined },
  );
}

/**
 * For API routes: authenticate FIRST, then resolve the workspace. Returns a ready
 * Response on failure.
 */
export async function requireWorkspace(
  request: Request,
): Promise<{ session: ShopSession; workspace: WorkspaceAttrs } | Response> {
  const session = requireShopSession(request);
  if (session instanceof Response) return session;
  try {
    return { session, workspace: await assertWorkspaceAccess(session) };
  } catch (err) {
    if (err instanceof WorkspaceAccessError) return accessErrorResponse(err);
    throw err;
  }
}
