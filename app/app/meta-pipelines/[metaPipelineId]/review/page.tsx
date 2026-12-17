import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { loadMetaLaunchState } from "@/lib/meta-ads/launch-status";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { findMetaAdPlan } from "@/lib/db/repo/meta-ad-plans";
import { findMetaAdSetPlan } from "@/lib/db/repo/meta-ad-set-plans";
import { findMetaConnection } from "@/lib/db/repo/connections";
import { findShopifyProductForWorkspace } from "@/lib/db/repo/shopify-products";
import { adPlanFromRow, adReviewFromRow, describeReview, isAdWritten } from "@/lib/meta-ads/ad-plan";
import { adSetPlanFromRow, validateAdSetPlan } from "@/lib/meta-ads/ad-set-plan";
import { adFormatFromRow } from "@/lib/meta-ads/ad-format";
import { loadAdImagesView } from "@/lib/meta-ads/ad-image-view";
import { buildAdState, adStateProductsFromScopes } from "@/lib/meta-ads/ad-state";
import { describePlacements } from "@/lib/meta-ads/placements";
import { geoTargetName } from "@/lib/google-ads/geo";
import { formatMicros } from "@/components/ui/format";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { AdStateSummary } from "@/components/campaigns/review/AdStateSummary";
import { MetaFlowSteps } from "@/components/campaigns/meta/MetaFlowSteps";
import { metaFlowSteps } from "@/components/campaigns/meta/meta-flow";
import { AdPolicyPanel } from "@/components/campaigns/ad/AdPolicyPanel";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

/**
 * THE REVIEW STEP — AutoAds AI's own check of the wording.
 *
 * `params` is a Promise in Next.js 16 — see AGENTS.md.
 *
 * ── IT MOVED HERE; NOTHING ABOUT IT CHANGED ──
 *
 * The panel, the route it calls, the findings, the freshness rule and the stored
 * verdict are all exactly as they were — this page is where the panel is
 * MOUNTED, and that is the whole of the change. The ad page was rendering the
 * review below the creative form, which made one screen two steps and left the
 * flow rail pointing at an anchor rather than at a step.
 *
 * GET NEVER SPENDS. The verdict is READ, never run: a page load must not spend a
 * merchant's allowance, and the act of looking at an ad must not produce a
 * verdict about it. The freshness is re-derived from the CURRENT text on every
 * read, so an edit shows as stale without anything having had to clear a field.
 *
 * Ported (Phase 8) from the SaaS `app/(dashboard)/workspaces/[id]/meta-pipelines/
 * [metaPipelineId]/review/page.tsx`. Every read, the lock rule and the props are the
 * SaaS's. Changed only where the conversion forces it:
 *   · the workspace comes from the verified Shopify session (`requirePageSession` +
 *     `ensureInstalled`, S3/S12); a missing pipeline is an `s-page` + `s-banner` with a
 *     link back (the SaaS EmptyState);
 *   · `PageHeader` → `s-page`: the campaign is the breadcrumb, the header badges and the
 *     description sit at the top of the body; the step navigation is two `s-button`
 *     links; `metadata` is dropped;
 *   · links are /app/..., the content route is `/api/creative-assets/{id}/content`, and no
 *     `workspaceId` prop is passed (S3). S8: the workspace website is `storeWebsiteUrl(workspace)`
 *     (the shop's primary domain, as the launch route reads it; the SaaS field was required).
 */
export default async function ReviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ metaPipelineId: string }>;
  searchParams: Promise<PageSearchParams>;
}) {
  const { metaPipelineId } = await params;
  const path = `/app/meta-pipelines/${metaPipelineId}/review`;
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Review">
        <s-banner tone="critical" heading="AutoAds AI could not connect to your store">
          <s-paragraph>
            {result.reason === "not_configured"
              ? "The app is not fully configured. Nothing was changed in your store."
              : "Shopify did not complete the connection. Reload the page to try again. Nothing was changed in your store."}
          </s-paragraph>
        </s-banner>
      </s-page>
    );
  }

  const workspace = result.workspace;
  const workspaceId = workspace._id;

  const pipeline = await findMetaPipeline(workspaceId, metaPipelineId);
  if (!pipeline) {
    return (
      <s-page heading="Review">
        <s-banner tone="warning" heading="That Meta campaign could not be found">
          <s-paragraph>
            It may have been deleted, or the link may be out of date. Your other campaigns are in Campaigns.
          </s-paragraph>
          <s-button slot="secondary-actions" href="/app/campaigns">
            Back to campaigns
          </s-button>
        </s-banner>
      </s-page>
    );
  }

  const [adRow, adSetRow, connection] = await Promise.all([
    findMetaAdPlan(workspaceId, metaPipelineId),
    findMetaAdSetPlan(workspaceId, metaPipelineId),
    findMetaConnection(workspaceId),
  ]);
  // ── LAUNCHED MEANS CAMPAIGN + AD SET + AD, all recorded ────────────────
  //
  // Not "a campaign row exists": that is the launch's FIRST checkpoint, so a
  // launch that failed at the ad set read as launched on every screen. The
  // shared loader decides; `launched` here LOCKS the editors (complete, or a
  // launch in flight), and the rail's tick uses the complete state only.
  const launchState = await loadMetaLaunchState(workspaceId, metaPipelineId);
  const fullyLaunched = launchState?.state === "launched";
  const launched = fullyLaunched || launchState?.state === "launching";

  const ad = adPlanFromRow(adRow, pipeline);
  const adSet = adSetPlanFromRow(adSetRow, pipeline.locationCode);
  const adFormat = adFormatFromRow(adRow);
  const review = adReviewFromRow(adRow);

  // THE PICTURES ARE SERVED BY THE AUTHENTICATED ROUTE (D56), never a bucket
  // URL and never a signed one — access is re-checked on every request, so it
  // ends the moment this workspace stops being theirs.
  const adImages = await loadAdImagesView(workspaceId, metaPipelineId, (assetId, status) =>
    status === "ready" || status === "attached"
      ? `/api/creative-assets/${assetId}/content`
      : null,
  );

  const steps = metaFlowSteps({
    metaPipelineId,
    adSetSaved: adSetRow !== null,
    adSetReady: validateAdSetPlan(adSet).problems.length === 0,
    adWritten: isAdWritten(ad, adFormat.format),
    adImagesReady: adImages.readiness.complete,
    adImagesCount: { ready: adImages.readiness.ready, total: adImages.readiness.total },
    reviewCurrent: review.current,
    reviewClean: review.status === "passed",
    launched: fullyLaunched,
  });

  const base = `/app/meta-pipelines/${metaPipelineId}`;

  // ── WHAT IS ABOUT TO BE SENT, FROM STORED ROWS ───────────────────────────
  //
  // Every product read workspace-scoped (invariant 3), and each card's LINK
  // comes off that row — never built from a handle. No Graph call, no model
  // call: a page load never spends.
  const productLinks = new Map<string, string | null>(
    await Promise.all(
      adImages.scopes
        .map((scope) => scope.productRef)
        .filter((ref): ref is string => ref !== null)
        .map(async (ref): Promise<[string, string | null]> => [
          ref,
          (await findShopifyProductForWorkspace(workspaceId, ref))?.productUrl ?? null,
        ]),
    ),
  );

  const adState = buildAdState({
    campaignName: pipeline.name,
    objective: pipeline.objective,
    budget: formatMicros(pipeline.budgetDailyMicros, connection?.currencyCode ?? null),
    hasBudget: pipeline.budgetDailyMicros > 0,
    landingPageUrl: pipeline.landingPageUrl ?? storeWebsiteUrl(workspace),
    // A code with no name is DROPPED rather than printed raw — a merchant
    // cannot act on a `geo_target_constant` id.
    markets: adSet.locationCodes
      .map((code) => geoTargetName(code))
      .filter((name): name is string => name !== null),
    ageMin: adSet.ageMin,
    ageMax: adSet.ageMax,
    genders: adSet.genders,
    advantageAudience: adSet.advantageAudience,
    placements: describePlacements(adSet.placements),
    startTime: adSet.startTime,
    endTime: adSet.endTime,
    adSetConfigured: adSetRow !== null,
    format: adFormat.format,
    primaryText: ad.primaryText,
    headline: ad.headline,
    description: ad.description,
    callToAction: ad.callToAction,
    products: adStateProductsFromScopes({
      scopes: adImages.scopes,
      cards: adFormat.cards,
      headline: ad.headline,
      description: ad.description,
      linkFor: (ref) => productLinks.get(ref) ?? null,
    }),
  });

  return (
    <s-page heading="Step 5 — Review">
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href={base}>
        {pipeline.name}
      </s-link>
      {/* NO GLOBAL NAVIGATION IN THE HEADER. The rail links every step, each
          finding carries its own Edit, and the one Back/Next pair is at the
          bottom of the page. */}
      <s-stack gap="large">
        <s-stack gap="small-200">
          <s-stack direction="inline" gap="small-200">
            <s-badge>{`Meta · ${pipeline.name}`}</s-badge>
            <s-badge tone={review.freshness === "current" ? "info" : "neutral"}>
              {describeReview(review).label}
            </s-badge>
          </s-stack>
          <s-paragraph>
            AutoAds AI checks the wording against its own restrictions and against what it actually read
            on your site, before you submit it. It changes nothing — you fix what it finds.
          </s-paragraph>
        </s-stack>

        <MetaFlowSteps steps={steps} current="review" />

        <AdPolicyPanel
          metaPipelineId={metaPipelineId}
          launched={launched}
          // The route refuses with a stated reason when there is nothing written
          // or nothing saved; this is the same pair of conditions, so the button
          // is not offered for a press that cannot work.
          reviewable={isAdWritten(ad) && adRow !== null}
          // NO FIELD HAS AN EDITOR ON THIS SCREEN, so each finding's Edit is a
          // LINK to the step that owns its field (`fieldEditTarget`) — copy to
          // Ad + creative, the image to Ad images. The findings themselves are
          // unchanged — same fields, same severities, same wording.
          editBase={base}
          initial={{
            ...review,
            checkedAt: review.checkedAt ? review.checkedAt.toISOString() : null,
            ...describeReview(review),
          }}
        />

        {/* ── WHAT IS BEING APPROVED ────────────────────────────────────────
            UNDER the verdict, deliberately: the summary and the findings are
            what a merchant came here for, and the state is what they check them
            against. A plain summary — the rail and the findings' own Edit links
            are the way to change any of it. */}
        <AdStateSummary state={adState} />

        {/* WHAT COMES AFTER THIS SCREEN, and what this step gates.
            Stated plainly rather than discovered at the launch: the same three
            states `launchReviewGate` refuses are the ones named here, so the
            sentence a merchant reads and the refusal the route enforces cannot
            drift. */}
        <s-paragraph>
          <s-text color="subdued">
            Preview and launch come next. A launch needs a review that is current and has nothing
            blocking — warnings do not hold it up, but an unchecked or edited ad does. Everything is
            created on Meta <s-text type="strong">paused</s-text>, and Meta reviews the ad after that.
          </s-text>
        </s-paragraph>

        {/* ── ONE BACK, ONE NEXT ─────────────────────────────────────────────
            Plain links, matching the rail's order. Next does not gate anything
            itself: the Preview & launch step owns the launch gate, unchanged. */}
        <s-stack direction="inline" gap="base" justifyContent="space-between">
          <s-button icon="arrow-left" href={`${base}/ad-images`}>
            Back: Ad images
          </s-button>
          <s-button variant="primary" href={`${base}/preview`}>
            Next: Preview &amp; launch &rarr;
          </s-button>
        </s-stack>
      </s-stack>
    </s-page>
  );
}
