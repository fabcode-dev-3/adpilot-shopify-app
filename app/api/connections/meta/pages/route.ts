import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findMetaConnection } from "@/lib/db/repo/connections";
import { toPublicMetaConnection } from "@/lib/workspace/serialize";
import { describeMetaConnection } from "@/lib/workspace/meta-connection-state";
import { listPages } from "@/lib/meta-ads/api";

// Ported from the SaaS `app/api/workspaces/[id]/connections/meta/pages/route.ts` (Phase 6). Changes forced by
// S3/S6 only unless noted: the workspace comes from the verified session (`requireWorkspace`)
// and audit/provenance user ids are the Shopify staff `sub`.

/**
 * The Pages this Workspace's Meta credential can use. **TRANSIENT**, same rule.
 *
 * AN EMPTY LIST IS AMBIGUOUS AND IS REPORTED AS SUCH. `pages_show_list` is
 * declinable on Meta's consent screen, so zero Pages can mean the merchant
 * administers none OR that the permission was withheld. The response carries
 * `readable` and a reason so the UI can say which — telling a merchant "you
 * have no Pages" when they have five and withheld a permission is the
 * failed-read-as-finding error in its most annoying form.
 *
 * NO PAGE ACCESS TOKEN IS REQUESTED OR RETURNED. The `me/accounts` edge offers
 * one per Page; it is credential material this project has no use for, so it is
 * not in the requested field list (see `listPages`).
 */
export async function GET(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;

  {
    const workspace = auth.workspace;
    const connection = await findMetaConnection(workspace._id);
    const view = describeMetaConnection(
      connection ? toPublicMetaConnection(connection) : null,
    );

    if (!view.pagePicker.available) {
      return NextResponse.json(
        { pages: [], readable: false, reason: view.pagePicker.reason },
        { status: 409 },
      );
    }

    const result = await listPages(workspace._id);

    if (!result.ok) {
      return NextResponse.json({ pages: [], readable: false, reason: result.message });
    }

    return NextResponse.json({
      pages: result.value,
      readable: true,
      reason:
        result.value.length === 0
          ? "Meta returned no Pages for this account. If you do administer a Page, " +
            "reconnect and make sure the Pages permission stays enabled."
          : null,
      selectedPageId: connection?.pageId ?? null,
    });
  }
}
