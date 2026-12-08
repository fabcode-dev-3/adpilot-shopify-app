import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { listShopifyProducts, countShopifyProducts } from "@/lib/db/repo/shopify-products";

// Ported from the SaaS `app/api/workspaces/[id]/shopify/products/route.ts` (Phase 5).
// Only change: the workspace comes from the verified session (S3).

/**
 * This workspace's synced Shopify catalogue.
 *
 * FREE. No Shopify call, no provider call, nothing metered — every row was written by
 * a sync or a product webhook and is already in the database.
 *
 * `availableOnly` DEFAULTS TO TRUE: the consumer is a picker, and an ad pointing at an
 * archived or unpublished product links to a page that 404s. `?all=1` returns the full
 * list so the catalogue view can show why a product is missing from the picker.
 *
 * THE PROJECTION IS EXPLICIT (D7's allow-list rule): only the fields the UI renders.
 */
export async function GET(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const { workspace } = auth;

  const url = new URL(request.url);
  const availableOnly = url.searchParams.get("all") !== "1";

  const [rows, counts] = await Promise.all([
    listShopifyProducts(workspace._id, { availableOnly, limit: 500 }),
    countShopifyProducts(workspace._id),
  ]);

  return NextResponse.json({
    products: rows.map((row) => ({
      // OUR row id. This is what a selection references — never the raw Shopify id.
      id: row._id,
      title: row.title,
      // Absent money stays absent. "Unset is never zero".
      priceMinMicros: row.priceMinMicros ?? null,
      priceMaxMicros: row.priceMaxMicros ?? null,
      currencyCode: row.currencyCode ?? null,
      imageUrl: row.images[0]?.url ?? null,
      status: row.status ?? null,
      availableForAds: row.availableForAds,
      productUrl: row.productUrl ?? null,
    })),
    counts,
    availableOnly,
  });
}
