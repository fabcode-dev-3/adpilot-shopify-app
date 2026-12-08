import { NextResponse } from "next/server";
import { sessionFromRequest, RETRY_HEADER } from "@/lib/shopify-auth/session";
import { assertWorkspaceAccess, WorkspaceAccessError } from "@/lib/workspace/access";
import { storeDisplayName, storeWebsiteUrl } from "@/lib/workspace/store-identity";

// The assistant routes' one door: the VERIFIED Shopify session first, then
// `assertWorkspaceAccess` (invariant 2). Everything downstream receives only the
// workspace resolved from that session — there is no workspace id in the URL (S3).
//
// Changed from ../adpilot-saas (Phase 3): input is the Request (session token in the
// Authorization header) instead of a NextAuth session + URL id; `userId` is the Shopify
// staff `sub`, null when the token carries none (S6).

export type AssistantAuth =
  | {
      ok: true;
      userId: string | null;
      workspaceId: string;
      workspaceName: string;
      /** The authorized workspace, as the knowledge layer needs it. */
      workspace: { id: string; name: string; websiteUrl: string };
    }
  | { ok: false; response: NextResponse };

export async function authorizeAssistant(request: Request): Promise<AssistantAuth> {
  const session = sessionFromRequest(request);
  if (!session) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: { [RETRY_HEADER]: "1" } }),
    };
  }
  try {
    const workspace = await assertWorkspaceAccess(session);
    const name = storeDisplayName(workspace);
    return {
      ok: true,
      userId: session.staffUserId,
      workspaceId: workspace._id,
      workspaceName: name,
      workspace: { id: workspace._id, name, websiteUrl: storeWebsiteUrl(workspace) },
    };
  } catch (err) {
    if (err instanceof WorkspaceAccessError) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: err.message },
          { status: err.status, headers: err.status === 401 ? { [RETRY_HEADER]: "1" } : undefined },
        ),
      };
    }
    throw err;
  }
}
