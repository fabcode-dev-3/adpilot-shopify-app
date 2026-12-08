import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { loadWorkingCrawl } from "@/lib/store/knowledge";
import { activateStoreCrawl, StoreKnowledgeError } from "@/lib/db/repo/store";
import { activationReadiness, type ActivationCandidate } from "@/lib/store/crawl-state";
import { appendAuditLog } from "@/lib/db/repo/audit";
import {
  classifyBusinessKind,
  shouldReplaceBusinessKind,
} from "@/lib/store/business-kind";
import { updateWorkspaceBusinessKind } from "@/lib/db/repo/workspaces";
import type { CompactCrawlSnapshot } from "@/lib/crawl/types";

// Ported from the SaaS `app/api/workspaces/[id]/store/activate/route.ts` (Phase 5). Changes forced by
// S3/S6/S8 only: the workspace comes from the verified session (`requireWorkspace`), the
// audit user is the Shopify staff `sub`, and the store URL is the shop's primary domain
// (`storeWebsiteUrl`), which is set in Shopify and never accepted from a request.

// ─────────────────────────────────────────────────────────────────────────────
// THE LAST STEP, AND THE ONLY PLACE A CRAWL BECOMES LIVE.
//
// WHY THIS IS ITS OWN ROUTE rather than the tail of the seeds step: activation
// is the one write that changes what every later feature reads, and giving it
// its own endpoint is what makes "the pointer moves in exactly one place, on an
// explicit request" true at the HTTP layer as well as in the repository. A
// merchant who generated seeds and then walked away has changed nothing.
//
// IT REFUSES RATHER THAN REPAIRS. `activateStoreCrawl` re-checks `canActivate`
// against the DATA and not against this route's word, so an incomplete attempt
// is refused with the step to resume at — and the previous knowledge keeps
// serving, untouched. There is no path through this file that can leave a
// Workspace worse off than before the request.
// ─────────────────────────────────────────────────────────────────────────────

export const maxDuration = 30;

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const userId = auth.session.staffUserId ?? null;
  const workspaceId = auth.workspace._id;
  const currentBusinessKind: string = auth.workspace.businessKind;

  const target = await loadWorkingCrawl(workspaceId);
  if (!target.ok) {
    return NextResponse.json({ error: target.error }, { status: target.status });
  }
  const { crawl } = target;

  // Checked here too, ahead of the repository's own check, ONLY so the refusal
  // can name the missing pieces and the step to resume at. The repository's
  // check is the one that decides — this one cannot make an unready crawl
  // activatable, it can only explain.
  const readiness = activationReadiness(crawl as ActivationCandidate);
  if (!readiness.ready) {
    return NextResponse.json(
      {
        error:
          `This read is not finished yet — still missing: ${readiness.missing.join(", ")}.` +
          ` Continue at the "${readiness.resumeStep}" step.`,
        missing: readiness.missing,
        resumeStep: readiness.resumeStep,
        previousDataUnchanged: true,
      },
      { status: 409 },
    );
  }

  try {
    const result = await activateStoreCrawl(workspaceId, crawl._id);

    // A STATE TRANSITION that changes what every later feature reads — one of
    // the event classes §3.6.4 asks for by name, which is why this success is
    // audited while the routine per-step writes are not.
    await appendAuditLog({
      workspaceId,
      userId,
      action: "store.knowledge_activated",
      outcome: "success",
      detail: {
        crawlId: result.crawl._id,
        previousCrawlId: result.previousCrawlId,
        seedCount: result.crawl.seeds?.length ?? 0,
        pageCount: result.crawl.meta?.pageCount ?? null,
        productCount: result.crawl.meta?.productCount ?? null,
      },
    });

    // ── `Workspace.businessKind`, re-derived from the crawl now live ──────
    //
    // HERE AND NOWHERE ELSE, because this is the one moment a crawl becomes the
    // Workspace's knowledge. A failed or abandoned attempt never reaches this
    // line, so "a failed recrawl keeps the previous value" is true by
    // construction rather than by a check — exactly as it is for the activation
    // pointer itself.
    //
    // It reads ONLY what the crawl already stored. No second crawl, no extra
    // extraction step, no provider call.
    //
    // BEST-EFFORT, AND DELIBERATELY SO: `businessKind` never gates a feature
    // (spec §1), so a failure to write a copy hint must not fail an activation
    // that has already succeeded and is already serving. The previous value
    // simply stands.
    const snapshot = (result.crawl.snapshot ?? null) as CompactCrawlSnapshot | null;
    const businessKind = classifyBusinessKind({
      niche: result.crawl.niche,
      offerings: snapshot?.extractedProducts,
      discoveredUrls: snapshot?.discoveredUrls,
      pageUrls: snapshot?.pages.map((page) => page.url),
    });

    let businessKindStored = false;
    if (shouldReplaceBusinessKind(currentBusinessKind, businessKind.kind)) {
      try {
        // The workspace id was resolved from the verified session above
        // (`requireWorkspace`); there is no owner key to restate (S3, Phase 5).
        businessKindStored = await updateWorkspaceBusinessKind(workspaceId, businessKind.kind);
      } catch (err) {
        console.warn(
          "[store/activate] could not record the business type:",
          err instanceof Error ? err.message : err,
        );
      }
    }

    return NextResponse.json({
      activated: true,
      crawlId: result.crawl._id,
      /** The crawl this one replaced, or null on a first activation. */
      previousCrawlId: result.previousCrawlId,
      status: result.crawl.status,
      profile: {
        storeUrl: result.profile.storeUrl,
        storeName: result.profile.storeName ?? null,
        logoUrl: result.profile.logoUrl ?? null,
        niche: result.profile.niche ?? null,
        nicheSource: result.profile.nicheSource ?? null,
        brandTone: result.profile.brandTone ?? null,
        brandVoice: result.profile.brandVoice ?? null,
        targetAudience: result.profile.targetAudience ?? null,
      },
      seeds: result.crawl.seeds ?? [],
      // Reported with its BASIS, never as a bare label — a derived value has to
      // say what it came from. `changed` distinguishes "re-derived and the same"
      // from "re-derived and moved", and `unknown` never overwrites a real
      // answer (see `shouldReplaceBusinessKind`).
      businessKind: {
        kind: businessKind.kind,
        basis: businessKind.basis,
        changed: businessKindStored,
        previous: currentBusinessKind,
      },
    });
  } catch (err) {
    const message =
      err instanceof StoreKnowledgeError
        ? err.message
        : "The read finished but could not be switched on.";
    console.error("[store/activate] failed:", err instanceof Error ? err.message : err);
    return NextResponse.json(
      {
        error: message,
        // The row IS saved, so a retry resumes at activation rather than
        // re-running the crawl. Worth saying, because the alternative reading is
        // that the last few minutes were wasted.
        savedButNotActive: true,
        crawlId: crawl._id,
        retryable: true,
        previousDataUnchanged: true,
      },
      { status: 500 },
    );
  }
}
