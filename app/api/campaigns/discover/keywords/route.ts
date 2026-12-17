import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { addExternalKeywords, changeExternalKeywords, listExternalKeywords } from "@/lib/google-ads/external-keywords";
import { KEYWORD_MATCH_TYPE_VALUES } from "@/lib/domain/vocabulary";

// Ported from the SaaS `app/api/workspaces/[id]/campaigns/discover/keywords/route.ts` (Phase 7). Changed only where the
// conversion forces it: the workspace comes from the verified session (`requireWorkspace`,
// S3), authenticated FIRST, before the body or query is parsed; `id` below is that
// workspace's id, so every repo call is still workspace-scoped; actor ids are the Shopify
// staff `sub` (S6) — the SaaS fell back to the workspace owner, which does not exist here,
// so an absent `sub` records as "".

// ─────────────────────────────────────────────────────────────────────────────
// KEYWORDS — list, pause / enable, remove and add on a Google campaign that
// already exists on the connected account, including ones AutoAds AI did not create.
//
// A POST for every action (a metered platform read is never a page load).
//   · `list` reads live and changes nothing.
//   · everything else changes the merchant's account, so it needs `confirm: true`.
// Nothing is stored; one audit row is written per change. Meta has no equivalent.
// ─────────────────────────────────────────────────────────────────────────────

const id = z.string().regex(/^\d{1,20}$/);
const base = { platform: z.literal("google"), campaignId: id };

const bodySchema = z.discriminatedUnion("action", [
  z.object({ ...base, action: z.literal("list") }).strict(),
  z
    .object({
      ...base,
      action: z.enum(["pause", "enable", "remove"]),
      criterionIds: z.array(id).min(1).max(20),
      confirm: z.literal(true),
    })
    .strict(),
  z
    .object({
      ...base,
      action: z.literal("add"),
      items: z
        .array(z.object({ adGroupId: id, text: z.string().min(1).max(120), matchType: z.enum(KEYWORD_MATCH_TYPE_VALUES) }).strict())
        .min(1)
        .max(20),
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
    return NextResponse.json({ error: "Editing keywords is only available for Google Ads campaigns." }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: "That request was not valid. Nothing was changed." }, { status: 400 });
  }
  const body = parsed.data;

  if (body.action === "list") {
    const result = await listExternalKeywords(workspaceId, body.campaignId);
    return result.ok
      ? NextResponse.json(result)
      : NextResponse.json({ ok: false, code: result.code, error: result.message }, { status: result.httpStatus });
  }

  if (body.action === "add") {
    const result = await addExternalKeywords(workspaceId, body.campaignId, body.items, actorUserId);
    if (result.ok) return NextResponse.json(result);
    return NextResponse.json(
      { ok: false, code: result.code, error: result.message, rejected: result.rejected },
      { status: result.httpStatus },
    );
  }

  const result = await changeExternalKeywords(workspaceId, body.campaignId, body.action, body.criterionIds, actorUserId);
  return result.ok
    ? NextResponse.json(result)
    : NextResponse.json({ ok: false, code: result.code, error: result.message }, { status: result.httpStatus });
}
