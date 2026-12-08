import { redirect } from "next/navigation";
import type { PageSearchParams } from "@/lib/shopify-auth/page";

export const dynamic = "force-dynamic";

// The app URL Shopify opens. Everything happens on /app, which verifies the session and
// runs ensureInstalled; this page only forwards the admin's query string (including
// `id_token`, which /app verifies) so the first document load arrives there intact.
export default async function Entry({ searchParams }: { searchParams: Promise<PageSearchParams> }) {
  const sp = await searchParams;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) if (typeof v === "string") params.set(k, v);
  const qs = params.toString();
  redirect(qs ? `/app?${qs}` : "/app");
}
