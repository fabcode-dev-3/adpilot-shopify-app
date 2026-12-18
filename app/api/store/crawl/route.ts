import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { checkPublicHttpUrl } from "@/lib/security/url";
import { appendAuditLog } from "@/lib/db/repo/audit";
import {
  createStoreCrawl,
  ensureStoreProfile,
  failStoreCrawl,
  findLatestMutableStoreCrawl,
  updateStoreCrawl,
  StoreKnowledgeError,
} from "@/lib/db/repo/store";
import {
  crawlStore,
  CRAWL_POLL_TIMEOUT_S,
  DEFAULT_CRAWL_PAGE_LIMIT,
} from "@/lib/crawl/firecrawl";
import { compactSnapshot } from "@/lib/crawl/extract";
import { assessReadQuality } from "@/lib/store/read-quality";
import type { CompactCrawlSnapshot } from "@/lib/crawl/types";

// Ported from the SaaS `app/api/workspaces/[id]/store/crawl/route.ts` (Phase 5). Changes forced by
// S3/S6/S8 only: the workspace comes from the verified session (`requireWorkspace`), the
// audit user is the Shopify staff `sub`, and the store URL is the shop's primary domain
// (`storeWebsiteUrl`), which is set in Shopify and never accepted from a request.

// ─────────────────────────────────────────────────────────────────────────────
// STEP 1: read this business's website, once.
//
// WHY THIS IS A REQUEST AND NOT A QUEUED JOB
//
// The queue exists and works, and this deliberately does not use it. A crawl is
// a foreground, user-initiated action whose whole value is that the merchant
// watches it finish and then answers questions about the result — the niche and
// the seed selection are both human steps that depend on this one's output. A
// queued crawl would need a polling UI, a job-status surface and a way to
// resume a half-answered setup, all to make a 30–90 second wait asynchronous.
// The step routes ARE the resumable state machine, and the crawl row is where
// they resume from.
//
// THIS ENDPOINT NEVER ACTIVATES A CRAWL. Activation needs the niche and the seed
// context too, and it happens in exactly one place (`activateStoreCrawl`). So
// `store_profiles.activeCrawlId` is not touched on ANY path through this file —
// a Workspace with working store knowledge keeps it, whatever happens here.
// That is the "a failed recrawl keeps the previous data" guarantee, and it is
// structural rather than careful: this route has no code that could break it.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 300 seconds. The budget is real and measured by the reference: a 20-page
 * crawl with branding took ~130 s, and product extraction adds ~30 s on top at
 * PRODUCT_EXTRACTION_CONCURRENCY. `CRAWL_POLL_TIMEOUT_S` (210) is set BELOW this
 * on purpose, so a slow site produces a recorded failure we can explain rather
 * than an opaque platform timeout.
 */
export const maxDuration = 300;

const bodySchema = z.object({
  /**
   * Re-run the crawl even if this attempt already has a snapshot.
   *
   * Without it, a retry of a LATER step does not pay for a crawl that already
   * succeeded — which is the whole reason a pre-activation row is mutable.
   */
  force: z.boolean().optional(),
});

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const userId = auth.session.staffUserId ?? null;
  const workspace = auth.workspace;
  const workspaceId = workspace._id;
  // S8: the shop's primary domain (else its own myshopify URL). Set in Shopify, never
  // editable here and never taken from the request.
  const websiteUrl = storeWebsiteUrl(workspace);

  const parsed = bodySchema.safeParse(await request.json().catch(() => ({})));
  const force = parsed.success ? parsed.data.force === true : false;

  // ── THE URL IS THE WORKSPACE'S, NEVER THE REQUEST'S ───────────────────────
  //
  // Not a parameter, and that is a server-side guarantee rather than a UI
  // convention: a caller-supplied URL would let anyone with a session ask this
  // deployment's Firecrawl key to fetch an arbitrary address, which is a
  // server-side-request-forgery primitive wearing a crawl button. The store URL is
  // the shop's primary domain (S8), which the merchant changes in Shopify, not here.
  //
  // RE-VALIDATED HERE ANYWAY, even though it passed `assertPublicHttpUrl` at
  // persist time. CLAUDE.md's rule is "before every fetch AND before every
  // persist", and the reason is that a hostname's DNS answer can change after it
  // was stored — a value that resolved publicly last week can resolve to an
  // internal address today. Firecrawl performs its own egress, so this is about
  // refusing to ASK a third party to fetch an internal address rather than about
  // our own network position; that limit is stated in lib/security/url.ts and is
  // not overclaimed here.
  const urlCheck = await checkPublicHttpUrl(websiteUrl);
  if (!urlCheck.ok) {
    return NextResponse.json(
      {
        error:
          `Your store's primary domain cannot be read: ${urlCheck.message} ` +
          `It is set in Shopify (Settings → Domains in your Shopify admin).`,
        field: "websiteUrl",
      },
      { status: 400 },
    );
  }
  const storeUrl = new URL(urlCheck.url).origin;

  const profile = await ensureStoreProfile(workspaceId, storeUrl);

  // Reuse the in-flight attempt rather than starting a new one. A pre-activation
  // row is a work-in-progress, not history (`isMutable`), and this is what stops
  // a retry paying for a successful crawl twice. An ACTIVE row — current or
  // superseded — is never returned, so this cannot write over the knowledge
  // later features are reading.
  const resumable = await findLatestMutableStoreCrawl(workspaceId);

  if (resumable?.snapshot && !force) {
    const earlierPage = (resumable.snapshot as CompactCrawlSnapshot).pages?.[0] ?? null;
    return NextResponse.json({
      crawlId: resumable._id,
      status: resumable.status,
      alreadyCrawled: true,
      readQuality: assessReadQuality({
        pageCount: resumable.meta?.pageCount,
        productCount: resumable.meta?.productCount,
        firstPage: earlierPage,
      }),
      extracted: resumable.extracted ?? null,
      meta: resumable.meta ?? null,
      message:
        "This website was already read for the attempt in progress. Nothing was " +
        "re-crawled — pass force to read it again.",
    });
  }

  const crawl =
    resumable ??
    (await createStoreCrawl(workspaceId, {
      storeProfileId: profile._id,
      storeUrl,
      trigger: "settings_recrawl",
    }));

  // A crawl asks a third party to fetch a merchant's own site and spends this
  // Workspace's share of a shared allowance — the same authorization-shaped
  // event §3.6.4 records for creative generation.
  await appendAuditLog({
    workspaceId,
    userId,
    action: "store.crawl_requested",
    outcome: "success",
    detail: { crawlId: crawl._id, trigger: crawl.trigger, forced: force },
  });

  const result = await crawlStore({
    workspaceId,
    url: storeUrl,
    pageLimit: DEFAULT_CRAWL_PAGE_LIMIT,
    timeoutSeconds: CRAWL_POLL_TIMEOUT_S,
  });

  if (!result.ok) {
    // RECORDED ON THE ROW, not only returned. The row is what a retry resumes
    // from and what the settings card explains, so a failure that lived only in
    // an HTTP response would leave a "crawling" row nothing could account for.
    await failStoreCrawl(workspaceId, crawl._id, "crawl", result.message);
    await appendAuditLog({
      workspaceId,
      userId,
      action: "store.crawl_failed",
      outcome: "failure",
      // The CODE, never the provider's body — see lib/crawl/firecrawl.ts.
      detail: { crawlId: crawl._id, code: result.code, retryable: result.retryable },
    });

    return NextResponse.json(
      {
        error: result.message,
        code: result.code,
        crawlId: crawl._id,
        retryable: result.retryable,
        // Said in words, because the alternative reading of a failed crawl is
        // that the business's existing information is now gone.
        previousDataUnchanged: true,
      },
      // `not_configured` and `cost_ceiling` are refusals by this deployment, not
      // failures of the merchant's site; a 502 would send someone to check their
      // own server.
      { status: result.retryable ? 502 : 409 },
    );
  }

  try {
    // `updateStoreCrawl` derives the status (this lands at "crawled", never
    // "seeded" — the niche and the seed context are still missing), refuses an
    // already-active row, guards the document-size budget, and reads back every
    // path it wrote, repairing through the native driver if Mongoose dropped one.
    const saved = await updateStoreCrawl(workspaceId, crawl._id, {
      snapshot: compactSnapshot(result.value.snapshot),
      extracted: result.value.snapshot.branding ?? null,
      meta: result.value.meta,
    });

    return NextResponse.json({
      crawlId: saved._id,
      status: saved.status,
      extracted: saved.extracted ?? null,
      meta: saved.meta ?? null,
      pageLimitReached: result.value.pageLimitReached,
      // Said in words by the panel: a one-page, no-item read is a finished read that found
      // nothing to work with (e.g. a password-protected storefront), not a stuck one.
      readQuality: assessReadQuality({
        pageCount: result.value.meta.pageCount,
        productCount: result.value.meta.productCount,
        firstPage: result.value.snapshot.pages[0] ?? null,
      }),
      // ADVISORY, never blocking — Firecrawl omits the branding format for many
      // sites, and a Workspace that could never be configured because of it is
      // the failure the reference had to undo.
      brandIdentityMissing: result.value.snapshot.branding == null,
    });
  } catch (err) {
    const message =
      err instanceof StoreKnowledgeError
        ? err.message
        : "The website was read but the results could not be saved.";
    console.error("[store/crawl] persist failed:", err instanceof Error ? err.message : err);
    await failStoreCrawl(workspaceId, crawl._id, "crawl", message).catch(() => null);
    return NextResponse.json(
      { error: message, crawlId: crawl._id, retryable: true, previousDataUnchanged: true },
      { status: 500 },
    );
  }
}
