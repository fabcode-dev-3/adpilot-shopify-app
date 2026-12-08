import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findMetaConnection, setMetaAccount } from "@/lib/db/repo/connections";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { toPublicMetaConnection } from "@/lib/workspace/serialize";
import { describeMetaConnection } from "@/lib/workspace/meta-connection-state";
import { listAdAccounts, listPages, readAdAccount } from "@/lib/meta-ads/api";
import { pickerCompatibility } from "@/lib/meta-ads/asset-check";

// Ported from the SaaS `app/api/workspaces/[id]/connections/meta/select/route.ts` (Phase 6). Changes forced by
// S3/S6 only unless noted: the workspace comes from the verified session (`requireWorkspace`)
// and audit/provenance user ids are the Shopify staff `sub`.

/**
 * Meta ad-account and Page ids as Meta writes them.
 *
 * An ad account id is digits, optionally with the `act_` prefix Meta uses in
 * resource paths; a Page id is digits. Validated so a crafted value cannot be
 * concatenated into a Graph path — `readAdAccount` builds a path from this.
 */
const bodySchema = z.object({
  adAccountId: z
    .string()
    .trim()
    .regex(/^(act_)?\d{1,32}$/, "That is not a Meta ad account ID."),
  pageId: z.string().trim().regex(/^\d{1,32}$/, "That is not a Meta Page ID."),
});

/**
 * Record which ad account and Page this Workspace uses.
 *
 * **BOTH IDS ARE VERIFIED AGAINST THE CREDENTIAL BEFORE THEY ARE STORED**, and
 * that is the whole substance of this route. A merchant could otherwise post an
 * ad account id their token cannot manage — or one belonging to somebody else
 * entirely — and the connection would look complete until the first campaign
 * launch failed with a permission error nobody could explain.
 *
 * So the id must appear in the list the credential itself returns. That is a
 * stronger check than "does it exist": it proves THIS Workspace's credential
 * can manage THAT account, which is exactly the claim the connection makes.
 *
 * Both pickers are recorded in ONE write. A half-set connection
 * (`connected_no_page`) is a legitimate state the machine reports, but there is
 * no reason to create one from here when both values arrive together.
 */
export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const userId = auth.session.staffUserId;

  {
    const workspace = auth.workspace;

    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message ?? "Check the selection." },
        { status: 400 },
      );
    }

    const connection = await findMetaConnection(workspace._id);
    const view = describeMetaConnection(
      connection ? toPublicMetaConnection(connection) : null,
    );

    if (!view.accountPicker.available) {
      return NextResponse.json({ error: view.accountPicker.reason }, { status: 409 });
    }

    const adAccountId = parsed.data.adAccountId.replace(/^act_/, "");
    const pageId = parsed.data.pageId;

    // ── the ad account must be one THIS credential can manage ─────────────
    const accounts = await listAdAccounts(workspace._id);
    if (!accounts.ok) {
      // A read failure is not a finding: we cannot confirm the choice, so we
      // refuse to record it rather than storing something unverified.
      return NextResponse.json({ error: accounts.message }, { status: 502 });
    }

    const match = accounts.value.find((account) => account.accountId === adAccountId);
    if (!match) {
      await appendAuditLog({
        workspaceId: workspace._id,
        userId,
        action: "connection.account_selected",
        outcome: "refused",
        platform: "meta",
        detail: { reason: "ad_account_not_accessible" },
      });
      return NextResponse.json(
        {
          error:
            "That ad account is not one this Meta connection can manage. Pick one from " +
            "the list.",
        },
        { status: 409 },
      );
    }

    // ── the Page must be one this credential can use ──────────────────────
    const pages = await listPages(workspace._id);
    if (!pages.ok) {
      return NextResponse.json({ error: pages.message }, { status: 502 });
    }
    const page = pages.value.find((candidate) => candidate.id === pageId);
    if (!page) {
      await appendAuditLog({
        workspaceId: workspace._id,
        userId,
        action: "connection.account_selected",
        outcome: "refused",
        platform: "meta",
        detail: { reason: "page_not_accessible" },
      });
      return NextResponse.json(
        {
          error:
            "That Page is not one this Meta connection can use. Pick one from the list.",
        },
        { status: 409 },
      );
    }

    // ── the PAIR must be one Meta says can work together ─────────────────
    //
    // Judged from Meta's own relationship edges (promote_pages, the ad
    // account's Business's owned/client Pages) and the user's Page tasks —
    // never from names. An `incompatible` pair is refused here so it is never
    // saved; an `unconfirmed` one (a read failed) is saved with a warning,
    // because a failed read is not a finding and Meta checks again at launch.
    const compatibility = await pickerCompatibility({ workspaceId: workspace._id, account: match, pages: [page] });
    const pair = compatibility.pages[0];
    if (pair.verdict === "incompatible") {
      await appendAuditLog({
        workspaceId: workspace._id,
        userId,
        action: "connection.account_selected",
        outcome: "refused",
        platform: "meta",
        detail: { reason: "incompatible_assets", relationship: pair.relationship },
      });
      return NextResponse.json({ error: pair.message, relationship: pair.relationship }, { status: 409 });
    }
    // The ad account's own status does not stop it being SAVED — the merchant
    // may settle a balance later — but it is said now, and it blocks the launch.
    const warnings = [
      ...(compatibility.status?.message ? [compatibility.status.message] : []),
      ...(pair.verdict === "unconfirmed" ? [pair.message] : []),
    ];

    // The cached account context comes from a fresh read of the chosen account
    // rather than from the list row, so `currencyCode` and `timeZone` are the
    // account's own values at the moment it was selected. §3.5.2 classes them
    // PERSIST (display-only config); `timeZone` is what makes day bucketing
    // correct later, exactly as on the Google side.
    const detail = await readAdAccount(workspace._id, adAccountId);
    const context = detail.ok ? detail.value : match;

    const updated = await setMetaAccount({
      workspaceId: workspace._id,
      adAccountId,
      pageId,
      currencyCode: context.currencyCode,
      timeZone: context.timeZone,
      accountName: context.name,
      now: new Date(),
    });

    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "connection.account_selected",
      outcome: "success",
      platform: "meta",
      // The chosen ids — §3.6.4 requires picker selections to be recorded.
      detail: { adAccountId, pageId, contextReadable: detail.ok },
    });

    return NextResponse.json({
      connection: updated ? toPublicMetaConnection(updated) : null,
      view: updated ? describeMetaConnection(toPublicMetaConnection(updated)) : null,
      warnings,
    });
  }
}
