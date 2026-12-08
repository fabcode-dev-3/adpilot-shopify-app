import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findMetaConnection } from "@/lib/db/repo/connections";
import { toPublicMetaConnection } from "@/lib/workspace/serialize";
import { describeMetaConnection } from "@/lib/workspace/meta-connection-state";
import { listAdAccounts } from "@/lib/meta-ads/api";
import { accountStatusVerdict } from "@/lib/meta-ads/asset-compatibility";

// Ported from the SaaS `app/api/workspaces/[id]/connections/meta/accounts/route.ts` (Phase 6). Changes forced by
// S3/S6 only unless noted: the workspace comes from the verified session (`requireWorkspace`)
// and audit/provenance user ids are the Shopify staff `sub`.

/**
 * The ad accounts this Workspace's Meta credential can manage.
 *
 * **TRANSIENT — THE LIST IS NEVER STORED.** §3.5.2 classes a picker's
 * accessible-account list as transient, and the reasoning carries from the
 * Google side: fetch live, render, persist only the CHOSEN id. Storing the list
 * would be a platform-data dump with no product requirement.
 *
 * A FAILED READ IS NOT A FINDING. When the Graph call fails this returns the
 * classified reason and `accounts: []` — and the response says explicitly that
 * the list could not be read, so the UI never renders "you have no ad accounts"
 * for what is actually an outage or a missing permission. Manual entry is not
 * offered here (unlike Google's customer id) because a Meta ad account id the
 * credential cannot see is useless anyway.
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

    // Gated on the state machine rather than on its own opinion, so the reason
    // the UI shows and the reason the server enforces cannot drift.
    if (!view.accountPicker.available) {
      return NextResponse.json(
        { accounts: [], readable: false, reason: view.accountPicker.reason },
        { status: 409 },
      );
    }

    const result = await listAdAccounts(workspace._id);

    if (!result.ok) {
      return NextResponse.json({
        accounts: [],
        readable: false,
        reason: result.message,
      });
    }

    return NextResponse.json({
      // Meta's status, named by the server so the picker never interprets a
      // number itself; the owning Business comes straight from Meta.
      accounts: result.value.map((account) => ({ ...account, statusVerdict: accountStatusVerdict(account.status) })),
      readable: true,
      reason: null,
      selectedAdAccountId: connection?.adAccountId ?? null,
    });
  }
}
