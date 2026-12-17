import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { controlLaunchedGoogleCampaign } from "@/lib/google-ads/campaign-controls";

// Ported from the SaaS `app/api/workspaces/[id]/campaigns/[campaignId]/control/route.ts`
// (Phase 7). Changed only where the conversion forces it: the workspace comes from the
// verified session (`requireWorkspace`, S3), authenticated before the body is parsed; the
// actor is the Shopify staff `sub` (S6). The SaaS fell back to the workspace owner when the
// session had no user id; there is no owner here, so an absent `sub` records as "".

// ─────────────────────────────────────────────────────────────────────────────
// POST — pause, resume, or change the daily budget of a campaign AutoAds AI LAUNCHED
// on Google Ads. A press, never a page load; resume and a budget change are
// confirmed by the screen before they get here.
//
// Google is changed first and the local record follows (D1) — see
// `controlLaunchedGoogleCampaign`. D53's deferral is lifted for this on the
// user's instruction; the Meta and existing-campaign equivalents already exist.
// ─────────────────────────────────────────────────────────────────────────────

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("pause") }).strict(),
  z.object({ action: z.literal("resume") }).strict(),
  z
    .object({ action: z.literal("budget"), dailyBudget: z.union([z.string().max(20), z.number()]) })
    .strict(),
]);

export async function POST(request: Request, ctx: { params: Promise<{ campaignId: string }> }) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const actorUserId = auth.session.staffUserId ?? "";
  const { campaignId } = await ctx.params;

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Choose pause, resume or a new daily budget." }, { status: 400 });
  }

  const result = await controlLaunchedGoogleCampaign(workspace._id, campaignId, parsed.data, actorUserId);
  if (!result.ok) {
    return NextResponse.json({ error: result.message, code: result.code }, { status: result.httpStatus });
  }
  return NextResponse.json({
    changed: result.changed,
    message: result.message,
    status: result.status ?? null,
    dailyBudgetMicros: result.dailyBudgetMicros ?? null,
  });
}
