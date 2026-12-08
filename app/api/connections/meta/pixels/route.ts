import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import type { WorkspaceAttrs } from "@/lib/db/models";
import { findMetaConnection, setMetaPixel } from "@/lib/db/repo/connections";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { toPublicMetaConnection } from "@/lib/workspace/serialize";
import { describeMetaConnection } from "@/lib/workspace/meta-connection-state";
import { listAdAccountPixels, listAdAccounts } from "@/lib/meta-ads/api";
import { selectedMetaPixel } from "@/lib/meta-ads/pixel";

// Ported from the SaaS `app/api/workspaces/[id]/connections/meta/pixels/route.ts` (Phase 6). Changes forced by
// S3/S6 only unless noted: the workspace comes from the verified session (`requireWorkspace`)
// and audit/provenance user ids are the Shopify staff `sub`.

// ─────────────────────────────────────────────────────────────────────────────
// THE META PIXEL for Sales — discovery and selection. Same shape as the ad
// account / Page picker:
//
//   GET    — the Pixels the CHOSEN ad account can use (`act_<id>/adspixels`).
//            TRANSIENT; a user-initiated read, never a page load. By default
//            the SAVED ad account; `?adAccountId=` names one the merchant has
//            picked but not saved yet, so the picker can load everything in
//            one click. That id must be one THIS credential returns — the same
//            check the compatibility and select routes make — so a crafted id
//            cannot probe another account.
//   POST   — record one, after RE-READING that list and confirming the id is in
//            it and not marked unavailable. A client-supplied id is never trusted.
//   DELETE — clear it. Traffic is unaffected either way.
//
// A permission refusal here stays LOCAL (`localPermissionFailures`): it is
// reported with its reason and never marks the Meta connection as broken.
// ─────────────────────────────────────────────────────────────────────────────

async function loadContext(workspace: WorkspaceAttrs) {
  const connection = await findMetaConnection(workspace._id);
  const view = describeMetaConnection(connection ? toPublicMetaConnection(connection) : null);
  return { workspace, connection, view };
}

/** Pixels are listed for an ad account, so one must be chosen and usable. */
function unavailableReason(
  connection: Awaited<ReturnType<typeof loadContext>>["connection"],
  view: Awaited<ReturnType<typeof loadContext>>["view"],
): string | null {
  if (!connection || !connection.adAccountId) {
    return "Choose the Meta ad account first — Pixels are listed for that ad account.";
  }
  if (view.needsReconnect) return view.detail;
  return null;
}

export async function GET(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;

  {
    const { workspace, connection, view } = await loadContext(auth.workspace);

    const requested = new URL(request.url).searchParams.get("adAccountId");
    let accountId: string;
    if (requested !== null) {
      if (!/^(act_)?\d{1,32}$/.test(requested)) {
        return NextResponse.json({ error: "That is not a Meta ad account ID." }, { status: 400 });
      }
      if (!connection || !view.accountPicker.available) {
        return NextResponse.json(
          { pixels: [], readable: false, reason: view.accountPicker.reason ?? view.detail },
          { status: 409 },
        );
      }
      accountId = requested.replace(/^act_/, "");
      // A client-named account is only read if this credential manages it.
      const accounts = await listAdAccounts(workspace._id);
      if (!accounts.ok) {
        return NextResponse.json({ pixels: [], readable: false, reason: accounts.message });
      }
      if (!accounts.value.some((candidate) => candidate.accountId === accountId)) {
        return NextResponse.json(
          { error: "That ad account is not one this Meta connection can manage." },
          { status: 404 },
        );
      }
    } else {
      const blocked = unavailableReason(connection, view);
      if (blocked || !connection?.adAccountId) {
        return NextResponse.json({ pixels: [], readable: false, reason: blocked }, { status: 409 });
      }
      accountId = connection.adAccountId.replace(/^act_/, "");
    }

    const result = await listAdAccountPixels(workspace._id, accountId);
    if (!result.ok) {
      // A FAILED READ IS NOT A FINDING: "could not read" is never "you have none".
      return NextResponse.json({
        pixels: [],
        readable: false,
        reason:
          result.classified.code === "permission_denied" ||
          result.classified.code === "insufficient_scope"
            ? "Meta did not let this connection list the ad account's Pixels. Check that " +
              "your Facebook account has access to the Pixel (dataset) in Business Settings, " +
              "and that it is shared with this ad account. Traffic campaigns are unaffected."
            : result.message,
      });
    }

    // The stored Pixel is "selected" only for the account it was verified for.
    const stored = connection ? selectedMetaPixel(connection) : null;
    const storedFor = connection?.adAccountId?.replace(/^act_/, "") ?? null;
    return NextResponse.json({
      pixels: result.value,
      readable: true,
      reason:
        result.value.length === 0
          ? "Meta returned no Pixels for this ad account. Create one in Meta Events Manager " +
            "(or share an existing one with this ad account), then load again."
          : null,
      selectedPixelId: stored && storedFor === accountId ? stored.pixelId : null,
    });
  }
}

const bodySchema = z.object({
  pixelId: z.string().trim().regex(/^\d{1,32}$/, "That is not a Meta Pixel ID."),
});

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const userId = auth.session.staffUserId;

  {
    const { workspace, connection, view } = await loadContext(auth.workspace);

    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message ?? "Choose a Pixel." },
        { status: 400 },
      );
    }

    const blocked = unavailableReason(connection, view);
    if (blocked || !connection?.adAccountId) {
      return NextResponse.json({ error: blocked }, { status: 409 });
    }

    // RE-READ, never trust the client: the id must be one THIS ad account lists.
    const result = await listAdAccountPixels(workspace._id, connection.adAccountId);
    if (!result.ok) {
      return NextResponse.json({ error: result.message }, { status: 502 });
    }
    const pixel = result.value.find((candidate) => candidate.id === parsed.data.pixelId);
    if (!pixel || pixel.unavailable) {
      await appendAuditLog({
        workspaceId: workspace._id,
        userId,
        action: "connection.account_selected",
        outcome: "refused",
        platform: "meta",
        detail: { reason: pixel ? "pixel_unavailable" : "pixel_not_accessible" },
      });
      return NextResponse.json(
        {
          error: pixel
            ? "Meta reports that Pixel as unavailable. Choose another, or check it in Events Manager."
            : "That Pixel is not one this ad account can use. Pick one from the list.",
        },
        { status: 409 },
      );
    }

    const updated = await setMetaPixel({
      workspaceId: workspace._id,
      pixelId: pixel.id,
      pixelName: pixel.name,
      adAccountId: connection.adAccountId,
      now: new Date(),
    });

    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "connection.account_selected",
      outcome: "success",
      platform: "meta",
      detail: { pixelId: pixel.id, adAccountId: connection.adAccountId },
    });

    return NextResponse.json({
      connection: updated ? toPublicMetaConnection(updated) : null,
    });
  }
}

export async function DELETE(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const userId = auth.session.staffUserId;

  {
    const { workspace } = await loadContext(auth.workspace);
    const updated = await setMetaPixel({ workspaceId: workspace._id, pixelId: null, now: new Date() });

    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "connection.account_selected",
      outcome: "success",
      platform: "meta",
      detail: { pixelId: null },
    });

    return NextResponse.json({ connection: updated ? toPublicMetaConnection(updated) : null });
  }
}
