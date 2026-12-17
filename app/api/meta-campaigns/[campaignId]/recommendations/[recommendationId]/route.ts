import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findMetaCampaign } from "@/lib/db/repo/meta-campaigns";
import { decideMetaRecommendation, findMetaRecommendation } from "@/lib/db/repo/meta-recommendations";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { serializeDoc } from "@/lib/db/serialize";
import { applyMetaRecommendation, isActionableRecommendation } from "@/lib/meta-ads/recommendation-apply";

// Ported from the SaaS
// `app/api/workspaces/[id]/meta-campaigns/[campaignId]/recommendations/[recommendationId]/route.ts`
// (Phase 8). Changed only where the conversion forces it:
//   · S3: `currentUserId()` + `assertWorkspaceAccess(userId, id)` become
//     `requireWorkspace(request)` as the first statement, before the body is parsed.
//   · S6: the actor / `decidedByUserId` is the Shopify staff `sub`; an absent `sub` records as "".
// The decision rules, the atomic update, refusals, audit rows and messages are the SaaS's.

// ─────────────────────────────────────────────────────────────────────────────
// DECIDE ONE META RECOMMENDATION.
//
//   apply    budget recommendations only — runs Phase 3B's real budget path;
//            marked `applied` ONLY after Meta confirms (`recommendation-apply.ts`)
//   approve  advisory types only — records agreement, applies NOTHING
//   dismiss  any pending recommendation
// The decision is an ATOMIC conditional update on `status: "pending"`, so two
// concurrent presses decide it exactly once; the second gets a 409.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ campaignId: string; recommendationId: string }> };

const bodySchema = z.object({ action: z.enum(["apply", "approve", "dismiss"]) });

export async function PATCH(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const userId = auth.session.staffUserId ?? "";
  const { campaignId, recommendationId } = await ctx.params;

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Say whether to approve or dismiss." }, { status: 400 });
  }

  const campaign = await findMetaCampaign(workspace._id, campaignId);
  if (!campaign) return NextResponse.json({ error: "That Meta campaign was not found." }, { status: 404 });

  if (parsed.data.action === "apply") {
    const applied = await applyMetaRecommendation(workspace._id, campaign._id, recommendationId, userId);
    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "campaign.recommendation_decided",
      outcome: applied.ok ? "success" : "refused",
      platform: "meta",
      detail: { campaignId: campaign._id, recommendationId, decision: "apply", applied: applied.ok, code: applied.ok ? null : applied.code },
    });
    if (!applied.ok) {
      return NextResponse.json({ error: applied.message, code: applied.code, status: applied.status }, { status: applied.httpStatus });
    }
    return NextResponse.json({ status: applied.status, message: applied.message });
  }

  // A budget recommendation has a real action — "approve" would record
  // agreement without doing it, which reads as done. It is applied or dismissed.
  if (parsed.data.action === "approve") {
    const existing = await findMetaRecommendation(workspace._id, campaign._id, recommendationId);
    if (existing && isActionableRecommendation(existing)) {
      return NextResponse.json(
        { error: "This recommendation can be applied to Meta. Use Apply, or Dismiss it." },
        { status: 400 },
      );
    }
  }

  const decision = parsed.data.action === "approve" ? "approved" : "dismissed";
  const decided = await decideMetaRecommendation(workspace._id, {
    campaignId: campaign._id,
    recommendationId,
    decision,
    userId,
    now: new Date(),
  });

  if (!decided) {
    const existing = await findMetaRecommendation(workspace._id, campaign._id, recommendationId);
    if (!existing) return NextResponse.json({ error: "That recommendation was not found." }, { status: 404 });
    return NextResponse.json(
      { error: `This recommendation is already ${existing.status}.`, status: existing.status },
      { status: 409 },
    );
  }

  await appendAuditLog({
    workspaceId: workspace._id,
    userId,
    action: "campaign.recommendation_decided",
    outcome: "success",
    platform: "meta",
    detail: { campaignId: campaign._id, recommendationId, rule: decided.rule, decision, applied: false },
  });

  return NextResponse.json({
    recommendation: serializeDoc(decided),
    message:
      decision === "approved"
        ? "Recorded. Nothing was changed on Meta — AutoAds AI does not apply recommendations yet."
        : "Dismissed. It will not be proposed again for the same figures.",
  });
}
