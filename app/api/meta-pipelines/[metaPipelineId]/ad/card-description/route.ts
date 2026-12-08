// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad/card-description/route.ts` (Phase 8).
// Changed only where the conversion forces it:
//   · S3/S6: `currentUserId()` + `assertWorkspaceAccess(userId, id)` become
//     `requireWorkspace(request)` as the first statement; the workspace is the session's, `id` is
//     its own `_id` (never a URL segment) and the actor id is the Shopify staff `sub`.
// Validation, refusals, repos, statuses and messages are the SaaS's unchanged.
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { findShopifyProductForWorkspace } from "@/lib/db/repo/shopify-products";
import { subjectGrounding } from "@/lib/shopify/ad-subject";
import { callAnthropicJson } from "@/lib/ai/anthropic";
import { buildCardCopyPrompt, parseCardCopy } from "@/lib/creative/card-description";
import { checkOfferingFit } from "@/lib/creative/offering-fit";
import { loadStoreContext } from "@/lib/store/knowledge";
import { findMetaAdPlan } from "@/lib/db/repo/meta-ad-plans";
import { adPlanFromRow } from "@/lib/meta-ads/ad-plan";
import { storeGroundingFromContext } from "@/lib/creative/store-grounding";

// ─────────────────────────────────────────────────────────────────────────────
// "GENERATE SHORT DESCRIPTION" FOR ONE CAROUSEL CARD.
//
// ── IT PROPOSES; IT DOES NOT WRITE ──
//
// The description is RETURNED, not saved. D59's rule at card scale: the reply
// lands in the field the merchant is looking at, they can edit or discard it,
// and the ordinary Save is what persists it. Writing it here would mean a
// button that edits somebody's ad without them agreeing to the wording.
//
// ── ONE PRODUCT'S FACTS, RESOLVED SERVER-SIDE ──
//
// The request names a product by OUR id and nothing else — no title, no facts,
// no prompt. The row is read with `findShopifyProductForWorkspace`, which is
// `{_id, workspaceId}`, so a reference from another tenant resolves to nothing
// and is refused identically to one that does not exist. The facts handed to
// the model are built from THAT row by `subjectGrounding`, the same function
// the ad's own copy generation grounds on.
//
// The model may therefore say nothing about the other nine cards, because it is
// never told about them.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string }> };

const bodySchema = z.object({
  shopifyProductRef: z.string().trim().min(1).max(200),
  /** Which field to write. Defaults to the description it started as. */
  field: z.enum(["headline", "description"]).optional(),
});

export async function POST(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const { metaPipelineId } = await ctx.params;

  const pipeline = await findMetaPipeline(workspace._id, metaPipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This Meta campaign was not found." }, { status: 404 });
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Name the product to describe." }, { status: 400 });
  }

  const product = await findShopifyProductForWorkspace(
    workspace._id,
    parsed.data.shopifyProductRef,
  );
  if (!product) {
    return NextResponse.json(
      {
        error:
          "That product is not in this business's catalogue, so there is nothing to " +
          "describe. Sync your store and try again.",
      },
      { status: 404 },
    );
  }

  // THE FACTS ARE THIS PRODUCT'S OWN. `subjectGrounding` restates fields the
  // store returned — title, the merchant's own description, the price as the
  // store states it — and invents nothing.
  const grounding = subjectGrounding(
    { kind: "shopify_product", shopifyProductRef: product._id, label: null },
    product,
  );
  if (!grounding) {
    return NextResponse.json(
      { error: "There is nothing recorded about that product to write from." },
      { status: 409 },
    );
  }

  // ── WHY THIS IS NOT GENERIC COPY ────────────────────────────────────────
  //
  // The model gets TWO grounded pools: this product's own facts, and what the
  // crawl established about the SHOP — its niche and the facts describing the
  // business. A model told only a product title writes a line that would fit any
  // product in any shop; told what the business actually sells, it writes about
  // this one. Both pools are the merchant's own data, restated, and neither is
  // invented — a shop with no crawl simply contributes nothing here.
  // THE AD'S OWN CREATIVE INPUTS. Read from the stored row, never the request —
  // the angle is the merchant's standing instruction for this ad, not something
  // a per-card button gets to choose.
  const ad = adPlanFromRow(await findMetaAdPlan(workspace._id, metaPipelineId), pipeline);

  const storeContext = await loadStoreContext(workspace._id);
  const store = storeContext ? storeGroundingFromContext(storeContext) : null;

  const field = parsed.data.field ?? "description";

  const result = await callAnthropicJson(
    {
      workspaceId: workspace._id,
      subject: "ad card",
      // A dozen words. The default ceiling is sized for a whole ad's copy.
      maxOutputTokens: 200,
    },
    buildCardCopyPrompt({
      field,
      productTitle: product.title,
      productFacts: grounding.productFacts,
      storeFacts: store?.productFacts ?? [],
      niche: storeContext?.niche ?? null,
      // THE AD'S OWN ANGLE AND CONCEPT, so every card is written under the same
      // instruction as the primary text and the picture. Instruction only — the
      // fact pools above remain the sole evidence.
      copyAngle: ad.copyAngle,
      concept: ad.concept,
    }),
    (text) => text,
  );

  if (!result.ok) {
    return NextResponse.json(
      { error: result.message },
      { status: result.retryable ? 503 : 502 },
    );
  }

  const copy = parseCardCopy(result.value, field);
  if (!copy.ok) {
    return NextResponse.json({ error: copy.message }, { status: 422 });
  }

  // THE SAME OFFERING GATE THE BATCH GENERATOR RUNS. This card's product is
  // real, so selling language is supported — but a category the product is not
  // ("museum-quality print" under a mug) is refused, never saved onto the card.
  const offering = checkOfferingFit({
    fields: { [field]: copy.description },
    facts: [...grounding.productFacts, ...(store?.productFacts ?? [])],
  });
  if (offering.length > 0) {
    return NextResponse.json({ error: offering[0].message }, { status: 422 });
  }

  return NextResponse.json({
    field,
    text: copy.description,
    /** The older reply shape, so an existing caller keeps working. */
    description: copy.description,
    // Said plainly, because the field is about to change under their cursor.
    note: "Nothing is saved until you save the ad.",
  });
}
