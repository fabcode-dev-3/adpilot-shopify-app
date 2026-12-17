import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { loadMetaLaunchState } from "@/lib/meta-ads/launch-status";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { findMetaAdPlan } from "@/lib/db/repo/meta-ad-plans";
import { findMetaAdSetPlan } from "@/lib/db/repo/meta-ad-set-plans";
import { adPlanFromRow, adReviewFromRow, isAdWritten } from "@/lib/meta-ads/ad-plan";
import { adSetPlanFromRow, validateAdSetPlan } from "@/lib/meta-ads/ad-set-plan";
import { adFormatFromRow } from "@/lib/meta-ads/ad-format";
import { loadAdImagesView } from "@/lib/meta-ads/ad-image-view";
import { isImageGenerationConfigured } from "@/lib/images/image-generation-config";
import { MetaFlowSteps } from "@/components/campaigns/meta/MetaFlowSteps";
import { metaFlowSteps } from "@/components/campaigns/meta/meta-flow";
import { AdImagesWorkspace } from "@/components/campaigns/adimages/AdImagesWorkspace";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

/**
 * THE AD IMAGES STEP — the picture each product in the ad shows.
 *
 * `params` is a Promise in Next.js 16 — see AGENTS.md.
 *
 * GET NEVER SPENDS. Every value is a stored read or a pure function over one:
 * the ad, its cards, this workspace's own product rows, the logical images and
 * the assets behind them. No Graph call, no provider call, no model call on a
 * page load (§3.6.5) — generating is an explicit press and it enqueues the
 * existing `creative.generate` job.
 *
 * THE BYTES ARE SERVED THROUGH THE AUTHENTICATED ROUTE (D56), never a bucket
 * URL: the path handed to the client re-checks workspace access on every
 * request, and only a row whose bytes are stored has one at all.
 *
 * Ported (Phase 8) from the SaaS `app/(dashboard)/workspaces/[id]/meta-pipelines/
 * [metaPipelineId]/ad-images/page.tsx`. Every read, the lock rule and the props are the
 * SaaS's. Changed only where the conversion forces it:
 *   · the workspace comes from the verified Shopify session (`requirePageSession` +
 *     `ensureInstalled`, S3/S12) instead of `currentUserId` + `loadWorkspaceView`; a missing
 *     pipeline is an `s-page` + `s-banner` with a link back (the SaaS EmptyState);
 *   · `PageHeader` → `s-page`: the campaign is the breadcrumb, "Back to the ad" is a
 *     secondary action, the description is the first paragraph and the header badges sit
 *     above it; `metadata` is dropped;
 *   · links are /app/..., the content route is `/api/creative-assets/{id}/content`, and no
 *     `workspaceId` prop is passed (S3).
 */
export default async function AdImagesPage({
  params,
  searchParams,
}: {
  params: Promise<{ metaPipelineId: string }>;
  searchParams: Promise<PageSearchParams>;
}) {
  const { metaPipelineId } = await params;
  const path = `/app/meta-pipelines/${metaPipelineId}/ad-images`;
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Ad images">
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

  const workspaceId = result.workspace._id;

  const pipeline = await findMetaPipeline(workspaceId, metaPipelineId);
  if (!pipeline) {
    return (
      <s-page heading="Ad images">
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

  const [adRow, adSetRow] = await Promise.all([
    findMetaAdPlan(workspaceId, metaPipelineId),
    findMetaAdSetPlan(workspaceId, metaPipelineId),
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

  const images = await loadAdImagesView(workspaceId, metaPipelineId, (assetId, status) =>
    // ONLY A ROW WHOSE BYTES ARE STORED HAS A PATH. A `queued` or `failed` asset
    // has none, and a preview of nothing would render as a broken picture.
    status === "ready" || status === "attached"
      ? `/api/creative-assets/${assetId}/content`
      : null,
  );

  const ad = adPlanFromRow(adRow, pipeline);
  const adSet = adSetPlanFromRow(adSetRow, pipeline.locationCode);
  const adFormat = adFormatFromRow(adRow);
  const review = adReviewFromRow(adRow);

  const steps = metaFlowSteps({
    metaPipelineId,
    adSetSaved: adSetRow !== null,
    adSetReady: validateAdSetPlan(adSet).problems.length === 0,
    adWritten: isAdWritten(ad, adFormat.format),
    adImagesReady: images.readiness.complete,
    adImagesCount: { ready: images.readiness.ready, total: images.readiness.total },
    reviewCurrent: review.current,
    reviewClean: review.status === "passed",
    launched: fullyLaunched,
  });

  const base = `/app/meta-pipelines/${metaPipelineId}`;

  return (
    <s-page heading="Step 4 — Ad images">
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href={base}>
        {pipeline.name}
      </s-link>
      <s-button slot="secondary-actions" icon="arrow-left" href={`${base}/ad`}>
        Back to the ad
      </s-button>
      <s-stack gap="large">
        <s-stack gap="small-200">
          <s-stack direction="inline" gap="small-200">
            <s-badge>{`Meta · ${pipeline.name}`}</s-badge>
            <s-badge tone={images.readiness.complete ? "success" : "warning"}>
              {images.readiness.complete
                ? "Images ready"
                : `${images.readiness.ready} of ${images.readiness.total} have an image`}
            </s-badge>
          </s-stack>
          <s-paragraph>
            The picture each product in this ad shows. Use the photo from your store, upload your
            own, or make one with AI.
          </s-paragraph>
        </s-stack>

        <MetaFlowSteps steps={steps} current="ad_images" />

        <AdImagesWorkspace
          metaPipelineId={metaPipelineId}
          backHref={`${base}/ad`}
          nextHref={`${base}/review`}
          initial={{
            format: images.format,
            scopes: images.scopes,
            readiness: images.readiness,
            resolution: images.resolution,
            // STATED RATHER THAN DISCOVERED. A deployment with no image provider
            // still has the product-photo and upload paths, and the button says so
            // instead of failing when it is pressed.
            imageGenerationAvailable: isImageGenerationConfigured(),
            locked: launched,
          }}
        />
      </s-stack>
    </s-page>
  );
}
