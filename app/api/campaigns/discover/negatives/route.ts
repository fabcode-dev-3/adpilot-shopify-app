import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import {
  addExternalNegatives,
  listExternalNegatives,
  removeExternalNegatives,
} from "@/lib/google-ads/external-negatives";
import { KEYWORD_MATCH_TYPE_VALUES } from "@/lib/domain/vocabulary";

// Ported from the SaaS `app/api/workspaces/[id]/campaigns/discover/negatives/route.ts` (Phase 7). Changed only where the
// conversion forces it: the workspace comes from the verified session (`requireWorkspace`,
// S3), authenticated FIRST, before the body or query is parsed; `id` below is that
// workspace's id, so every repo call is still workspace-scoped; actor ids are the Shopify
// staff `sub` (S6) — the SaaS fell back to the workspace owner, which does not exist here,
// so an absent `sub` records as "".

// ─────────────────────────────────────────────────────────────────────────────
// NEGATIVES — read, add and remove CAMPAIGN-LEVEL negative keywords on a Google
// campaign that already exists on the connected account, including ones AutoAds AI
// did not create.
//
// A POST for every action (a metered platform read is never a page load).
//   · `list` reads live and changes nothing.
//   · `add` / `remove` change the merchant's account, so they need `confirm: true`
//     — an accidental or scripted call without it is refused before any platform call.
// Nothing is stored; one audit row is written per change. There is no automatic
// caller. Meta has no equivalent here.
// ─────────────────────────────────────────────────────────────────────────────

const campaignId = z.string().regex(/^\d{1,20}$/);

const bodySchema = z.discriminatedUnion("action", [
  z.object({ platform: z.literal("google"), campaignId, action: z.literal("list") }).strict(),
  z
    .object({
      platform: z.literal("google"),
      campaignId,
      action: z.literal("add"),
      items: z
        .array(z.object({ text: z.string().min(1).max(120), matchType: z.enum(KEYWORD_MATCH_TYPE_VALUES) }).strict())
        .min(1)
        .max(20),
      confirm: z.literal(true),
    })
    .strict(),
  z
    .object({
      platform: z.literal("google"),
      campaignId,
      action: z.literal("remove"),
      criterionIds: z.array(z.string().regex(/^\d{1,20}$/)).min(1).max(20),
      confirm: z.literal(true),
    })
    .strict(),
]);

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const actorUserId: string = auth.session.staffUserId ?? "";

  const raw = await request.json().catch(() => null);
  if (raw && typeof raw === "object" && (raw as { platform?: unknown }).platform === "meta") {
    return NextResponse.json({ error: "Editing negative keywords is only available for Google Ads campaigns." }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: "That request was not valid. Nothing was changed." }, { status: 400 });
  }
  const body = parsed.data;

  if (body.action === "list") {
    const result = await listExternalNegatives(id, body.campaignId);
    return result.ok
      ? NextResponse.json(result)
      : NextResponse.json({ ok: false, code: result.code, error: result.message }, { status: result.httpStatus });
  }

  if (body.action === "add") {
    const result = await addExternalNegatives(id, body.campaignId, body.items, actorUserId);
    if (result.ok) return NextResponse.json(result);
    return NextResponse.json(
      {
        ok: false,
        code: result.code,
        error: result.message,
        // Each refusal names WHY and quotes the merchant's own keywords it would have blocked.
        rejected: result.rejected?.map((r) => ({
          text: r.text,
          matchType: r.matchType,
          rejection: r.rejection,
          message: r.message,
          examples: r.examples,
        })),
      },
      { status: result.httpStatus },
    );
  }

  const result = await removeExternalNegatives(id, body.campaignId, body.criterionIds, actorUserId);
  return result.ok
    ? NextResponse.json(result)
    : NextResponse.json({ ok: false, code: result.code, error: result.message }, { status: result.httpStatus });
}
