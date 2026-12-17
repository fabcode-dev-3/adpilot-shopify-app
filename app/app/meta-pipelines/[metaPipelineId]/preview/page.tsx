import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { loadMetaLaunchState } from "@/lib/meta-ads/launch-status";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { findMetaAdPlan } from "@/lib/db/repo/meta-ad-plans";
import { findMetaAdSetPlan } from "@/lib/db/repo/meta-ad-set-plans";
import { findMetaConnection } from "@/lib/db/repo/connections";
import { findShopifyProductForWorkspace } from "@/lib/db/repo/shopify-products";
import { adPlanFromRow, adReviewFromRow, isAdWritten } from "@/lib/meta-ads/ad-plan";
import { adSetPlanFromRow, validateAdSetPlan } from "@/lib/meta-ads/ad-set-plan";
import { adFormatFromRow } from "@/lib/meta-ads/ad-format";
import { loadAdImagesView } from "@/lib/meta-ads/ad-image-view";
import {
  buildAdPreview,
  previewGate,
  type PreviewScopeInput,
} from "@/lib/meta-ads/ad-preview";
import { describePlacements } from "@/lib/meta-ads/placements";
import { buildAdState, adStateProductsFromScopes } from "@/lib/meta-ads/ad-state";
import { buildLaunchReview } from "@/lib/meta-ads/launch-review";
import { checkMetaLaunchReadiness } from "@/lib/meta-ads/launch-readiness";
import { describeMetaConnection } from "@/lib/workspace/meta-connection-state";
import { toPublicMetaConnection } from "@/lib/workspace/serialize";
import { AD_IMAGE_SLOTS, adImageProblems } from "@/lib/meta-ads/ad-images";
import { suggestedAspectRatio } from "@/lib/meta-ads/ad-media";
import { summariseReview } from "@/lib/creative/meta-policy-language";
import { geoTargetName } from "@/lib/google-ads/geo";
import { formatMicros } from "@/components/ui/format";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { MetaFlowSteps } from "@/components/campaigns/meta/MetaFlowSteps";
import { metaFlowSteps } from "@/components/campaigns/meta/meta-flow";
import { AdPreviewWorkspace } from "@/components/campaigns/preview/AdPreviewWorkspace";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

/**
 * THE PREVIEW STEP — what the ad will look like, and the button that sends it.
 *
 * `params` is a Promise in Next.js 16 — see AGENTS.md.
 *
 * GET NEVER SPENDS. The mockup is built entirely from stored rows and pure
 * functions: the ad, its cards, this workspace's product rows, the images the
 * Ad images step resolved. No Graph call and no model call on a page load — the
 * pre-launch check is a metered validate-only read and it is an explicit press.
 *
 * THE GATE IS THE FLOW'S OWN ORDER. A preview claims to show what would be sent,
 * so it is only offered once there IS something to send and once AutoAds AI's own
 * review has read it. `previewGate` decides; this page renders the refusal.
 *
 * Ported (Phase 8) from the SaaS `app/(dashboard)/workspaces/[id]/meta-pipelines/
 * [metaPipelineId]/preview/page.tsx`. Every read, the gate, the readiness and the props are
 * the SaaS's. Changed only where the conversion forces it:
 *   · the workspace comes from the verified Shopify session (`requirePageSession` +
 *     `ensureInstalled`, S3/S12) and the launch actor is the Shopify staff `sub` (S6); a
 *     missing pipeline is an `s-page` + `s-banner` with a link back (the SaaS EmptyState);
 *   · `PageHeader` → `s-page`: the campaign is the breadcrumb, "Back to the review" is a
 *     secondary action, the header badges and description sit at the top of the body; the
 *     gate's refusal `Alert` → `s-banner` with its fix link; `metadata` is dropped;
 *   · links are /app/..., the content route is `/api/creative-assets/{id}/content`, and no
 *     `workspaceId` prop is passed (S3). S8: the workspace website is `storeWebsiteUrl(workspace)`
 *     (the shop's primary domain, as the launch route reads it; the SaaS field was required).
 */
export default async function PreviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ metaPipelineId: string }>;
  searchParams: Promise<PageSearchParams>;
}) {
  const { metaPipelineId } = await params;
  const path = `/app/meta-pipelines/${metaPipelineId}/preview`;
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Preview and launch">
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
  const userId = session.staffUserId;

  const pipeline = await findMetaPipeline(workspaceId, metaPipelineId);
  if (!pipeline) {
    return (
      <s-page heading="Preview and launch">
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
  const linkUrl = pipeline.landingPageUrl ?? storeWebsiteUrl(workspace);

  const images = await loadAdImagesView(workspaceId, metaPipelineId, (assetId, status) =>
    status === "ready" || status === "attached"
      ? `/api/creative-assets/${assetId}/content`
      : null,
  );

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

  // The SaaS `PageHeader` meta (badges + description) and the flow rail, shared by both
  // branches below. The breadcrumb and the back action are the `s-page`'s own slots.
  const header = (
    <>
      <s-stack gap="small-200">
        <s-stack direction="inline" gap="small-200">
          <s-badge>{`Meta · ${pipeline.name}`}</s-badge>
          <s-badge tone={launched ? "success" : "neutral"}>
            {launched ? "Launched" : "Not launched"}
          </s-badge>
        </s-stack>
        <s-paragraph>
          What the ad will look like in each placement, and what launching would create. Everything
          is created paused.
        </s-paragraph>
      </s-stack>
      <MetaFlowSteps steps={steps} current="preview" />
    </>
  );
  const pageSlots = (
    <>
      <s-link slot="breadcrumb-actions" href={base}>
        {pipeline.name}
      </s-link>
      <s-button slot="secondary-actions" icon="arrow-left" href={`${base}/review`}>
        Back to the review
      </s-button>
    </>
  );

  // ── THE GATE ─────────────────────────────────────────────────────────────
  const gate = previewGate({
    adWritten: isAdWritten(ad, adFormat.format),
    imagesReady: images.readiness.complete,
    reviewCurrent: review.current,
    reviewStatus: review.status,
  });

  if (!gate.ok) {
    return (
      <s-page heading="Step 6 — Preview and launch">
        <AssistantPageButton />
        {pageSlots}
        <s-stack gap="large">
          {header}
          <s-banner tone="warning" heading="Not ready to preview">
            <s-paragraph>{gate.reason}</s-paragraph>
            <s-button slot="secondary-actions" href={`${base}/${gate.fixHref}`}>
              {gate.fixHref === "ad"
                ? "Write the ad"
                : gate.fixHref === "ad-images"
                  ? "Add the images"
                  : "Go to the review"}
            </s-button>
            <AskAssistantButton />
          </s-banner>
        </s-stack>
      </s-page>
    );
  }

  // ── THE SCOPES, JOINED TO THEIR PRODUCTS ─────────────────────────────────
  //
  // Every product read workspace-scoped, and the LINK comes off that row — never
  // built from a handle, so a card can only ever point where the store says.
  const scopes: PreviewScopeInput[] = await Promise.all(
    images.scopes.map(async (scope, index) => {
      const product = scope.productRef
        ? await findShopifyProductForWorkspace(workspaceId, scope.productRef)
        : null;
      const card = adFormat.cards[index];
      return {
        ...scope,
        headline: card?.headline ?? ad.headline,
        description: card?.description ?? ad.description,
        productUrl: product?.productUrl ?? null,
      };
    }),
  );

  const preview = buildAdPreview({
    format: adFormat.format,
    // THE PAGE'S REAL NAME NEEDS A GRAPH CALL, and a page load may not make one.
    // Its id is what this app holds, so the mockup says "Your Page" rather than
    // inventing a name.
    pageName: connection?.pageId ? "Your Page" : null,
    primaryText: ad.primaryText,
    headline: ad.headline,
    description: ad.description,
    callToAction: ad.callToAction,
    linkUrl,
    scopes,
    contentPathFor: (assetId) => `/api/creative-assets/${assetId}/content`,
  });

  const markets = adSet.locationCodes
    .map((code) => geoTargetName(code))
    .filter((name): name is string => name !== null);

  // ── WHAT WILL BE CREATED — the Review step's own model, from stored rows ──
  //
  // `buildAdState` is pure and already renders the Review step, so the launch
  // review and the review screen cannot describe the same campaign two ways.
  const adSetVerdict = validateAdSetPlan(adSet);
  const adState = buildAdState({
    campaignName: pipeline.name,
    objective: pipeline.objective,
    budget: formatMicros(pipeline.budgetDailyMicros, connection?.currencyCode ?? null),
    hasBudget: pipeline.budgetDailyMicros > 0,
    landingPageUrl: linkUrl,
    markets,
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
      scopes: images.scopes,
      cards: adFormat.cards,
      headline: ad.headline,
      description: ad.description,
      linkFor: (ref) => scopes.find((scope) => scope.productRef === ref)?.productUrl ?? null,
    }),
  });

  // ── BLOCKERS AND WARNINGS — every one from a rule that already gates ──────
  const policySummary = summariseReview({
    freshness: review.freshness,
    findings: review.findings,
    attempts: review.attempts,
    checkedAt: review.checkedAt ? review.checkedAt.toISOString() : null,
  });
  // THE AUTHORITATIVE READINESS — the SAME result the POST re-runs before it
  // queues and the worker re-runs before its first Meta mutation. Free: stored
  // rows and a dry-run plan, no Graph call and no upload on a page load.
  const readiness = await checkMetaLaunchReadiness({
    workspaceId,
    metaPipelineId,
    actorUserId: userId,
    workspaceWebsiteUrl: storeWebsiteUrl(workspace),
  });

  const launchReview = buildLaunchReview({
    readiness,
    adSetWarnings: adSetVerdict.warnings,
    adSetConfigured: adSetRow !== null,
    review: {
      freshness: review.freshness,
      status: review.status,
      warnings: policySummary.warnings,
    },
    imageWarnings: images.scopes.flatMap((scope, index) => {
      const approved = scope.images.find((image) => image.approved);
      return approved
        ? adImageProblems(approved).map((message) => ({
            product: scope.productTitle ?? `Card ${index + 1}`,
            message,
          }))
        : [];
    }),
    substituted: preview.substituted,
  });

  return (
    <s-page heading="Step 6 — Preview and launch">
      <AssistantPageButton />
      {pageSlots}
      <s-stack gap="large">
        {header}

        <AdPreviewWorkspace
          metaPipelineId={metaPipelineId}
          preview={preview}
          // THE REAL LAUNCH STATE, from the server's rows — the modal polls it
          // forward while a launch runs.
          initialLaunch={
            launchState ?? { state: "not_launched", failureCode: null, failureMessage: null, created: [], failedStep: null }
          }
          review={launchReview}
          adState={adState}
          images={{
            shapes: AD_IMAGE_SLOTS.map((slot) => `${slot.label} ${slot.sublabel}`),
            suggested: suggestedAspectRatio(adSet.placements),
          }}
          connection={(() => {
            // THE SAME STATE VIEW THE READINESS GATE READS — its sentence, its
            // availability — through the allow-list projection, so no credential
            // field can reach the client.
            const publicConnection = connection ? toPublicMetaConnection(connection) : null;
            const view = describeMetaConnection(publicConnection);
            return {
              headline: view.headline,
              detail: view.detail,
              usable: view.campaigns.available,
              accountName: publicConnection?.accountName ?? null,
              pageSelected: Boolean(publicConnection?.pageId),
              currencyCode: publicConnection?.currencyCode ?? null,
            };
          })()}
          policy={{
            label: policySummary.label,
            tone:
              policySummary.status === "passed"
                ? "success"
                : policySummary.status === "warning"
                  ? "warning"
                  : policySummary.status === "needs_attention"
                    ? "danger"
                    : "outline",
            headline: policySummary.headline,
            lastRun: policySummary.lastRun,
            blocking: policySummary.blocking,
            warnings: policySummary.warnings,
          }}
        />
      </s-stack>
    </s-page>
  );
}
