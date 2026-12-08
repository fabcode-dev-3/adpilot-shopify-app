import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { controlMetaCampaign } from "@/lib/meta-ads/campaign-controls";
import { appendAuditLog } from "@/lib/db/repo/audit";

// Ported from the SaaS `app/api/workspaces/[id]/meta-campaigns/[campaignId]/status/route.ts`
// (Phase 8). Changed only where the conversion forces it:
//   · S3: `currentUserId()` + `assertWorkspaceAccess(userId, id)` become
//     `requireWorkspace(request)` as the first statement, before the body is parsed.
//   · S6: the actor is the Shopify staff `sub`; an absent `sub` records as "".
// Validation, refusals, the audit row, statuses and messages are the SaaS's unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// PAUSE OR RESUME ONE LAUNCHED META CAMPAIGN — a manual press, never automatic.
//
// Meta first (live status read, then the write); the local status and the
// change log follow only a confirmed Meta success. See `campaign-controls.ts`.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ campaignId: string }> };

const bodySchema = z.object({ action: z.enum(["pause", "resume"]) });

export async function POST(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const userId = auth.session.staffUserId ?? "";
  const { campaignId } = await ctx.params;

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Say whether to pause or resume." }, { status: 400 });
  const { action } = parsed.data;

  const result = await controlMetaCampaign(workspace._id, campaignId, action, userId);

  await appendAuditLog({
    workspaceId: workspace._id,
    userId,
    action: action === "pause" ? "campaign.paused" : "campaign.resumed",
    outcome: result.ok ? "success" : "refused",
    platform: "meta",
    detail: { campaignId, changed: result.ok ? result.changed : false, code: result.ok ? null : result.code },
  });

  if (!result.ok) {
    return NextResponse.json({ error: result.message, code: result.code }, { status: result.httpStatus });
  }
  return NextResponse.json({ status: result.status, changed: result.changed, message: result.message });
}
