import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { listExternalAdGroups, setExternalAdGroupStatus } from "@/lib/google-ads/external-adgroups";
import { listExternalMetaAdSets, setExternalAdSetStatus } from "@/lib/meta-ads/external-adsets";

// Ported from the SaaS `app/api/workspaces/[id]/campaigns/discover/structure/route.ts` (Phase 7). Changed only where the
// conversion forces it: the workspace comes from the verified session (`requireWorkspace`,
// S3), authenticated FIRST, before the body or query is parsed; `id` below is that
// workspace's id, so every repo call is still workspace-scoped; actor ids are the Shopify
// staff `sub` (S6) — the SaaS fell back to the workspace owner, which does not exist here,
// so an absent `sub` records as "".

// ─────────────────────────────────────────────────────────────────────────────
// AD GROUPS (Google) / AD SETS (Meta) of a campaign that already exists on the
// connected account — list, and pause / enable one. A POST for every action (a
// metered read is never a page load); a status change needs `confirm: true`.
// Nothing is stored; one audit row per change.
// ─────────────────────────────────────────────────────────────────────────────

const id = z.string().regex(/^\d{1,32}$/);
const base = { platform: z.enum(["google", "meta"]), campaignId: id };

const bodySchema = z.discriminatedUnion("action", [
  z.object({ ...base, action: z.literal("list") }).strict(),
  z
    .object({
      ...base,
      action: z.enum(["pause", "enable"]),
      objectId: id,
      confirm: z.literal(true),
    })
    .strict(),
]);

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspaceId = auth.workspace._id;
  const actorUserId: string = auth.session.staffUserId ?? "";

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "That request was not valid. Nothing was changed." }, { status: 400 });
  }
  const body = parsed.data;

  const result =
    body.action === "list"
      ? body.platform === "google"
        ? await listExternalAdGroups(workspaceId, body.campaignId)
        : await listExternalMetaAdSets(workspaceId, body.campaignId)
      : body.platform === "google"
        ? await setExternalAdGroupStatus(workspaceId, body.campaignId, body.objectId, body.action, actorUserId)
        : await setExternalAdSetStatus(workspaceId, body.campaignId, body.objectId, body.action, actorUserId);

  if (result.ok) return NextResponse.json(result);
  return NextResponse.json({ ok: false, code: result.code, error: result.message }, { status: result.httpStatus });
}
