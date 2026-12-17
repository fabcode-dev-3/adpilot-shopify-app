import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { loadWorkspaceSetup } from "@/lib/ui/workspace-setup";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { loadMetaLaunchState } from "@/lib/meta-ads/launch-status";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { findMetaAdPlan } from "@/lib/db/repo/meta-ad-plans";
import { findMetaAdSetPlan } from "@/lib/db/repo/meta-ad-set-plans";
import { findSelectedCreativeAsset } from "@/lib/db/repo/creative";
import {
  adPlanFromRow,
  adReviewFromRow,
  describeAd,
  isAdWritten,
  isSendableAd,
  validateAd,
} from "@/lib/meta-ads/ad-plan";
import { SINGLE_IMAGE_ONLY, suggestedAspectRatio } from "@/lib/meta-ads/ad-media";
import { adSetPlanFromRow } from "@/lib/meta-ads/ad-set-plan";
import { CTA_OPTIONS } from "@/lib/creative/concepts";
import { AdWorkspace } from "@/components/campaigns/ad/AdWorkspace";
import { subjectFromRow } from "@/lib/shopify/ad-subject";
import { findShopifyConnection } from "@/lib/db/repo/shopify-connections";
import {
  findShopifyProductForWorkspace,
  listShopifyProducts,
} from "@/lib/db/repo/shopify-products";
import { adFormatFromRow, resolveCards } from "@/lib/meta-ads/ad-format";
import { MetaFlowSteps } from "@/components/campaigns/meta/MetaFlowSteps";
import { loadAdImageReadiness } from "@/lib/meta-ads/ad-image-view";
import { metaFlowSteps, nextMetaStep } from "@/components/campaigns/meta/meta-flow";
import { validateAdSetPlan } from "@/lib/meta-ads/ad-set-plan";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

// ─────────────────────────────────────────────────────────────────────────────
// Ported from the SaaS `app/(dashboard)/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad/page.tsx`
// (Phase 8). Every read, verdict, flow step and sentence is unchanged.
//
// CHANGED (conversion-forced):
//   · The workspace comes from the verified session (S3): `requirePageSession` +
//     `ensureInstalled`; the Meta connection view from `loadWorkspaceSetup`; the fallback link
//     is the shop's primary domain (`storeWebsiteUrl`, S8). No `workspaceId` prop reaches a
//     component; every link is `/app/...`.
//   · `PageHeader` → `s-page` (breadcrumb to the campaign, "Ad set" / "Back to campaign"
//     secondary actions, the step badges under it). `EmptyState` → an `s-banner` with a link
//     back. Alerts → `s-banner`s; the footnote → `s-paragraph`. The Meta glyph badge → an
//     `s-badge` with the `social-ad` icon.
//   · No `metadata` export: the admin title bar is the `s-page` heading.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * THE AD STEP — the third level of `Campaign → Ad Set → Ad`.
 *
 * `params` is a Promise in Next.js 16 — see AGENTS.md.
 *
 * GET NEVER SPENDS. The campaign, the ad, the ad set and the selected image are
 * all stored reads; `validateAd`, `describeAd` and `suggestedAspectRatio` are
 * pure. No Graph call and no model call on a page load (§3.6.5) — generation is
 * an explicit click, and it enqueues Step 6d's existing job.
 *
 * The verdict is computed here with the SAME function the PUT route and the
 * launch use, so what a merchant reads on arrival is what a save would report
 * and what a launch would refuse on.
 */
export default async function AdPage({
  params,
  searchParams,
}: {
  params: Promise<{ metaPipelineId: string }>;
  searchParams: Promise<PageSearchParams>;
}) {
  const [{ metaPipelineId }, sp] = await Promise.all([params, searchParams]);
  const path = `/app/meta-pipelines/${metaPipelineId}/ad`;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Ad">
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
  const { metaView } = await loadWorkspaceSetup(workspace);

  const pipeline = await findMetaPipeline(workspaceId, metaPipelineId);
  if (!pipeline) {
    return (
      <s-page heading="Campaign not found">
        <s-link slot="breadcrumb-actions" href="/app/campaigns">
          Campaigns
        </s-link>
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

  const [adRow, adSetRow, asset] = await Promise.all([
    findMetaAdPlan(workspaceId, metaPipelineId),
    findMetaAdSetPlan(workspaceId, metaPipelineId),
    findSelectedCreativeAsset(workspaceId, metaPipelineId),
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

  // The campaign's own creative fields are the FALLBACK for a build written
  // before the Ad had its own row. They are never written again.
  const ad = adPlanFromRow(adRow, pipeline);
  const adSet = adSetPlanFromRow(adSetRow, pipeline.locationCode);
  const linkUrl = pipeline.landingPageUrl ?? storeWebsiteUrl(workspace);

  // THE REVIEW, READ AND NEVER RUN. A page load must not spend, and the act of
  // looking at an ad must not produce a verdict about it. The freshness is
  // re-derived from the CURRENT text on every read, so an edit shows as stale
  // without anything having had to clear a field.
  const review = adReviewFromRow(adRow);

  // What this ad is advertising, and — when it names a Shopify product — the
  // row itself. Both reads are workspace-scoped and neither spends: they are
  // our own collections, not Shopify.
  const subject = subjectFromRow(adRow);
  const shopifyConnection = await findShopifyConnection(workspaceId);
  const shopifyConnected = shopifyConnection?.accessTokenEnc != null;
  const subjectProduct = subject.shopifyProductRef
    ? await findShopifyProductForWorkspace(workspaceId, subject.shopifyProductRef)
    : null;

  // THE FORMAT AND ITS CARDS. Every card's picture, title and LINK are read
  // from the product row here — never stored on the card and never built from a
  // handle — so a product that has left the catalogue renders as gone rather
  // than as a link that 404s. The candidate list is the offerable catalogue,
  // which is the same `availableOnly` read the product picker uses.
  const adFormat = adFormatFromRow(adRow);
  const cardProducts = (
    await Promise.all(
      [...new Set(adFormat.cards.map((card) => card.shopifyProductRef))].map((ref) =>
        findShopifyProductForWorkspace(workspaceId, ref),
      ),
    )
  ).filter((product): product is NonNullable<typeof product> => product !== null);
  const cardCandidates = await listShopifyProducts(workspaceId, {
    availableOnly: true,
    limit: 200,
  });

  // THE FLOW, FROM STORED STATE. A tick means the step was completed, never
  // that the screen was opened — see `MetaFlowSteps`.
  const adSetVerdict = validateAdSetPlan(adSet);
  // The rail's own tick for the pictures, from stored state like every other.
  const adImages = await loadAdImageReadiness(workspaceId, metaPipelineId);
  const steps = metaFlowSteps({
    metaPipelineId,
    adSetSaved: adSetRow !== null,
    adSetReady: adSetVerdict.problems.length === 0,
    adImagesReady: adImages.complete,
    adImagesCount: { ready: adImages.ready, total: adImages.total },
    adWritten: isAdWritten(ad, adFormat.format),
    reviewCurrent: review.current,
    reviewClean: review.status === "passed",
    launched: fullyLaunched,
  });
  const next = nextMetaStep(steps);

  const verdict = validateAd({
    plan: ad,
    linkUrl,
    media: asset
      ? {
          status: asset.status,
          aspectRatio: asset.aspectRatio ?? null,
          width: asset.width ?? null,
          height: asset.height ?? null,
          contentType: asset.contentType ?? null,
          byteSize: asset.byteSize ?? null,
          metaImageHash: asset.metaImageHash ?? null,
        }
      : null,
    placements: adSet.placements,
    format: adFormat.format,
  });

  return (
    <s-page heading="Step 3 — Create your ad">
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href={`/app/meta-pipelines/${metaPipelineId}`}>
        {pipeline.name}
      </s-link>
      <s-button slot="secondary-actions" href={`/app/meta-pipelines/${metaPipelineId}/ad-set`}>
        Ad set
      </s-button>
      <s-button slot="secondary-actions" href={`/app/meta-pipelines/${metaPipelineId}`}>
        Back to campaign
      </s-button>

      <s-stack gap="base">
        <s-stack gap="small-200">
          <s-paragraph color="subdued">
            The words and the image a person actually sees, all on this screen. The campaign sets the objective and budget; the ad set decides who sees it and where.
          </s-paragraph>
          <s-stack direction="inline" gap="small-200">
            <s-badge tone="neutral" icon="social-ad">
              {pipeline.name}
            </s-badge>
            {/* THE BADGE NAMES THE STEP, not the campaign — this says the AD
                is complete, not that the campaign can launch. */}
            <s-badge tone={verdict.problems.length === 0 ? "success" : "warning"}>
              {verdict.problems.length === 0 ? "Ad ready" : `${verdict.problems.length} to fix`}
            </s-badge>
            {/* THE REVIEW'S OWN SIGNAL LIVES ON THE REVIEW STEP. This page is
                the words, the products and the format; the rail below shows
                whether the review is done. "Ad ready" stays because it is about
                THIS screen — whether Meta would accept the request at all. */}
            {adRow ? null : <s-badge tone="neutral">Not saved yet</s-badge>}
          </s-stack>
        </s-stack>

        <MetaFlowSteps steps={steps} current="ad" />

        {!metaView.campaigns.available && !launched ? (
          <s-banner tone="warning" heading="This campaign cannot launch on Meta yet">
            <s-paragraph>{metaView.campaigns.reason}</s-paragraph>
            <s-button slot="secondary-actions" href="/app/settings">
              Open settings
            </s-button>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {/* THE AD SET IS THIS AD'S PARENT, and an ad with no ad set has nowhere
            to run. Stated rather than blocking: the ad's own text is still worth
            writing first, and the launch is what refuses an incomplete build. */}
        {!adSetRow && !launched ? (
          <s-banner tone="info" heading="This ad has no ad set yet">
            <s-paragraph>
              An ad runs inside an ad set, which decides who sees it and where. AutoAds AI will
              use its defaults until you set one up — you can write the ad first.
            </s-paragraph>
            <s-button slot="secondary-actions" href={`/app/meta-pipelines/${metaPipelineId}/ad-set`}>
              Set it up
            </s-button>
          </s-banner>
        ) : null}

        <AdWorkspace
          metaPipelineId={metaPipelineId}
          // THE IMAGE PICKER IS NOT MOUNTED THIS PHASE. `AdMediaPanel`, its
          // routes and the asset row are all untouched and still work — the
          // picker is being reworked and comes back next phase. The verdict
          // below is unchanged: `asset` is still read and still passed to
          // `validateAd`, so an ad with no image carries the same warning it
          // always did (D61) and an attached one is still sent.
          // AFTER A SAVE, POINT AT WHAT IS NEXT. A confirmation that only
          // confirms leaves a merchant on a finished screen with nothing saying
          // the flow continues, which is how the review step went unnoticed.
          onSaved={
            <s-banner tone="success" heading="Ad saved">
              {/* SAVING HANDS OFF TO THE NEXT STEP. A confirmation that only
                  confirms leaves a merchant on a finished screen with nothing
                  saying the flow continues — which is how the review step went
                  unnoticed the first time. */}
              <s-paragraph>
                {`Nothing has reached Meta. Next: give each product in this ad a picture${
                  next && next.id !== "ad_images" && next.id !== "review"
                    ? `, and ${next.label.toLowerCase()} still needs finishing.`
                    : ", then AutoAds AI reviews the wording in its own step."
                }`}
              </s-paragraph>
              <s-button slot="secondary-actions" href={`/app/meta-pipelines/${metaPipelineId}/ad-images`}>
                Add the images
              </s-button>
            </s-banner>
          }
          initial={{
            saved: adRow !== null,
            ad: {
              name: ad.name,
              primaryText: ad.primaryText,
              headline: ad.headline,
              description: ad.description,
              callToAction: ad.callToAction,
              copyAngle: ad.copyAngle,
              concept: ad.concept,
            },
            adSet: adSetRow ? { id: adSetRow._id, summaryReady: true } : null,
            subject: {
              kind: subject.kind,
              productRef: subject.shopifyProductRef,
              label: subject.label ?? "",
              // RESOLVED ON THE SERVER, so a chosen product renders before the
              // picker has fetched anything — and so a reference whose row is
              // gone shows as gone rather than as an empty selection.
              product: subjectProduct
                ? {
                    id: subjectProduct._id,
                    title: subjectProduct.title,
                    priceMinMicros: subjectProduct.priceMinMicros ?? null,
                    priceMaxMicros: subjectProduct.priceMaxMicros ?? null,
                    currencyCode: subjectProduct.currencyCode ?? null,
                    imageUrl: subjectProduct.images[0]?.url ?? null,
                    status: subjectProduct.status ?? null,
                    availableForAds: subjectProduct.availableForAds,
                  }
                : null,
              // The option says "connect a store" rather than failing when there
              // is none — the page decides this, not the panel.
              shopifyConnected: shopifyConnected,
            },
            image: asset
              ? {
                  id: asset._id,
                  status: asset.status,
                  aspectRatio: asset.aspectRatio ?? null,
                  uploaded: Boolean(asset.metaImageHash),
                }
              : null,
            suggestedAspectRatio: suggestedAspectRatio(adSet.placements),
            format: adFormat.format,
            cards: resolveCards(adFormat.cards, cardProducts),
            cardCandidates: cardCandidates.map((product) => ({
              id: product._id,
              title: product.title,
              imageUrl: product.images[0]?.url ?? null,
              // READ FROM THE ROW, never built — so a freshly picked card shows
              // its real link straight away instead of waiting for a save.
              productUrl: product.productUrl ?? null,
              availableForAds: product.availableForAds,
            })),
            formatNote: SINGLE_IMAGE_ONLY,
            linkUrl,
            ctaOptions: CTA_OPTIONS,
            launched,
            summary: describeAd(ad, verdict),
            problems: verdict.problems,
            warnings: verdict.warnings,
            willSendImage: verdict.willSendImage,
            complete: verdict.complete,
            sendable: isSendableAd(verdict),
          }}
        />

        {/* WHAT COMES AFTER THIS SCREEN, stated rather than left to be found.
            The review is its OWN step now — this page is the words, the products
            and the format, and nothing else. */}
        <s-paragraph color="subdued">
          Next come the images, then AutoAds AI&rsquo;s own review of this wording, and then
          Preview and Launch. Neither of the last two is built yet — when Launch arrives it
          creates the campaign, ad set and ad on Meta <s-text type="strong">paused</s-text>, and Meta
          reviews the ad after that.
        </s-paragraph>
      </s-stack>
    </s-page>
  );
}
