import { handleShopifyWebhook } from "@/lib/shopify-auth/webhooks";

// All Shopify webhooks (shopify.app.toml points every subscription here). The handler
// verifies the HMAC over the RAW body first; nothing reads the body before that.
// Logs carry the topic and outcome only — never the body, headers or shop payload.
export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  const topic = request.headers.get("x-shopify-topic");
  try {
    const result = await handleShopifyWebhook(
      {
        rawBody,
        hmac: request.headers.get("x-shopify-hmac-sha256"),
        topic,
        shop: request.headers.get("x-shopify-shop-domain"),
        eventId: request.headers.get("x-shopify-event-id"),
      },
      process.env.SHOPIFY_API_SECRET ?? "",
    );
    console.info(`[webhook] ${topic ?? "?"} → ${result.status} ${result.handled}`);
    return new Response(null, { status: result.status });
  } catch (err) {
    // 500 makes Shopify retry; every handler is idempotent.
    console.error(`[webhook] ${topic ?? "?"} failed: ${err instanceof Error ? err.name : "error"}`);
    return new Response(null, { status: 500 });
  }
}
