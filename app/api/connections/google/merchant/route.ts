import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findGoogleConnection, setMerchantCenterId } from "@/lib/db/repo/connections";
import { loadMerchantDetection } from "@/lib/google-merchant/load-detection";
import {
  merchantSelectionVerdict,
  normalizeMerchantCenterId,
} from "@/lib/google-merchant/detection";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { toPublicGoogleConnection } from "@/lib/workspace/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/connections/google/merchant/route.ts` (Phase 6). Changes forced by
// S3/S6 only unless noted: the workspace comes from the verified session (`requireWorkspace`)
// and audit/provenance user ids are the Shopify staff `sub`.

// ─────────────────────────────────────────────────────────────────────────────
// The workspace's Merchant Center ACCOUNT.
//
//   GET  — DETECT the Merchant Center accounts linked to the SELECTED Google Ads
//          customer (live; spends one Ads read, plus one Merchant API read only
//          when the `content` grant exists). The list is TRANSIENT.
//   POST — CHOOSE one of the detected accounts. The server RE-DETECTS rather
//          than trusting the picker, and stamps `merchantLinkVerifiedAt` only
//          when Google Ads itself reported the link.
//   PUT  — MANUAL ENTRY, the fallback when detection cannot be read. Recorded
//          UNVERIFIED: nothing here confirms the link.
//   DELETE — clear the recorded id. Never touches the `content` credential.
//
// KNOWING THE ID IS NOT THE SAME AS BEING ABLE TO READ THE FEED. The id lives
// here; the `content` consent is a separate credential. `describeGoogleConnection`
// reports `id_only_no_consent` for the state where one exists without the other,
// so Shopping can never look available against a credential that cannot serve it.
// ─────────────────────────────────────────────────────────────────────────────

const putSchema = z.object({
  // Merchant Center account ids are numeric. An `accounts/` prefix is accepted
  // and stripped, because that is the form the Merchant API itself returns and
  // a user copying from a URL should not have to know the difference.
  merchantCenterId: z.string().trim().min(1).max(40),
});

/**
 * Detect the Merchant Center accounts linked to the selected Ads customer.
 *
 * Same function the picker PAGE calls, so the two cannot disagree. A failed
 * read is 200 with `state: "unreadable"` — never an empty "none" answer.
 */
export async function GET(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;

  {
    const workspace = auth.workspace;
    const result = await loadMerchantDetection(workspace._id);
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }
    return NextResponse.json({ detection: result.detection });
  }
}

const postSchema = z.object({ merchantCenterId: z.string().trim().min(1).max(40) });

/** Choose one of the DETECTED accounts. */
export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const userId = auth.session.staffUserId;

  {
    const workspace = auth.workspace;

    const parsed = postSchema.safeParse(await request.json().catch(() => null));
    const merchantCenterId = parsed.success
      ? normalizeMerchantCenterId(parsed.data.merchantCenterId)
      : null;
    if (!merchantCenterId) {
      return NextResponse.json({ error: "Choose a Merchant Center account." }, { status: 400 });
    }

    const detected = await loadMerchantDetection(workspace._id);
    if (!detected.ok) {
      return NextResponse.json({ error: detected.error }, { status: detected.status });
    }

    const verdict = merchantSelectionVerdict(detected.detection, merchantCenterId);
    if (!verdict.ok) {
      return NextResponse.json({ error: verdict.reason }, { status: 409 });
    }

    const now = new Date();
    const updated = await setMerchantCenterId({
      workspaceId: workspace._id,
      merchantCenterId,
      linkVerifiedAt: verdict.linkVerified ? now : null,
      now,
    });
    if (!updated) return NextResponse.json({ error: "Workspace not found." }, { status: 404 });

    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "connection.account_selected",
      outcome: "success",
      platform: "google",
      detail: {
        merchantCenterId,
        customerId: detected.detection.customerId,
        verified: verdict.linkVerified,
        source: "detected",
      },
    });

    return NextResponse.json({ connection: toPublicGoogleConnection(updated) });
  }
}

export async function PUT(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const userId = auth.session.staffUserId;

  {
    const workspace = auth.workspace;

    const parsed = putSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: "Enter a Merchant Center account ID." }, { status: 400 });
    }

    const merchantCenterId = normalizeMerchantCenterId(parsed.data.merchantCenterId);
    if (!merchantCenterId) {
      return NextResponse.json(
        { error: "A Merchant Center account ID is numeric, e.g. 5790336351." },
        { status: 400 },
      );
    }

    const connection = await findGoogleConnection(workspace._id);
    if (!connection || !connection.refreshTokenEnc) {
      return NextResponse.json(
        {
          error:
            "Connect Google Ads first. Merchant Center is recorded against an existing " +
            "Google connection.",
        },
        { status: 409 },
      );
    }

    const updated = await setMerchantCenterId({
      workspaceId: workspace._id,
      merchantCenterId,
      // NOT set: `merchantLinkVerifiedAt` would claim we confirmed the link,
      // and nothing here confirms anything. Absent means NOT SOURCED.
      linkVerifiedAt: null,
      now: new Date(),
    });

    if (!updated) return NextResponse.json({ error: "Workspace not found." }, { status: 404 });

    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "workspace.updated",
      outcome: "success",
      platform: "google",
      detail: { merchantCenterId, verified: false, source: "manual" },
    });

    return NextResponse.json({
      connection: toPublicGoogleConnection(updated),
      note:
        "Recorded. Reading the product feed needs a separate permission, which is " +
        "requested only when you use Shopping or Performance Max.",
    });
  }
}

/** Clear the recorded id. Does not touch the `content` credential. */
export async function DELETE(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const userId = auth.session.staffUserId;

  {
    const workspace = auth.workspace;

    const updated = await setMerchantCenterId({
      workspaceId: workspace._id,
      merchantCenterId: null,
      now: new Date(),
    });

    if (!updated) return NextResponse.json({ error: "Workspace not found." }, { status: 404 });

    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "workspace.updated",
      outcome: "success",
      platform: "google",
      detail: { merchantCenterId: null },
    });

    return NextResponse.json({ connection: toPublicGoogleConnection(updated) });
  }
}
