import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findGoogleConnection, setGoogleAdsAccount } from "@/lib/db/repo/connections";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { loadAccountPickerData } from "@/lib/google-ads/account-list";
import { isPlausibleCustomerId, normalizeCustomerId } from "@/lib/google-ads/accounts";
import { toPublicGoogleConnection } from "@/lib/workspace/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/connections/google/accounts/route.ts` (Phase 6). Changes forced by
// S3/S6 only unless noted: the workspace comes from the verified session (`requireWorkspace`)
// and audit/provenance user ids are the Shopify staff `sub`.

/**
 * The account picker's list. WORKSPACE-BOUND: the workspace comes from the path
 * and is authorized against the session before any credential is touched, and
 * the credential resolved is that workspace's own.
 *
 * THE LIST IS TRANSIENT (§3.5.2 item 14). It is returned for rendering and
 * never stored — only the chosen id is persisted.
 *
 * A FAILED READ IS NOT A FINDING. If Google cannot be read the response is 200
 * with `readable: false` and a reason, not an error: the picker then offers
 * manual entry, exactly as the Merchant Center id does. Returning 500 would
 * make an outage look like "this account has no Ads accounts".
 */
/**
 * The account picker's list, for programmatic access.
 *
 * DELEGATES to `loadAccountPickerData`, which is the same function the picker
 * PAGE calls as a server component — so there is one implementation and the
 * route and the page cannot disagree. (The page does not fetch this route: data
 * fetching inside a React effect is what `react-hooks/set-state-in-effect`
 * refused, and what both reference projects rule out.)
 *
 * A FAILED READ IS NOT A FINDING: an unreadable list is 200 with
 * `readable: false` and a reason, never a 500 — a 500 would make an outage look
 * like "this account has no Ads accounts".
 */
export async function GET(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;

  {
    const workspace = auth.workspace;
    const result = await loadAccountPickerData(workspace._id);

    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }
    return NextResponse.json(result.data);
  }
}

const selectSchema = z.object({
  customerId: z.string().trim().min(1).max(32),
  loginCustomerId: z.string().trim().max(32).optional(),
});

/**
 * Record the chosen account.
 *
 * RE-AUTHORIZED, not trusted from the picker: `assertWorkspaceAccess` runs
 * again, and `setGoogleAdsAccount` filters on `workspaceId`, so a POST naming
 * another workspace's connection cannot land even if it got past this route.
 */
export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const userId = auth.session.staffUserId;

  {
    const workspace = auth.workspace;

    const parsed = selectSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: "Choose an account to use." }, { status: 400 });
    }

    const customerId = normalizeCustomerId(parsed.data.customerId);
    if (!isPlausibleCustomerId(customerId)) {
      return NextResponse.json(
        { error: "A Google Ads customer ID is 10 digits, e.g. 123-456-7890." },
        { status: 400 },
      );
    }

    const connection = await findGoogleConnection(workspace._id);
    if (!connection || !connection.refreshTokenEnc) {
      return NextResponse.json(
        { error: "Connect a Google account for this workspace first." },
        { status: 409 },
      );
    }

    const loginCustomerId = parsed.data.loginCustomerId
      ? normalizeCustomerId(parsed.data.loginCustomerId)
      : null;

    if (loginCustomerId && !isPlausibleCustomerId(loginCustomerId)) {
      return NextResponse.json({ error: "That manager ID is not valid." }, { status: 400 });
    }

    // A DIFFERENT Ads account invalidates the recorded Merchant Center choice:
    // it was made for the previous customer, and whether it is linked to this
    // one is unknown until the merchant checks again. Re-selecting the SAME
    // account keeps it.
    const customerChanged =
      connection.customerId.length > 0 && connection.customerId !== customerId;
    const resetMerchantSelection = customerChanged && Boolean(connection.merchantCenterId);

    const updated = await setGoogleAdsAccount({
      workspaceId: workspace._id,
      customerId,
      loginCustomerId,
      resetMerchantSelection,
      // Account NAME, CURRENCY and TIMEZONE are cached on the connection so a
      // dashboard load costs no API call — but reading them needs a GAQL query,
      // which is Step 5's surface. Left unset here rather than fabricated:
      // absent means NOT SOURCED, never "this account has no name".
      now: new Date(),
    });

    if (!updated) {
      return NextResponse.json({ error: "Workspace not found." }, { status: 404 });
    }

    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "connection.account_selected",
      outcome: "success",
      platform: "google",
      detail: { customerId, loginCustomerId, merchantSelectionCleared: resetMerchantSelection },
    });

    return NextResponse.json({ connection: toPublicGoogleConnection(updated) });
  }
}
