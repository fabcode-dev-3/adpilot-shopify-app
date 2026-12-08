// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-images/product-photo/route.ts`
// (Phase 8). Changed only where the conversion forces it (S3/S6): it runs `requireWorkspace(request)`
// as the first statement (the verified session token, never a URL id), `params` no longer carries a
// workspace `id`, and audit/provenance user ids are the Shopify staff `sub`. Validation, refusals,
// repos, enqueue, audit, status codes and messages are the SaaS's.
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { findMetaAdPlan, setMetaAdSettings } from "@/lib/db/repo/meta-ad-plans";
import { findShopifyProductForWorkspace } from "@/lib/db/repo/shopify-products";
import { adFormatFromRow, validateAdFormat } from "@/lib/meta-ads/ad-format";
import { selectProductPhoto, releaseProductPhoto } from "@/lib/meta-ads/product-photo-selection";
import { appendAuditLog } from "@/lib/db/repo/audit";

// ─────────────────────────────────────────────────────────────────────────────
// WHICH OF A PRODUCT'S OWN PHOTOS THIS CARD SHOWS.
//
// ── IT WRITES THE FIELD THAT ALREADY EXISTS ──
//
// `AdCard.imageUrl` has recorded this since the format arrived, it is validated
// against the `ShopifyProduct` row on the ad's own save, and it already survives
// a refresh. So this route is a NARROWER DOOR ONTO THE SAME FIELD, not a second
// place the choice lives — the Ad Images screen edits one card's photo without
// having to send the whole ad back.
//
// ── THE SAME VALIDATOR THE AD'S OWN SAVE RUNS ──
//
// `validateAdFormat` with the same workspace-scoped catalogue, so a picture that
// is not one of THAT product's own photos is refused here exactly as it is
// there. One rule, two doors; the rule is not restated.
//
// ── NO URL FROM A REQUEST IS EVER STORED UNCHECKED ──
//
// The chosen URL must appear on the product row this workspace holds. A client
// cannot name an image on somebody else's product, an image that has been
// removed from the store, or a URL of its own invention.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string }> };

const bodySchema = z.object({
  shopifyProductRef: z.string().trim().min(1).max(200),
  /** Null clears the choice, which means "the product's first photo". */
  imageUrl: z.string().trim().min(1).max(2000).nullable(),
});

export async function PATCH(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const userId = auth.session.staffUserId;
  const { metaPipelineId } = await ctx.params;

  const pipeline = await findMetaPipeline(workspace._id, metaPipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This Meta campaign was not found." }, { status: 404 });
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Say which photo to use." }, { status: 400 });
  }
  const { shopifyProductRef, imageUrl } = parsed.data;

  const format = adFormatFromRow(await findMetaAdPlan(workspace._id, metaPipelineId));
  const index = format.cards.findIndex((card) => card.shopifyProductRef === shopifyProductRef);
  if (index === -1) {
    return NextResponse.json(
      {
        error:
          "That product is not one of this ad's own products. Choose its products on the " +
          "Ad step first.",
      },
      { status: 400 },
    );
  }

  const cards = format.cards.map((card, position) =>
    position === index ? { ...card, imageUrl } : card,
  );

  // EVERY CARD'S PRODUCT BECOMES A ROW before anything is stored — the same
  // workspace-scoped read the ad's save performs, and the same catalogue the
  // validator checks the chosen picture against.
  const refs = [...new Set(cards.map((card) => card.shopifyProductRef))];
  const rows = (
    await Promise.all(refs.map((ref) => findShopifyProductForWorkspace(workspace._id, ref)))
  ).filter((row): row is NonNullable<typeof row> => row !== null);
  const known = new Map(
    rows.map((row) => [row._id, row.images.map((image) => image.url)] as const),
  );

  const problems = validateAdFormat({ format: format.format, cards }, known);
  if (problems.length > 0) {
    return NextResponse.json(
      { error: problems[0].message, field: problems[0].field, cardIndex: problems[0].index },
      { status: 400 },
    );
  }

  // ── MAKE THE CHOSEN PHOTO SENDABLE, BEFORE THE CHOICE IS SAVED ──────────
  //
  // A Shopify URL on the card is not something the launch can send, so the
  // photo is copied in as this card's own stored image first. If that fails,
  // the reason is returned and NOTHING is saved — the card keeps its previous
  // state and the launch blocker stays, explained.
  let selection: Awaited<ReturnType<typeof selectProductPhoto>> | null = null;
  if (imageUrl !== null) {
    const product = rows.find((row) => row._id === shopifyProductRef);
    if (!product) {
      return NextResponse.json(
        { error: "That product is no longer in your synced catalogue. Sync your store again." },
        { status: 409 },
      );
    }
    selection = await selectProductPhoto({
      workspaceId: workspace._id,
      metaPipelineId,
      product,
      imageUrl,
      userId,
    });
    if (!selection.ok) {
      return NextResponse.json({ error: selection.message }, { status: selection.status });
    }
  } else {
    await releaseProductPhoto({ workspaceId: workspace._id, metaPipelineId, productRef: shopifyProductRef });
  }

  await setMetaAdSettings(workspace._id, metaPipelineId, {
    format: format.format,
    cards,
  });

  if (selection?.ok) {
    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "creative.image_approved",
      outcome: "success",
      platform: "meta",
      detail: {
        metaPipelineId,
        adImageId: selection.adImageId,
        assetId: selection.assetId,
        shopifyProductRef,
        source: "product_photo",
        reused: selection.reused,
      },
    });
  }

  return NextResponse.json({
    shopifyProductRef,
    imageUrl,
    // What the card now USES, in the server's words — stored and sendable.
    selected: selection?.ok
      ? { adImageId: selection.adImageId, width: selection.width, height: selection.height }
      : null,
  });
}
