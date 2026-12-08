import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { checkPublicHttpUrl } from "@/lib/security/url";
import {
  createStoreCrawl,
  ensureStoreProfile,
  findLatestMutableStoreCrawl,
  findStoreProfile,
  updateStoreCrawl,
  StoreKnowledgeError,
} from "@/lib/db/repo/store";
import { loadStoreKnowledge } from "@/lib/store/knowledge";
import { resumeStepFor, type ActivationCandidate } from "@/lib/store/crawl-state";

// Ported from the SaaS `app/api/workspaces/[id]/store/recrawl/route.ts` (Phase 5). Changes forced by
// S3/S6/S8 only: the workspace comes from the verified session (`requireWorkspace`), the
// audit user is the Shopify staff `sub`, and the store URL is the shop's primary domain
// (`storeWebsiteUrl`), which is set in Shopify and never accepted from a request.

// ─────────────────────────────────────────────────────────────────────────────
// START A NEW ATTEMPT AT READING THIS BUSINESS'S WEBSITE.
//
// THIS ROUTE ONLY CREATES A ROW. It runs no crawl, calls no provider, spends
// nothing — and, critically, NEVER touches `store_profiles.activeCrawlId`. The
// step routes then work on the new row exactly as they do on a first setup, and
// activation happens where it always happens.
//
// That is what makes the guarantee structural rather than careful:
//
//     A (active, superseded) ─┐
//     B (active, superseded) ─┼─→ history, never edited
//     C (active) ─────────────┘   ← activeCrawlId points here
//     D (crawling → failed)       ← a failed recrawl. C is still live.
//
// A recrawl is an INSERT. There is no code path in this project that deletes a
// single StoreCrawl — the only removals are the workspace cascade and the
// retention prune, and the prune explicitly excludes the active row — so "no
// previous successful crawl is removed during a recrawl" is true because no such
// delete exists.
//
// THE URL IS NOT A PARAMETER. It is the shop's primary domain (S8), which the
// merchant changes in Shopify, not here. See the crawl route for why a caller-supplied
// URL would be a request-forgery primitive wearing a crawl button.
// ─────────────────────────────────────────────────────────────────────────────

export const maxDuration = 30;

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const workspaceId = workspace._id;
  // S8: the shop's primary domain (else its own myshopify URL). Set in Shopify, never
  // editable here and never taken from the request.
  const websiteUrl = storeWebsiteUrl(workspace);

  // Validated BEFORE the row is created, so a primary domain that now points
  // somewhere unreachable is refused here rather than at the crawl — where a
  // "crawling" row would already exist with nothing able to advance it.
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

  // ── An attempt already in flight is RESUMED, not duplicated ──────────────
  //
  // Pressing Recrawl twice, or pressing it after a failure, must not leave a
  // trail of abandoned rows — and resuming is also what stops a retry paying
  // again for a crawl that already succeeded. A row is only reused while it is
  // still MUTABLE, so every active row, current or superseded, is out of reach
  // by construction.
  const inFlight = await findLatestMutableStoreCrawl(workspaceId);
  if (inFlight) {
    const previous = await findStoreProfile(workspaceId);
    return NextResponse.json({
      crawlId: inFlight._id,
      status: inFlight.status,
      resumeStep: resumeStepFor(inFlight as ActivationCandidate),
      resumed: true,
      storeUrl: inFlight.storeUrl,
      activeCrawlId: previous?.activeCrawlId ?? null,
      message:
        inFlight.status === "failed"
          ? "Continuing the last attempt — the steps that already succeeded are not repeated."
          : "An attempt is already in progress.",
    });
  }

  // Idempotent on the Workspace, and it also reconciles `storeUrl` when the
  // shop's primary domain has changed in Shopify since the last read — see
  // `ensureStoreProfile` for why this project follows the URL where the
  // reference fixes it.
  const profile = await ensureStoreProfile(workspaceId, storeUrl);
  const knowledge = await loadStoreKnowledge(workspaceId);

  let crawl;
  try {
    crawl = await createStoreCrawl(workspaceId, {
      storeProfileId: profile._id,
      storeUrl,
      // Both the first setup and a later refresh come through here, so the
      // trigger is the same value. `store_crawls.trigger` distinguishes an
      // onboarding-flow crawl from this one, and this project has one entry
      // point — recording it as "onboarding" would be the wrong of the two.
      trigger: "settings_recrawl",
    });
  } catch (err) {
    const message =
      err instanceof StoreKnowledgeError ? err.message : "Could not start a new read.";
    console.error("[store/recrawl] create failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: message }, { status: 500 });
  }

  // ── Carry the confirmed niche forward ────────────────────────────────────
  //
  // Re-reading a website does not un-answer "what does this business sell". A
  // human confirmed that, and it is theirs until they change it — so the new
  // attempt starts with it already set and `nicheSource` stays whatever it was,
  // rather than being demoted back to a derived guess.
  //
  // BEST-EFFORT: a failure here just leaves the niche step to be answered again,
  // which is the un-carried behaviour and not worth failing a recrawl over.
  const carried = knowledge?.profile.niche ?? null;
  if (carried) {
    try {
      await updateStoreCrawl(workspaceId, crawl._id, {
        niche: carried,
        nicheSource: knowledge?.profile.nicheSource ?? null,
        nicheDerivation: knowledge?.profile.nicheDerivation ?? null,
      });
    } catch (err) {
      console.warn(
        "[store/recrawl] could not carry the niche forward:",
        err instanceof Error ? err.message : err,
      );
    }
  }

  const fresh = await findLatestMutableStoreCrawl(workspaceId);

  return NextResponse.json({
    crawlId: crawl._id,
    status: fresh?.status ?? crawl.status,
    resumeStep: fresh ? resumeStepFor(fresh as ActivationCandidate) : "crawl",
    resumed: false,
    storeUrl,
    // The live knowledge is untouched and STAYS untouched until this attempt
    // fully succeeds. Reported so the UI can say so rather than implying a gap
    // in service.
    activeCrawlId: profile.activeCrawlId ?? null,
    nicheCarriedForward: carried,
  });
}
