import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { listExternalAdSets, updateExternalAdSetTargeting } from "@/lib/meta-ads/external-targeting";

// Ported from the SaaS `app/api/workspaces/[id]/campaigns/discover/targeting/route.ts` (Phase 7). Changed only where the
// conversion forces it: the workspace comes from the verified session (`requireWorkspace`,
// S3), authenticated FIRST, before the body or query is parsed; `id` below is that
// workspace's id, so every repo call is still workspace-scoped; actor ids are the Shopify
// staff `sub` (S6) — the SaaS fell back to the workspace owner, which does not exist here,
// so an absent `sub` records as "".

// ─────────────────────────────────────────────────────────────────────────────
// AD-SET TARGETING — list and edit age, gender and countries on the ad sets of a
// Meta campaign that already exists on the connected account, including ones
// AutoAds AI did not create. A POST for every action (a metered read is never a page
// load). `update` changes a merchant's live audience and needs `confirm: true`.
// Nothing is stored; one audit row per change. Google has no equivalent here.
// ─────────────────────────────────────────────────────────────────────────────

const id = z.string().regex(/^\d{1,32}$/);

const bodySchema = z.discriminatedUnion("action", [
  z.object({ platform: z.literal("meta"), campaignId: id, action: z.literal("list") }).strict(),
  z
    .object({
      platform: z.literal("meta"),
      campaignId: id,
      action: z.literal("update"),
      adSetId: id,
      ageMin: z.number().int().min(13).max(65).optional(),
      ageMax: z.number().int().min(13).max(65).optional(),
      gender: z.enum(["all", "male", "female"]).optional(),
      countries: z.array(z.string().min(2).max(2)).min(1).max(25).optional(),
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
  if (raw && typeof raw === "object" && (raw as { platform?: unknown }).platform === "google") {
    return NextResponse.json({ error: "Editing ad-set targeting is only available for Meta campaigns." }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: "That request was not valid. Nothing was changed." }, { status: 400 });
  }
  const body = parsed.data;

  if (body.action === "list") {
    const result = await listExternalAdSets(workspaceId, body.campaignId);
    return result.ok
      ? NextResponse.json(result)
      : NextResponse.json({ ok: false, code: result.code, error: result.message }, { status: result.httpStatus });
  }

  const result = await updateExternalAdSetTargeting(
    workspaceId,
    body.campaignId,
    body.adSetId,
    { ageMin: body.ageMin, ageMax: body.ageMax, gender: body.gender, countries: body.countries },
    actorUserId,
  );
  return result.ok
    ? NextResponse.json(result)
    : NextResponse.json({ ok: false, code: result.code, error: result.message }, { status: result.httpStatus });
}
