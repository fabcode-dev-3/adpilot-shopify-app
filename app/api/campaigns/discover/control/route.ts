import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { changeExternalGoogleBudget, controlExternalGoogleCampaign } from "@/lib/google-ads/external-controls";
import { changeExternalMetaBudget, controlExternalMetaCampaign } from "@/lib/meta-ads/external-controls";

// Ported from the SaaS `app/api/workspaces/[id]/campaigns/discover/control/route.ts` (Phase 7). Changed only where the
// conversion forces it: the workspace comes from the verified session (`requireWorkspace`,
// S3), authenticated FIRST, before the body or query is parsed; `id` below is that
// workspace's id, so every repo call is still workspace-scoped; actor ids are the Shopify
// staff `sub` (S6) — the SaaS fell back to the workspace owner, which does not exist here,
// so an absent `sub` records as "".

// ─────────────────────────────────────────────────────────────────────────────
// CONTROL — pause, resume or change the daily budget of a campaign that already
// exists on the connected ad account, including ones AutoAds AI did not create.
//
// A MUTATION ON THE MERCHANT'S REAL ACCOUNT, so:
//   · `confirm: true` is REQUIRED in the body — an accidental or scripted call
//     without it is refused before any platform call;
//   · the platform is written FIRST and nothing is stored locally (the campaign
//     is not adopted into our database — see the two control modules);
//   · every outcome writes one audit row;
//   · there is NO automatic caller. This only ever runs from a press.
// ─────────────────────────────────────────────────────────────────────────────

const bodySchema = z
  .object({
    platform: z.enum(["google", "meta"]),
    campaignId: z.string().regex(/^\d{1,32}$/),
    action: z.enum(["pause", "resume", "budget"]),
    dailyBudget: z.union([z.string().max(32), z.number()]).optional(),
    confirm: z.literal(true),
  })
  .strict();

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const actorUserId: string = auth.session.staffUserId ?? "";

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "That request was not valid. Nothing was changed." }, { status: 400 });
  }
  const { platform, campaignId, action, dailyBudget } = parsed.data;
  if (action === "budget" && dailyBudget === undefined) {
    return NextResponse.json({ error: "Enter a daily budget." }, { status: 400 });
  }

  const result =
    platform === "google"
      ? action === "budget"
        ? await changeExternalGoogleBudget(id, campaignId, dailyBudget, actorUserId)
        : await controlExternalGoogleCampaign(id, campaignId, action, actorUserId)
      : action === "budget"
        ? await changeExternalMetaBudget(id, campaignId, dailyBudget, actorUserId)
        : await controlExternalMetaCampaign(id, campaignId, action, actorUserId);

  if (!result.ok) {
    return NextResponse.json({ ok: false, code: result.code, error: result.message }, { status: result.httpStatus });
  }
  return NextResponse.json({ ...result, platform, campaignId });
}
