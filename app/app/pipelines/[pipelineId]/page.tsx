import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { loadWorkspaceSetup } from "@/lib/ui/workspace-setup";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { liveHref } from "@/lib/ui/live-routes";
import { findGoogleConnection } from "@/lib/db/repo/connections";
import { reconnectedSinceFailure } from "@/lib/google-ads/launch-retry";
import { findPipeline } from "@/lib/db/repo/pipelines";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { listKeywords, findAdCopy } from "@/lib/db/repo/campaign-build";
import { findCampaignForPipeline, listAdGroups, listChanges } from "@/lib/db/repo/campaigns";
import { listAdAssets, listAdGroupPlan } from "@/lib/db/repo/campaign-structure";
import { reviewFreshness } from "@/lib/copy/copy-fingerprint";
import { listAdGroupCopy } from "@/lib/db/repo/ad-group-copy";
import { hasStoreKnowledge } from "@/lib/store/knowledge";
import { CampaignOverview, type LifecycleStep } from "@/components/campaigns/CampaignOverview";
import type { PolicyReviewEntry } from "@/components/campaigns/GooglePolicySummary";
import { isSendable, validateRsaAssets, describeProblem, MAX_HEADLINES, MAX_DESCRIPTIONS, MIN_HEADLINES, MIN_DESCRIPTIONS } from "@/lib/copy/rsa";
import { APP_AD_MAX_DESCRIPTIONS, APP_AD_MAX_HEADLINES, appStoreLabel, validateAppAd } from "@/lib/google-ads/app-campaign";
import { LOCAL_MAX_DESCRIPTIONS, LOCAL_MAX_HEADLINES, imageRolesFor, validateLocalText } from "@/lib/google-ads/local-campaign";
import {
  YOUTUBE_MAX_DESCRIPTIONS,
  YOUTUBE_MAX_HEADLINES,
  validateYoutubeText,
  youtubeWatchUrl,
} from "@/lib/google-ads/youtube-campaign";
import { listGoogleImages } from "@/lib/db/repo/google-images";
import { countryCodeForGeoTarget, geoTargetName } from "@/lib/google-ads/geo";
import { FlowProgress } from "@/components/polaris/FlowProgress";
import { GoogleBuildWorkspace } from "@/components/campaigns/GoogleBuildWorkspace";
import {
  CAMPAIGN_TYPE_LABELS,
  OBJECTIVE_LABELS,
  formatMicros,
  formatDateTime,
} from "@/components/ui/format";
import { nextStepFor } from "@/lib/google-ads/next-step";
import { NextStepBanner } from "@/components/campaigns/NextStepBanner";
import { FeedLabelForm } from "@/components/campaigns/FeedLabelForm";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

const FLOW = ["Platform", "Campaign type", "Setup", "Review", "Launch"];

// ─────────────────────────────────────────────────────────────────────────────
// Ported from the SaaS `app/(dashboard)/workspaces/[id]/pipelines/[pipelineId]/page.tsx`
// (Phase 7). Every read, count, readiness rule, lifecycle step and sentence is unchanged.
//
// CHANGED (conversion-forced):
//   · The workspace comes from the verified session (S3): `requirePageSession` +
//     `ensureInstalled`; the connection view from `loadWorkspaceSetup`; the website is the
//     shop's (S8). No `workspaceId` prop reaches a component; every link is `/app/...`.
//   · A Meta build's id redirects to `/app/meta-pipelines/[id]` only once that page exists
//     (`liveHref`, Phase 8). Until then this page says it is a Meta campaign instead of
//     redirecting to a page that would 404.
//   · `PageHeader` → `s-page` (breadcrumb to Campaigns, "All campaigns" secondary action, the
//     type/objective/budget/market badges under it). `EmptyState` → an `s-banner` with a link
//     back. Cards → `s-section`; the numbered step glyph → a check icon when done or the
//     step number as a badge.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * ONE GOOGLE CAMPAIGN BUILD.
 *
 * The remaining half of the campaign flow: the wizard produced the draft, and
 * this page owns keywords, ad copy, review and launch. It opens at whichever of
 * those the build actually needs, which is what makes a half-finished build
 * resumable in the interface as well as in the data.
 *
 * NO PLATFORM READ HAPPENS ON LOAD. The launch validation is an explicit click,
 * because it is a metered call to Google; the page renders stored state only.
 */
export default async function PipelinePage({
  params,
  searchParams,
}: {
  params: Promise<{ pipelineId: string }>;
  searchParams: Promise<PageSearchParams>;
}) {
  const [{ pipelineId }, sp] = await Promise.all([params, searchParams]);
  const path = `/app/pipelines/${pipelineId}`;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Campaign">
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

  const pipeline = await findPipeline(workspaceId, pipelineId);
  if (!pipeline) {
    // A META BUILD'S ID ON THE GOOGLE ROUTE. This page is Google-only — its
    // status, assets and policy review are Google's — so a Meta id is sent to
    // the Meta page that owns it rather than rendered with Google's fields, or
    // reported as missing when it is not. Workspace-scoped like every read.
    if (await findMetaPipeline(workspaceId, pipelineId)) {
      const metaHref = liveHref(`/app/meta-pipelines/${pipelineId}`);
      if (metaHref) redirect(metaHref);
      return (
        <s-page heading="Meta campaign">
          <AssistantPageButton />
          <s-link slot="breadcrumb-actions" href="/app/campaigns">
            Campaigns
          </s-link>
          <s-banner tone="info" heading="This is a Meta campaign">
            <s-paragraph>
              It opens on the Meta campaign page, which is not available in this version of AutoAds AI yet. Your other
              campaigns are in Campaigns.
            </s-paragraph>
            <s-button slot="secondary-actions" href="/app/campaigns">
              Back to campaigns
            </s-button>
          </s-banner>
        </s-page>
      );
    }
    return (
      <s-page heading="Campaign not found">
        <s-link slot="breadcrumb-actions" href="/app/campaigns">
          Campaigns
        </s-link>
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

  const [view, keywords, adCopy, launchedCampaign, crawled, adGroupPlanRows, adGroupCopyRows, localImageRows] =
    await Promise.all([
      loadWorkspaceSetup(workspace),
      listKeywords(workspaceId, pipelineId),
      findAdCopy(workspaceId, pipelineId),
      findCampaignForPipeline(workspaceId, pipelineId),
      hasStoreKnowledge(workspaceId),
      // Read unconditionally, same as `keywords`/`adCopy` above — the same
      // rows the ad copy step and the pre-launch review already read, not a
      // new query shape.
      listAdGroupPlan(workspaceId, pipelineId),
      listAdGroupCopy(workspaceId, pipelineId),
      // Local store visits only: the asset group's images (our own rows).
      pipeline.campaignType === "local" || pipeline.campaignType === "youtube"
        ? listGoogleImages(workspaceId, pipelineId)
        : Promise.resolve([]),
    ]);
  const localImageRoles = new Set(localImageRows.map((row) => row.role));
  const requiredImageRoles = imageRolesFor(pipeline.campaignType);
  const localImagesComplete = requiredImageRoles.every((role) => localImageRoles.has(role));

  // Only read for a launched campaign — a build that has not launched has no
  // created ad groups and no launch record.
  //
  // ALL of the build's assets, not only the approved ones: a campaign whose
  // launch sent none because none were approved used to render three empty
  // sections and "0", with nothing saying the build holds assets at all.
  const [createdAdGroups, buildAssets, changes] = launchedCampaign
    ? await Promise.all([
        listAdGroups(workspaceId, launchedCampaign._id),
        listAdAssets(workspaceId, pipelineId),
        listChanges(workspaceId, { campaignId: launchedCampaign._id, limit: 200 }),
      ])
    : [[], [], []];

  // WHAT THE LAUNCH SENT, FROM THE LAUNCH'S OWN RECORD. The newest applied
  // `campaign_created` entry — a relaunch writes its own — carries the
  // `assetCount` of the plan that went to Google. Null when there is no such
  // entry (the change-log write never throws, so it can be missing).
  const launchEntry = changes.find(
    (change) => change.kind === "campaign_created" && change.outcome === "applied",
  );
  const loggedAssetCount = (launchEntry?.detail as { assetCount?: unknown } | undefined)
    ?.assetCount;
  const assetsSentAtLaunch = typeof loggedAssetCount === "number" ? loggedAssetCount : null;

  // An App campaign has no keywords and one app ad with its own limits.
  const isApp = pipeline.campaignType === "app";
  // Local store visits (Performance Max): no keywords; its text has its own limits.
  const isLocal = pipeline.campaignType === "local";
  // YouTube (Demand Gen on YouTube only): no keywords; its text has its own limits.
  const isYoutube = pipeline.campaignType === "youtube";
  const copyProblems = adCopy
    ? isYoutube
      ? validateYoutubeText(adCopy.headlines, adCopy.longHeadlines ?? [], adCopy.descriptions).map(
          (problem) => problem.message,
        )
      : isLocal
      ? validateLocalText(adCopy.headlines, adCopy.longHeadlines ?? [], adCopy.descriptions).map(
          (problem) => problem.message,
        )
      : isApp
      ? validateAppAd(adCopy.headlines, adCopy.descriptions).map((problem) => problem.message)
      : validateRsaAssets(adCopy).map(describeProblem)
    : [];
  const maxHeadlines = isYoutube
    ? YOUTUBE_MAX_HEADLINES
    : isLocal
      ? LOCAL_MAX_HEADLINES
      : isApp
        ? APP_AD_MAX_HEADLINES
        : MAX_HEADLINES;
  const maxDescriptions = isYoutube
    ? YOUTUBE_MAX_DESCRIPTIONS
    : isLocal
      ? LOCAL_MAX_DESCRIPTIONS
      : isApp
        ? APP_AD_MAX_DESCRIPTIONS
        : MAX_DESCRIPTIONS;

  const enabledKeywords = keywords.filter((keyword) => keyword.enabled).length;
  const headlineCount = adCopy?.headlines?.length ?? 0;
  const descriptionCount = adCopy?.descriptions?.length ?? 0;
  const copySendable = adCopy
    ? isApp || isLocal || isYoutube
      ? copyProblems.length === 0
      : isSendable(adCopy)
    : false;

  // ── THE AD COPY CARD'S OWN PROGRESS, GROUP-AWARE ────────────────────────
  //
  // DISPLAY ONLY. `copySendable`, `adCopyReady`, `buildReady`, `copyProblems`
  // and the lifecycle "Ad copy ready" step below all keep reading the legacy
  // campaign-level `adCopy` exactly as before. This block only decides what
  // the "Ad copy" card's own description and badge SAY, mirroring the same
  // `groupCopyRows.length > 0` rule the ad copy step and the pre-launch
  // review already use to tell the two shapes apart.
  const groupBasedAdCopy = adGroupCopyRows.length > 0;
  const copyByGroupId = new Map(adGroupCopyRows.map((row) => [String(row.adGroupId), row]));
  const groupAdCopySummary = groupBasedAdCopy
    ? (() => {
        // EVERY PLANNED AD GROUP COUNTS TOWARD THE TOTAL, not only the ones
        // with copy already written — a group with nothing written is real,
        // outstanding progress, not a group to leave out of the denominator.
        let headlines = 0;
        let descriptions = 0;
        for (const group of adGroupPlanRows) {
          const own = copyByGroupId.get(String(group._id));
          headlines += own?.headlines.length ?? 0;
          descriptions += own?.descriptions.length ?? 0;
        }
        return {
          groupCount: adGroupPlanRows.length,
          headlines,
          headlinesRequired: adGroupPlanRows.length * MAX_HEADLINES,
          descriptions,
          descriptionsRequired: adGroupPlanRows.length * MAX_DESCRIPTIONS,
        };
      })()
    : null;

  // ── STEP READINESS, FROM THE SAME COUNTS EVERYTHING ELSE ON THIS PAGE USES ──
  // `enabledKeywords > 0` is the real gate: it is the exact condition the ad
  // copy generator's own `enable_keywords` blocker checks, so a keyword step
  // this page calls "ready" is a step the next one will actually accept.
  // Nothing here is a new rule — it is the two existing counts, named.
  const keywordsReady = isApp || isLocal || isYoutube || enabledKeywords > 0;
  const adCopyReady = copySendable;
  const buildReady = keywordsReady && adCopyReady;

  // THE ONE THING TO DO NEXT, in plain words. It orders the work only; the review and the
  // launch still decide what is allowed. Group-based copy is judged per planned ad group.
  const groupsWithCopy = adGroupPlanRows.filter((group) => {
    const own = copyByGroupId.get(String(group._id));
    return (own?.headlines.length ?? 0) >= MIN_HEADLINES && (own?.descriptions.length ?? 0) >= MIN_DESCRIPTIONS;
  }).length;
  const nextStep = nextStepFor({
    workspaceId,
    pipelineId,
    campaignType: pipeline.campaignType,
    feedLabel: pipeline.feedLabel ?? null,
    keywordsAdded: keywords.filter((keyword) => !keyword.isSeed).length,
    keywordsSelected: enabledKeywords,
    groupBased: groupBasedAdCopy,
    groupsTotal: adGroupPlanRows.length,
    groupsWithCopy,
    campaignCopySendable: copySendable,
    stage: pipeline.stage,
    launched: launchedCampaign !== null || pipeline.stage === "launched",
    imagesComplete: localImagesComplete,
  });

  // THE STORED POLICY VERDICTS, one per ad the launch built from: each planned
  // ad group's own copy when the copy is group-based, else the campaign-level
  // ad. The same rows and the same freshness rule the ad copy step shows.
  const policyReview: PolicyReviewEntry[] = groupBasedAdCopy
    ? adGroupPlanRows.map((group) => {
        const own = copyByGroupId.get(String(group._id));
        return {
          groupName: group.name,
          status: own?.policyStatus ?? "unknown",
          freshness: own ? reviewFreshness(own) : "unreviewed",
        };
      })
    : adCopy
      ? [{ groupName: null, status: adCopy.policyStatus, freshness: reviewFreshness(adCopy) }]
      : [];

  const adCopyBadge = groupAdCopySummary
    ? `${groupAdCopySummary.groupCount} ad group${groupAdCopySummary.groupCount === 1 ? "" : "s"} · ` +
      `${groupAdCopySummary.headlines}/${groupAdCopySummary.headlinesRequired} headlines · ` +
      `${groupAdCopySummary.descriptions}/${groupAdCopySummary.descriptionsRequired} descriptions`
    : `${headlineCount}/${maxHeadlines} · ${descriptionCount}/${maxDescriptions}`;
  const adCopyDescription = groupBasedAdCopy
    ? "Each ad group in this campaign has its own headlines and descriptions."
    : pipeline.campaignType === "rsa"
      ? "The headlines and descriptions this campaign’s responsive search ad was built from."
      : "The headlines and descriptions this campaign’s ads were built from.";

  const currency = view.google?.currencyCode ?? null;
  const launched = Boolean(launchedCampaign) || pipeline.stage === "launched";

  // The wizard's step 3 is done by definition — this build exists. Review is
  // step 4 and launch step 5, so the rail sits on whichever of those applies.
  const flowIndex = launched ? 4 : 3;

  /**
   * The lifecycle, from stored state only.
   *
   * Each step is `done` because a row says so — a completed crawl, an enabled
   * keyword, copy that passes the asset rules, a Campaign that exists. Nothing
   * is assumed from the stage alone, so a build cannot show a finished step it
   * never actually finished.
   */
  const lifecycle: LifecycleStep[] = [
    {
      label: "Site crawl",
      detail: crawled
        ? "Your website has been read for context and keywords."
        : "Your website has not been read yet.",
      state: crawled ? "done" : "todo",
    },
    isYoutube
      ? {
          label: "YouTube video",
          detail: pipeline.youtubeVideoId
            ? `${youtubeWatchUrl(pipeline.youtubeVideoId)} — shown on YouTube only, bidding for clicks.`
            : "No YouTube video has been set.",
          state: pipeline.youtubeVideoId ? "done" : "todo",
        }
      : isLocal
      ? {
          label: "Business name",
          detail: pipeline.businessName
            ? `"${pipeline.businessName}" is shown on the ads. Store locations come from the Business Profile linked in Google Ads.`
            : "No business name has been set.",
          state: pipeline.businessName ? "done" : "todo",
        }
      : isApp
      ? {
          label: "App chosen",
          detail: pipeline.appId
            ? `${pipeline.appId} on ${pipeline.appStore ? appStoreLabel(pipeline.appStore) : "its store"}.`
            : "No app has been chosen.",
          state: pipeline.appId ? "done" : "todo",
        }
      : {
          label: "Keywords approved",
          detail:
            enabledKeywords > 0
              ? `${enabledKeywords} keyword${enabledKeywords === 1 ? "" : "s"} enabled for launch.`
              : "No keywords are enabled yet.",
          state: enabledKeywords > 0 ? "done" : "todo",
        },
    {
      label: "Ad copy ready",
      detail: copySendable
        ? `${headlineCount} headlines and ${descriptionCount} descriptions, within Google's limits.`
        : "The copy does not yet pass Google's asset rules.",
      state: copySendable ? "done" : "todo",
    },
    {
      label: "Campaign live",
      detail: launchedCampaign
        ? "Created on the Google Ads account, paused."
        : "Not launched yet.",
      state: launchedCampaign ? "done" : "current",
    },
  ];

  const typeLabel = CAMPAIGN_TYPE_LABELS[pipeline.campaignType] ?? pipeline.campaignType;
  const objectiveLabel = OBJECTIVE_LABELS[pipeline.objective] ?? pipeline.objective;
  const marketLabel = pipeline.locationCode
    ? (geoTargetName(pipeline.locationCode) ?? `Market ${pipeline.locationCode}`)
    : "No target market yet";
  const googleConnection = launchedCampaign ? null : await findGoogleConnection(workspaceId);

  return (
    <s-page heading={pipeline.name}>
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href="/app/campaigns">
        Campaigns
      </s-link>
      <s-button slot="secondary-actions" href="/app/campaigns">
        All campaigns
      </s-button>

      <s-stack gap="base">
        <s-stack gap="small-200">
          <s-paragraph color="subdued">
            {launchedCampaign
              ? pipeline.landingPageUrl ?? "This campaign exists on your Google Ads account."
              : "Add keywords and ad copy, then have the platform validate the campaign before anything is created."}
          </s-paragraph>
          <s-stack direction="inline" gap="small-200">
            <s-badge tone="neutral" icon="search">
              {typeLabel}
            </s-badge>
            <s-badge tone="neutral">{objectiveLabel}</s-badge>
            <s-badge tone="neutral">{`${formatMicros(pipeline.budgetDailyMicros, currency)}/day`}</s-badge>
            <s-badge tone={pipeline.locationCode ? "neutral" : "warning"}>{marketLabel}</s-badge>
          </s-stack>
        </s-stack>

        {/* A LAUNCHED BUILD IS A CAMPAIGN TO MANAGE; AN UNLAUNCHED ONE IS A FORM.
            The two need different pages, and showing the wizard rail and the
            "validate before anything is created" copy over a campaign that has
            already been created reads as though nothing happened. */}
        {launchedCampaign ? (
          <CampaignOverview
            pipelineId={pipelineId}
            campaignId={launchedCampaign._id}
            campaignName={launchedCampaign.campaignName}
            landingPageUrl={pipeline.landingPageUrl ?? null}
            campaignTypeLabel={typeLabel}
            status={launchedCampaign.localStatus}
            statusConfirmedAt={
              launchedCampaign.statusConfirmedAt
                ? launchedCampaign.statusConfirmedAt.toISOString()
                : null
            }
            dailyBudgetMicros={launchedCampaign.budgetDailyMicros}
            lifecycle={lifecycle}
            keywordsAdded={keywords.filter((keyword) => !keyword.isSeed).length}
            keywordsEnabled={enabledKeywords}
            copySendable={copySendable}
            adCopyBadge={adCopyBadge}
            adCopyDescription={adCopyDescription}
            adGroups={createdAdGroups.map((group) => ({
              id: String(group._id),
              name: group.name,
              keywordCount: group.keywordCount,
              finalUrl: group.finalUrl ?? null,
            }))}
            assetsSentAtLaunch={assetsSentAtLaunch}
            policyReview={policyReview}
            assets={buildAssets.map((asset) => ({
              kind: asset.kind,
              approved: asset.approved,
              linkText: asset.linkText ?? null,
              description1: asset.description1 ?? null,
              description2: asset.description2 ?? null,
              finalUrl: asset.finalUrl ?? null,
              calloutText: asset.calloutText ?? null,
              snippetHeader: asset.snippetHeader ?? null,
              snippetValues: asset.snippetValues ?? null,
            }))}
          />
        ) : (
          <>
            <FlowProgress steps={FLOW} currentIndex={flowIndex} />

            {!pipeline.locationCode ? (
              <s-banner tone="warning" heading="This campaign has no target market">
                <s-paragraph>
                  A market is required at launch and is never assumed — the reference implementation silently
                  geo-targeted every campaign at whatever a config value named, regardless of the market chosen. Set
                  one on this build&apos;s settings before launching.
                </s-paragraph>
                <AskAssistantButton />
              </s-banner>
            ) : null}

            {/* ── what will be created, from stored settings only ────────────── */}
            <s-section heading="What this campaign will create">
              <s-stack gap="base">
                <s-text color="subdued">
                  The settings AutoAds AI will send. Nothing here was read back from the platform.
                </s-text>
                <s-grid gridTemplateColumns="@container (inline-size > 640px) 1fr 1fr 1fr 1fr, 1fr 1fr" gap="base">
                  <Detail label="Campaign type" value={typeLabel} />
                  <Detail label="Objective" value={objectiveLabel} />
                  <Detail
                    label="Daily budget"
                    value={`${formatMicros(pipeline.budgetDailyMicros, currency)}${currency ? "" : " (account currency)"}`}
                  />
                  <Detail
                    label="Target market"
                    value={
                      pipeline.locationCode
                        ? (geoTargetName(pipeline.locationCode) ?? String(pipeline.locationCode))
                        : "Not chosen"
                    }
                  />
                  <Detail
                    label="Landing page"
                    value={pipeline.landingPageUrl ?? `${storeWebsiteUrl(workspace)} (this business's site)`}
                    wide
                  />
                  {/* No "Launched" row here: this branch only renders for a build
                      that has NOT launched, so the value could never be anything. */}
                  <Detail label="Created" value={formatDateTime(pipeline.createdAt)} />
                </s-grid>
              </s-stack>
            </s-section>

            {/* ── THE TWO STEPS, AS SUMMARIES ──────────────────────────────────────
                Each step owns its own route; what is left on this page is the
                summary, the way in, and the validation.

                THE STEP MARKER AND THE DISABLED AD-COPY STEP ARE THE SAME
                READINESS RULE, TOLD TWICE. `keywordsReady` — at least one keyword
                selected to launch — is what marks step 1 done, and it is the exact
                reason step 2 is unusable until then. */}
            {nextStep ? (
              <NextStepBanner
                step={nextStep}
                action={
                  nextStep.id === "feed_label" ? (
                    <FeedLabelForm
                      pipelineId={pipelineId}
                      merchantCenterId={view.google?.merchantCenterId ?? null}
                      suggestion={pipeline.locationCode != null ? countryCodeForGeoTarget(pipeline.locationCode) : null}
                    />
                  ) : undefined
                }
              />
            ) : null}
            <s-stack gap="small-300">
              <s-text color="subdued">Build this campaign</s-text>
              <s-grid gridTemplateColumns={isApp ? "1fr" : "@container (inline-size > 640px) 1fr 1fr, 1fr"} gap="base">
                {isApp || isLocal || isYoutube ? null : (
                  <s-section heading="Keywords">
                    <s-stack gap="small-300">
                      <StepMarker index={1} done={keywordsReady} />
                      <s-paragraph color="subdued">
                        Add terms or upload a Keyword Planner CSV, analyze them, and pick the set that launches.
                      </s-paragraph>
                      <s-stack direction="inline" gap="small-200">
                        <s-badge tone={keywords.length > 0 ? "success" : "neutral"}>{keywords.length} added</s-badge>
                        {enabledKeywords > 0 ? <s-badge tone="info">{enabledKeywords} selected</s-badge> : null}
                      </s-stack>
                      <s-stack direction="inline" gap="small-300" alignItems="center">
                        <s-button variant={keywordsReady ? "secondary" : "primary"} href={`/app/pipelines/${pipelineId}/keywords`}>
                          Open keywords step
                        </s-button>
                        {!keywordsReady ? (
                          <s-text color="subdued">Select at least one keyword to unlock ad copy.</s-text>
                        ) : null}
                      </s-stack>
                    </s-stack>
                  </s-section>
                )}

                <s-section heading="Ad copy">
                  <s-stack gap="small-300">
                    <StepMarker index={2} done={adCopyReady} />
                    <s-paragraph color="subdued">
                      {copyProblems.length > 0
                        ? `${copyProblems.length} problem${copyProblems.length === 1 ? "" : "s"} to fix before this can launch.`
                        : groupBasedAdCopy
                          ? "Each ad group in this campaign writes its own headlines and descriptions."
                          : isYoutube
                            ? "The headlines, long headlines and descriptions shown with your video on YouTube."
                            : isLocal
                            ? "The headlines, long headlines and descriptions Google builds this Performance Max campaign's ads from."
                            : isApp
                            ? "The headlines and descriptions of this campaign's app ad."
                            : "The headlines and descriptions this campaign's responsive search ad is built from."}
                    </s-paragraph>
                    <s-box>
                      <s-badge tone={adCopyReady ? "success" : "neutral"}>
                        {groupAdCopySummary
                          ? `${groupAdCopySummary.groupCount} ad group${groupAdCopySummary.groupCount === 1 ? "" : "s"} · ` +
                            `${groupAdCopySummary.headlines}/${groupAdCopySummary.headlinesRequired} headlines · ` +
                            `${groupAdCopySummary.descriptions}/${groupAdCopySummary.descriptionsRequired} descriptions`
                          : `${headlineCount}/${maxHeadlines} headlines · ${descriptionCount}/${maxDescriptions} descriptions`}
                      </s-badge>
                    </s-box>
                    <s-stack direction="inline" gap="small-300" alignItems="center">
                      <s-button
                        variant={keywordsReady && !adCopyReady ? "primary" : "secondary"}
                        href={keywordsReady ? `/app/pipelines/${pipelineId}/ad-copy` : undefined}
                        disabled={!keywordsReady}
                        accessibilityLabel={!keywordsReady ? "Complete the Keywords step first." : undefined}
                      >
                        Open ad copy step
                      </s-button>
                      {!keywordsReady ? (
                        <s-stack direction="inline" gap="small-100" alignItems="center">
                          <s-icon type="alert-triangle" tone="warning" size="small" />
                          <s-text tone="warning">Complete the Keywords step first.</s-text>
                        </s-stack>
                      ) : null}
                    </s-stack>
                  </s-stack>
                </s-section>

                {isLocal || isYoutube ? (
                  <s-section heading={isYoutube ? "Logo" : "Images"}>
                    <s-stack gap="small-300">
                      <StepMarker index={2} done={localImagesComplete} />
                      <s-paragraph color="subdued">
                        {isYoutube
                          ? "Your logo, shown beside your video. Cropped to a square."
                          : "A landscape image, a square image and your logo, each cropped to Google's exact shape."}
                      </s-paragraph>
                      <s-box>
                        <s-badge tone={localImagesComplete ? "success" : "neutral"}>
                          {`${requiredImageRoles.filter((role) => localImageRoles.has(role)).length}/${requiredImageRoles.length} added`}
                        </s-badge>
                      </s-box>
                      <s-box>
                        <s-button variant={localImagesComplete ? "secondary" : "primary"} href={`/app/pipelines/${pipelineId}/images`}>
                          Open images step
                        </s-button>
                      </s-box>
                    </s-stack>
                  </s-section>
                ) : null}
              </s-grid>
            </s-stack>
          </>
        )}

        {!launchedCampaign ? (
          <s-box id="launch">
            <GoogleBuildWorkspace
              pipelineId={pipelineId}
              stage={pipeline.stage}
              launched={launched}
              lastErrorCode={pipeline.lastErrorCode ?? null}
              lastErrorMessage={pipeline.lastErrorMessage ?? null}
              reconnectedSinceFailure={reconnectedSinceFailure(pipeline.lastErrorAt, googleConnection?.consentedAt)}
              ready={buildReady}
            />
          </s-box>
        ) : null}
      </s-stack>
    </s-page>
  );
}

function Detail({ label, value, wide }: { label: string; value: string; wide?: boolean }) {
  return (
    <s-grid-item gridColumn={wide ? "span 2" : "auto"}>
      <s-stack gap="small-100">
        <s-text color="subdued">{label}</s-text>
        <s-text type="strong">{value}</s-text>
      </s-stack>
    </s-grid-item>
  );
}

/**
 * A numbered step marker — done shows a check, otherwise the step's ordinal.
 * The same reading `CampaignOverview`'s lifecycle uses, so a build reads as one
 * continuous flow before and after launch.
 */
function StepMarker({ index, done }: { index: number; done: boolean }) {
  return (
    <s-stack direction="inline" gap="small-100" alignItems="center">
      {done ? <s-icon type="check-circle" tone="success" size="small" /> : null}
      <s-badge tone={done ? "success" : "neutral"}>{done ? `Step ${index} done` : `Step ${index}`}</s-badge>
    </s-stack>
  );
}
