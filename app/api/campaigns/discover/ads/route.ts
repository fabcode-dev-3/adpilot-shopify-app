import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { listExternalAds, updateExternalAdCopy } from "@/lib/google-ads/external-ads";

// Ported from the SaaS `app/api/workspaces/[id]/campaigns/discover/ads/route.ts` (Phase 7). Changed only where the
// conversion forces it: the workspace comes from the verified session (`requireWorkspace`,
// S3), authenticated FIRST, before the body or query is parsed; `id` below is that
// workspace's id, so every repo call is still workspace-scoped; actor ids are the Shopify
// staff `sub` (S6) — the SaaS fell back to the workspace owner, which does not exist here,
// so an absent `sub` records as "".

// ─────────────────────────────────────────────────────────────────────────────
// ADS — list and edit the copy of responsive search ads on a Google campaign that
// already exists on the connected account, including ones AutoAds AI did not create.
// A POST for every action (a metered read is never a page load). `update` changes
// the merchant's live ad and needs `confirm: true`. Nothing is stored; one audit row
// per change. Meta has no equivalent here.
// ─────────────────────────────────────────────────────────────────────────────

const id = z.string().regex(/^\d{1,20}$/);
const line = z.string().min(1).max(200);

const bodySchema = z.discriminatedUnion("action", [
  z.object({ platform: z.literal("google"), campaignId: id, action: z.literal("list") }).strict(),
  z
    .object({
      platform: z.literal("google"),
      campaignId: id,
      action: z.literal("update"),
      adId: id,
      headlines: z.array(line).max(15),
      descriptions: z.array(line).max(4),
      confirm: z.literal(true),
    })
    .strict(),
]);

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspaceId = auth.workspace._id;
  const actorUserId: string = auth.session.staffUserId ?? "";

  const raw = await request.json().catch(() => null);
  if (raw && typeof raw === "object" && (raw as { platform?: unknown }).platform === "meta") {
    return NextResponse.json({ error: "Editing ad copy is only available for Google Ads campaigns here." }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: "That request was not valid. Nothing was changed." }, { status: 400 });
  }
  const body = parsed.data;

  if (body.action === "list") {
    const result = await listExternalAds(workspaceId, body.campaignId);
    return result.ok
      ? NextResponse.json(result)
      : NextResponse.json({ ok: false, code: result.code, error: result.message }, { status: result.httpStatus });
  }

  const result = await updateExternalAdCopy(
    workspaceId,
    body.campaignId,
    body.adId,
    { headlines: body.headlines, descriptions: body.descriptions },
    actorUserId,
  );
  return result.ok
    ? NextResponse.json(result)
    : NextResponse.json({ ok: false, code: result.code, error: result.message, problems: result.problems }, { status: result.httpStatus });
}
