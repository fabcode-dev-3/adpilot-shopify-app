import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findMetaConnection } from "@/lib/db/repo/connections";
import { toPublicMetaConnection } from "@/lib/workspace/serialize";
import { describeMetaConnection } from "@/lib/workspace/meta-connection-state";
import { listAdAccounts, listPages } from "@/lib/meta-ads/api";
import { pickerCompatibility } from "@/lib/meta-ads/asset-check";

// Ported from the SaaS `app/api/workspaces/[id]/connections/meta/compatibility/route.ts` (Phase 6). Changes forced by
// S3/S6 only unless noted: the workspace comes from the verified session (`requireWorkspace`)
// and audit/provenance user ids are the Shopify staff `sub`.

/**
 * Which of this connection's Pages can run ads with ONE ad account, and that
 * account's own status — for the picker, on the merchant's click.
 *
 * TRANSIENT, like the picker's lists: read live, rendered, never stored. The
 * ad account must be one THIS credential returns, exactly as the select route
 * requires, so a crafted id cannot be used to probe another account.
 */
export async function GET(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;

  {
    const workspace = auth.workspace;
    const raw = new URL(request.url).searchParams.get("adAccountId") ?? "";
    if (!/^(act_)?\d{1,32}$/.test(raw)) {
      return NextResponse.json({ error: "That is not a Meta ad account ID." }, { status: 400 });
    }
    const accountId = raw.replace(/^act_/, "");

    const connection = await findMetaConnection(workspace._id);
    const view = describeMetaConnection(connection ? toPublicMetaConnection(connection) : null);
    if (!view.accountPicker.available) {
      return NextResponse.json({ readable: false, reason: view.accountPicker.reason }, { status: 409 });
    }

    const [accounts, pages] = await Promise.all([listAdAccounts(workspace._id), listPages(workspace._id)]);
    if (!accounts.ok || !pages.ok) {
      return NextResponse.json({ readable: false, reason: (!accounts.ok ? accounts.message : !pages.ok ? pages.message : null) ?? "Meta could not be read." });
    }
    const account = accounts.value.find((candidate) => candidate.accountId === accountId);
    if (!account) {
      return NextResponse.json({ error: "That ad account is not one this Meta connection can manage." }, { status: 404 });
    }

    const compatibility = await pickerCompatibility({ workspaceId: workspace._id, account, pages: pages.value });
    return NextResponse.json({ readable: true, reason: null, compatibility });
  }
}
