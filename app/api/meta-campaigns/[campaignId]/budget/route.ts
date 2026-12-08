import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { changeMetaCampaignBudget } from "@/lib/meta-ads/budget-controls";
import { appendAuditLog } from "@/lib/db/repo/audit";

// Ported from the SaaS `app/api/workspaces/[id]/meta-campaigns/[campaignId]/budget/route.ts`
// (Phase 8). Changed only where the conversion forces it:
//   · S3: `currentUserId()` + `assertWorkspaceAccess(userId, id)` become
//     `requireWorkspace(request)` as the first statement, before the body is parsed; the
//     workspace is the verified session's.
//   · S6: the actor is the Shopify staff `sub`; an absent `sub` records as "" (there is no
//     owner to fall back to).
// Validation, refusals, the audit row, statuses and messages are the SaaS's unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// CHANGE ONE LAUNCHED META CAMPAIGN'S DAILY BUDGET — a manual press only.
// Live budget read, drift check and step cap BEFORE the Meta write; the local
// record and the change log follow only a confirmed Meta success.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ campaignId: string }> };

/** The amount in the account's MAJOR units, as typed ("250" or "250.50"). */
const bodySchema = z.object({ dailyBudget: z.string().trim().min(1).max(20) });

export async function POST(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const userId = auth.session.staffUserId ?? "";
  const { campaignId } = await ctx.params;

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Enter a daily budget." }, { status: 400 });

  const result = await changeMetaCampaignBudget(workspace._id, campaignId, parsed.data.dailyBudget, userId);

  await appendAuditLog({
    workspaceId: workspace._id,
    userId,
    action: "campaign.budget_changed",
    outcome: result.ok ? "success" : "refused",
    platform: "meta",
    detail: result.ok
      ? { campaignId, changed: result.changed, fromMinorUnits: result.fromMinorUnits, toMinorUnits: result.toMinorUnits, currencyCode: result.currencyCode }
      : { campaignId, code: result.code },
  });

  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.httpStatus });
  return NextResponse.json(result);
}
