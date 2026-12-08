import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { loadPublicStoreKnowledge } from "@/lib/store/knowledge";
import { isFirecrawlConfigured } from "@/lib/crawl/firecrawl";
import { isAnthropicConfigured } from "@/lib/ai/anthropic";

// Ported from the SaaS `app/api/workspaces/[id]/store/route.ts` (Phase 5). Changes forced by
// S3/S6/S8 only: the workspace comes from the verified session (`requireWorkspace`), the
// audit user is the Shopify staff `sub`, and the store URL is the shop's primary domain
// (`storeWebsiteUrl`), which is set in Shopify and never accepted from a request.

// ─────────────────────────────────────────────────────────────────────────────
// THIS WORKSPACE'S STORE KNOWLEDGE: what is live, what is in flight, and every
// attempt that led here.
//
// READ-ONLY, and that is what makes it safe to call on a page load — §3.6.5's
// rule that a page load never spends a metered provider call. Four index-only,
// workspace-scoped database reads and nothing else: no Firecrawl request, no
// model call, no write of any kind.
//
// `configured` reports whether the providers a crawl NEEDS are present, so the
// UI can disable the button with a stated reason instead of offering it and
// failing. It reports PRESENCE ONLY — never a key, never a length, never a
// prefix.
// ─────────────────────────────────────────────────────────────────────────────

export const maxDuration = 30;

export async function GET(request: Request) {
  // Every route auth-checks FIRST (proxy.ts authenticates nothing).
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const { workspace } = auth;

  const knowledge = await loadPublicStoreKnowledge(
    workspace._id,
    storeWebsiteUrl(workspace),
    workspace.businessKind,
  );

  return NextResponse.json({
    ...knowledge,
    configured: {
      // A crawl needs BOTH: Firecrawl reads the site, and the model turns each
      // page into products and the catalogue into seed terms. Reported
      // separately because they fail differently and a merchant can only act
      // on the distinction if it is stated.
      crawler: isFirecrawlConfigured(),
      ai: isAnthropicConfigured(),
    },
  });
}
