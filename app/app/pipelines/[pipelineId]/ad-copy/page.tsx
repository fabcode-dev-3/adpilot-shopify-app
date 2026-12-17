import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { findPipeline } from "@/lib/db/repo/pipelines";
import { findAdCopy } from "@/lib/db/repo/campaign-build";
import { listAdAssets, listNegatives, listAdGroupPlan } from "@/lib/db/repo/campaign-structure";
import { listAdGroupCopy } from "@/lib/db/repo/ad-group-copy";
import { listLaunchableKeywords } from "@/lib/db/repo/campaign-build";
import { groupKeywordsForLaunch } from "@/lib/keywords/ad-group-plan";
import { resolveCopySurface } from "@/lib/copy/copy-surface";
import { reviewFreshness, assetReviewFreshness } from "@/lib/copy/copy-fingerprint";
import { toAssetUnion } from "@/lib/copy/asset-input";
import { assetServingAdvice } from "@/lib/copy/ad-assets";
import { campaignAssetSlots } from "@/lib/copy/policy-fanout";
import { findCampaignForPipeline } from "@/lib/db/repo/campaigns";
import { isSendable, validateRsaAssets, describeProblem } from "@/lib/copy/rsa";
import { validateAppAd } from "@/lib/google-ads/app-campaign";
import { validateLocalText } from "@/lib/google-ads/local-campaign";
import { validateYoutubeText } from "@/lib/google-ads/youtube-campaign";
import { approvalNotice } from "@/lib/copy/approval-notice";
import { describeNegativeMatchType } from "@/lib/keywords/negatives";
import { KEYWORD_MATCH_TYPE_VALUES } from "@/lib/domain/vocabulary";
import { CopyPanel } from "@/components/campaigns/GoogleBuildWorkspace";
import { AdGroupCopyWorkspace } from "@/components/campaigns/adcopy/AdGroupCopyWorkspace";
import { GroupPolicyReviewPanel } from "@/components/campaigns/adcopy/GroupPolicyReviewPanel";
import { AdAssetsPanel } from "@/components/campaigns/AdAssetsPanel";
import { PolicyReviewPanel } from "@/components/campaigns/PolicyReviewPanel";
import { NegativeKeywordsPanel } from "@/components/campaigns/NegativeKeywordsPanel";
import { LaunchControl } from "@/components/campaigns/LaunchControl";
import { RelaunchControl } from "@/components/campaigns/RelaunchControl";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

// ─────────────────────────────────────────────────────────────────────────────
// Ported (Phase 7) from the SaaS
// `app/(dashboard)/workspaces/[id]/pipelines/[pipelineId]/ad-copy/page.tsx`. Every read,
// the surface rule, the lock rule, the panel order and every prop computation are the
// SaaS's. Changed only where the conversion forces it:
//   · the workspace comes from the verified Shopify session (`requirePageSession` +
//     `ensureInstalled`, S3/S12) instead of `currentUserId` + `loadWorkspaceView(userId, id)`;
//     a missing pipeline is an `s-page` + `s-banner` with a link back;
//   · `PageHeader` → `s-page heading="Ad copy"`: the campaign is the breadcrumb, the
//     back link (keywords, or the campaign for App/Local/YouTube) is a secondary action,
//     and the description is the page's first paragraph. LaunchControl / RelaunchControl
//     render their own button and modal, so they sit at the top of the page body rather
//     than in the header slot;
//   · `workspace.websiteUrl` → `storeWebsiteUrl(workspace)` (S8: the shop's primary domain);
//   · links are /app/...; no `workspaceId` prop is passed to any panel (S3);
//   · Alert / ButtonLink → s-banner / s-button. `metadata` is dropped (the admin owns the title).
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// THE AD COPY STEP — its own route, beside the keywords step.
//
// It mounts the SAME `CopyPanel` the review page used to hold — two full editors
// for one field is two places to type the same thing with nothing saying which
// the launch reads — and the two panels that belong beside it: the verdict on
// the copy, and the extensions that ride along with it.
//
// EACH PANEL OWNS ITS OWN REQUESTS. There is no page-level save: the copy editor
// writes through `PUT /copy`, every extension is its own document written as it
// is edited, and the review is its own call.
//
// ── THE ORDER IS THE AD, THEN WHAT RIDES WITH IT, THEN THE VERDICT ──
//
// Copy, extensions, review. The review is LAST because it judges everything
// above it.
// ─────────────────────────────────────────────────────────────────────────────

export default async function AdCopyStepPage({
  params,
  searchParams,
}: {
  params: Promise<{ pipelineId: string }>;
  searchParams: Promise<PageSearchParams>;
}) {
  const { pipelineId } = await params;
  const path = `/app/pipelines/${pipelineId}/ad-copy`;
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Ad copy">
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
    return (
      <s-page heading="Ad copy">
        <s-banner tone="warning" heading="That campaign could not be found">
          <s-paragraph>
            It may have been deleted, or the link may be out of date. Your other campaigns are in
            Campaigns.
          </s-paragraph>
          <s-button slot="secondary-actions" href="/app/campaigns">
            Back to campaigns
          </s-button>
        </s-banner>
      </s-page>
    );
  }

  const [adCopy, launchedCampaign, assetRows, negativeRows, adGroupRows, groupCopyRows, launchable] =
    await Promise.all([
    findAdCopy(workspaceId, pipelineId),
    findCampaignForPipeline(workspaceId, pipelineId),
    listAdAssets(workspaceId, pipelineId),
    // BOTH SCOPED TO THIS WORKSPACE AND THIS PIPELINE, like every other read on
    // this page. A negative belongs to one campaign and there is no read here
    // that could return another's.
    listNegatives(workspaceId, pipelineId),
    listAdGroupPlan(workspaceId, pipelineId),
    listAdGroupCopy(workspaceId, pipelineId),
    listLaunchableKeywords(workspaceId, pipelineId),
  ]);

  const websiteUrl = storeWebsiteUrl(workspace);
  const launched = Boolean(launchedCampaign) || pipeline.stage === "launched";
  /**
   * The campaign this build launched has been DELETED at Google.
   *
   * From the last completed reconcile read, never a guess. It reopens this
   * screen for editing: a relaunch sends what is approved AT THAT MOMENT, so a
   * merchant who cannot approve a sitelink here cannot get it onto the new
   * campaign at all. Locking exists to stop the copy on screen disagreeing with
   * a LIVE ad; there is no live ad to disagree with.
   */
  const deleted = launchedCampaign?.localStatus === "removed";
  const locked = launched && !deleted;

  // ── WHICH SCREEN THIS CAMPAIGN GETS ─────────────────────────────────────
  //
  // One pure rule, `resolveCopySurface`, so the decision is testable and lives
  // in one place rather than as a condition in JSX.
  // An App campaign has one app ad, no extensions and no negative keywords.
  const isApp = pipeline.campaignType === "app";
  // Local store visits (Performance Max): no keywords and no campaign negatives,
  // but it does take sitelinks, callouts and snippets as campaign assets.
  const isLocal = pipeline.campaignType === "local";
  // YouTube (Demand Gen on YouTube only): no keywords, negatives or extensions.
  const isYoutube = pipeline.campaignType === "youtube";
  const localProblems = adCopy
    ? (isYoutube
        ? validateYoutubeText(adCopy.headlines, adCopy.longHeadlines ?? [], adCopy.descriptions)
        : validateLocalText(adCopy.headlines, adCopy.longHeadlines ?? [], adCopy.descriptions)
      ).map((problem) => problem.message)
    : [];
  const surface = resolveCopySurface({
    groupCopyCount: groupCopyRows.length,
    campaignHasCopy: (adCopy?.headlines?.length ?? 0) > 0,
    adGroupCount: adGroupRows.length,
    campaignType: pipeline.campaignType,
  });

  // The grouping is resolved through the SHARED rule, so the ad groups this
  // screen shows are the ad groups the launch will build.
  const bucketed = new Map(
    groupKeywordsForLaunch(
      launchable.map((row) => ({ text: row.text, adGroupName: row.adGroupName ?? null })),
    ),
  );
  const copyByGroupId = new Map(groupCopyRows.map((row) => [String(row.adGroupId), row]));

  const groupRows = adGroupRows.map((group) => {
    const own = copyByGroupId.get(String(group._id));
    const headlines = own?.headlines ?? [];
    const descriptions = own?.descriptions ?? [];
    return {
      adGroupId: String(group._id),
      name: group.name,
      keywords: (bucketed.get(group.name) ?? []).map((keyword) => keyword.text),
      finalUrl: group.finalUrl ?? null,
      initialHeadlines: [...headlines],
      initialDescriptions: [...descriptions],
      serverProblems: own ? validateRsaAssets(own).map(describeProblem) : [],
      policyStatus: own?.policyStatus ?? "unknown",
      // Computed from the stored fingerprint against the stored text — the same
      // function the readiness screen and the launch gate read.
      reviewFreshness: own ? reviewFreshness(own) : ("unreviewed" as const),
    };
  });

  const approvedAssets = assetRows.filter((asset) => asset.approved);
  const notice = approvalNotice(assetRows);

  // THE STEP BEFORE THIS ONE. The keywords step links forward here with
  // "Continue to ad copy"; this is the way back.
  const backLink =
    isApp || isLocal || isYoutube
      ? { label: "Back to campaign", href: `/app/pipelines/${pipelineId}` }
      : {
          label: "Back to keywords",
          href: `/app/pipelines/${pipelineId}/keywords`,
        };

  return (
    <s-page heading="Ad copy">
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href={`/app/pipelines/${pipelineId}`}>
        {pipeline.name}
      </s-link>
      <s-button slot="secondary-actions" icon="arrow-left" href={backLink.href}>
        {backLink.label}
      </s-button>

      <s-stack gap="large">
        <s-grid gridTemplateColumns="1fr auto" gap="base" alignItems="center">
          <s-paragraph color="subdued">
            {isYoutube
              ? "The text shown with your video on YouTube. Your logo is added on the Images step."
              : isLocal
              ? "The text Google builds this Local store visits campaign's ads from. Images and your logo are added on the Images step."
              : isApp
              ? "The headlines and descriptions of this campaign's app ad. Google adds your app's name, icon and store listing."
              : "The headlines, descriptions and extensions this campaign's responsive search ad is built from."}
          </s-paragraph>
          {/* LAUNCH FROM HERE TOO — the SAME control either way, one for a build
              that has never launched, one for a build whose campaign was deleted.
              Neither is a second launch path. */}
          {deleted ? (
            <RelaunchControl pipelineId={pipelineId} label="Review & relaunch" />
          ) : (
            <LaunchControl
              pipelineId={pipelineId}
              stage={pipeline.stage}
              launched={launched}
              label="Check & launch"
            />
          )}
        </s-grid>

        {notice && !locked ? (
          <s-banner tone="info" heading={notice.title}>
            <s-paragraph>
              {notice.message}{" "}
              <s-link href="#ad-extensions">Go to the extensions</s-link>
            </s-paragraph>
          </s-banner>
        ) : null}

        {/* ── THE AD, OR THE ADS ─────────────────────────────────────────────
            One of the two, never both and never one falling back to the other.
            `resolveCopySurface` is the one rule that decides. */}
        {surface === "group" ? (
          <AdGroupCopyWorkspace
            pipelineId={pipelineId}
            groups={groupRows}
            websiteUrl={websiteUrl}
            campaignLandingPage={pipeline.landingPageUrl ?? null}
            locked={locked}
          />
        ) : (
          <CopyPanel
            pipelineId={pipelineId}
            initialHeadlines={adCopy?.headlines ?? []}
            initialDescriptions={adCopy?.descriptions ?? []}
            serverProblems={
              !adCopy
                ? []
                : isLocal || isYoutube
                  ? localProblems
                  : isApp
                  ? validateAppAd(adCopy.headlines, adCopy.descriptions).map((problem) => problem.message)
                  : validateRsaAssets(adCopy).map(describeProblem)
            }
            sendable={
              !adCopy
                ? false
                : isLocal || isYoutube
                  ? localProblems.length === 0
                  : isApp
                  ? validateAppAd(adCopy.headlines, adCopy.descriptions).length === 0
                  : isSendable(adCopy)
            }
            format={isYoutube ? "youtube" : isLocal ? "local" : isApp ? "app" : "rsa"}
            initialLongHeadlines={adCopy?.longHeadlines ?? []}
            locked={locked}
            websiteUrl={websiteUrl}
            landingPageUrl={pipeline.landingPageUrl ?? null}
          />
        )}

        {/* Local store visits: the images are the next step, and Google needs them. */}
        {isLocal || isYoutube ? (
          <s-banner tone="info">
            <s-paragraph>
              {isYoutube
                ? "Next, add your logo — Google shows it beside your video."
                : "Next, add the images Google needs: a landscape image, a square image and your logo."}
            </s-paragraph>
            <s-button slot="secondary-actions" href={`/app/pipelines/${pipelineId}/images`}>
              Next: Images
            </s-button>
          </s-banner>
        ) : null}

        {/* An App campaign takes no Search extensions and no negative keywords;
            the launch refuses either, so neither editor is offered. */}
        {isApp || isYoutube ? null : (
        <>
        <AdAssetsPanel
          pipelineId={pipelineId}
          assets={assetRows.map((row) => ({
            _id: String(row._id),
            kind: row.kind,
            approved: row.approved,
            edited: row.edited,
            linkText: row.linkText ?? null,
            description1: row.description1 ?? null,
            description2: row.description2 ?? null,
            finalUrl: row.finalUrl ?? null,
            calloutText: row.calloutText ?? null,
            snippetHeader: row.snippetHeader ?? null,
            snippetValues: row.snippetValues ?? null,
          }))}
          advice={assetServingAdvice(
            assetRows.map(toAssetUnion).filter((asset) => asset !== null),
          )}
          locked={locked}
        />

        {/* BELOW THE EXTENSIONS AND ABOVE THE POLICY REVIEW. Negatives are part
            of preparing the campaign, not part of judging the copy. */}
        {isLocal ? null : (
        <NegativeKeywordsPanel
          pipelineId={pipelineId}
          locked={locked}
          negatives={negativeRows.map((row) => ({
            id: String(row._id),
            text: row.text,
            matchType: row.matchType,
            level: row.level,
            adGroupId: row.adGroupId ?? null,
            source: row.source,
            reason: row.reason ?? null,
          }))}
          adGroups={adGroupRows.map((group) => ({ id: group._id, name: group.name }))}
          // Computed on the SERVER from the same function the negatives route
          // returns it from, so the two cannot drift.
          matchTypeHelp={Object.fromEntries(
            KEYWORD_MATCH_TYPE_VALUES.map((type) => [type, describeNegativeMatchType(type)]),
          )}
        />
        )}
        </>
        )}

        {/* ── THE REVIEW, AFTER THE COPY AND THE EXTENSIONS ──────────────────
            Last because it judges everything above it. */}
        {surface === "group" ? (
          <GroupPolicyReviewPanel
            pipelineId={pipelineId}
            groups={groupRows.map((group) => {
              const own = copyByGroupId.get(group.adGroupId);
              return {
                adGroupId: group.adGroupId,
                name: group.name,
                hasCopy: group.initialHeadlines.length > 0 && group.initialDescriptions.length > 0,
                // The saved lines, so a flagged one can be fixed in the review
                // itself. Already loaded above for the editor — not a new read.
                headlines: group.initialHeadlines,
                descriptions: group.initialDescriptions,
                status: group.policyStatus,
                freshness: group.reviewFreshness,
                summary: own?.policySummary ?? null,
                issues: (own?.policyIssues ?? []).map((issue) => ({
                  field: issue.field,
                  index: issue.index,
                  text: issue.text,
                  reason: issue.reason,
                  severity: issue.severity,
                })),
                checks: (own?.policyPerformanceChecks ?? []).map((check) => ({
                  check: check.check,
                  passed: check.passed,
                  note: check.note,
                })),
                qualityRating: own?.policyQualityRating ?? null,
                qualityReasoning: own?.policyQualityReasoning ?? null,
                attempts: own?.policyAttempts ?? 0,
                checkedAt: own?.policyCheckedAt ? own.policyCheckedAt.toISOString() : null,
              };
            })}
            assets={{
              status: adCopy?.assetPolicyStatus ?? "unknown",
              freshness: assetReviewFreshness(approvedAssets, adCopy?.assetReviewFingerprint ?? null),
              // WHICH EXTENSION EACH FLAGGED SLOT IS — but ONLY while the stored
              // verdict still describes these exact assets. Withheld rather than
              // guessed otherwise.
              slots:
                assetReviewFreshness(approvedAssets, adCopy?.assetReviewFingerprint ?? null) ===
                "current"
                  ? campaignAssetSlots(approvedAssets)
                  : null,
              summary: adCopy?.assetPolicySummary ?? null,
              issues: (adCopy?.assetPolicyIssues ?? []).map((issue) => ({
                field: issue.field,
                index: issue.index,
                text: issue.text,
                reason: issue.reason,
                severity: issue.severity,
              })),
              checkedAt: adCopy?.assetPolicyCheckedAt
                ? adCopy.assetPolicyCheckedAt.toISOString()
                : null,
              approvedCount: approvedAssets.length,
            }}
          />
        ) : (
          <PolicyReviewPanel
            pipelineId={pipelineId}
            status={adCopy?.policyStatus ?? "unknown"}
            summary={adCopy?.policySummary ?? null}
            issues={(adCopy?.policyIssues ?? []).map((issue) => ({
              field: issue.field,
              index: issue.index,
              text: issue.text,
              reason: issue.reason,
              severity: issue.severity,
            }))}
            checks={(adCopy?.policyPerformanceChecks ?? []).map((check) => ({
              check: check.check,
              passed: check.passed,
              note: check.note,
            }))}
            qualityRating={adCopy?.policyQualityRating ?? null}
            qualityReasoning={adCopy?.policyQualityReasoning ?? null}
            attempts={adCopy?.policyAttempts ?? 0}
            checkedAt={adCopy?.policyCheckedAt ? adCopy.policyCheckedAt.toISOString() : null}
            hasCopy={(adCopy?.headlines ?? []).length > 0}
            headlines={adCopy?.headlines ? [...adCopy.headlines] : undefined}
            descriptions={adCopy?.descriptions ? [...adCopy.descriptions] : undefined}
          />
        )}
      </s-stack>
    </s-page>
  );
}
