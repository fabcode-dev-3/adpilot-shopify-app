import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { findPipeline } from "@/lib/db/repo/pipelines";
import { findCampaignForPipeline } from "@/lib/db/repo/campaigns";
import { listGoogleImages } from "@/lib/db/repo/google-images";
import { listShopifyProducts } from "@/lib/db/repo/shopify-products";
import {
  LocalImagesWorkspace,
  type LocalImageView,
  type ProductPhotoOption,
} from "@/components/campaigns/localimages/LocalImagesWorkspace";
import { LaunchControl } from "@/components/campaigns/LaunchControl";
import { imageRolesFor } from "@/lib/google-ads/local-campaign";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

// THE IMAGES STEP — Local store visits (Performance Max) only. Reads our own
// rows and the synced Shopify catalogue; no platform call on a page load.
//
// Ported (Phase 7) from the SaaS `app/(dashboard)/workspaces/[id]/pipelines/[pipelineId]/
// images/page.tsx`. Every read, the lock rule and the props are the SaaS's. Changed only
// where the conversion forces it:
//   · the workspace comes from the verified Shopify session (`requirePageSession` +
//     `ensureInstalled`, S3/S12) instead of `currentUserId` + `loadWorkspaceView`; a missing
//     pipeline is an `s-page` + `s-banner` with a link back (the SaaS EmptyState);
//   · `PageHeader` → `s-page heading="Images"`: the campaign is the breadcrumb, "Back to ad
//     copy" is a secondary action and the description is the first paragraph. LaunchControl
//     renders its own button and modal, so it sits at the top of the body (as on the ad copy
//     page) rather than in the header slot;
//   · links are /app/...; no `workspaceId` prop is passed (S3). `metadata` is dropped.

export const dynamic = "force-dynamic";

/** How many product photos the picker offers — enough to choose from, bounded. */
const PRODUCT_PHOTO_LIMIT = 60;

export default async function LocalImagesPage({
  params,
  searchParams,
}: {
  params: Promise<{ pipelineId: string }>;
  searchParams: Promise<PageSearchParams>;
}) {
  const { pipelineId } = await params;
  const path = `/app/pipelines/${pipelineId}/images`;
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Images">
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

  const pipeline = await findPipeline(workspaceId, pipelineId);
  if (!pipeline) {
    return (
      <s-page heading="Images">
        <s-banner tone="warning" heading="That campaign could not be found">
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
  // Only Local store visits and YouTube campaigns have this step.
  const roles = imageRolesFor(pipeline.campaignType);
  if (roles.length === 0) redirect(`/app/pipelines/${pipelineId}`);
  const isYoutube = pipeline.campaignType === "youtube";

  const [rows, launchedCampaign, products] = await Promise.all([
    listGoogleImages(workspaceId, pipelineId),
    findCampaignForPipeline(workspaceId, pipelineId),
    listShopifyProducts(workspaceId, { availableOnly: true, limit: 200 }),
  ]);
  const locked =
    pipeline.stage === "launch_pending" ||
    (Boolean(launchedCampaign) && launchedCampaign?.localStatus !== "removed");

  const images: LocalImageView[] = rows.map((row) => ({
    id: row._id,
    role: row.role as LocalImageView["role"],
    source: row.source as LocalImageView["source"],
    width: row.width,
    height: row.height,
  }));
  const productPhotos: ProductPhotoOption[] = products
    .flatMap((product) => (product.images ?? []).map((image) => ({ url: image.url, title: product.title })))
    .slice(0, PRODUCT_PHOTO_LIMIT);

  return (
    <s-page heading="Images">
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href={`/app/pipelines/${pipelineId}`}>
        {pipeline.name}
      </s-link>
      <s-button slot="secondary-actions" icon="arrow-left" href={`/app/pipelines/${pipelineId}/ad-copy`}>
        Back to ad copy
      </s-button>
      <s-stack gap="base">
        <s-paragraph>
          {isYoutube
            ? "A YouTube ad shows your logo beside your video. Upload your own logo and crop it to a square before it is saved."
            : "Google builds this campaign's ads from these images and your text. It needs at least one landscape image, one square image and your logo, each in its exact shape — you crop every image yourself before it is saved."}
        </s-paragraph>
        {locked ? null : (
          <s-box>
            <LaunchControl pipelineId={pipelineId} stage={pipeline.stage} launched={false} />
          </s-box>
        )}
        <LocalImagesWorkspace
          pipelineId={pipelineId}
          images={images}
          roles={roles}
          productPhotos={productPhotos}
          locked={locked}
        />
      </s-stack>
    </s-page>
  );
}
