import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { loadWorkspaceSetup } from "@/lib/ui/workspace-setup";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { loadMetaLaunchState } from "@/lib/meta-ads/launch-status";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { findMetaCampaignForPipeline } from "@/lib/db/repo/meta-campaigns";
import { findMetaAdSetPlan } from "@/lib/db/repo/meta-ad-set-plans";
import { findMetaAdPlan } from "@/lib/db/repo/meta-ad-plans";
import { adPlanFromRow, isAdWritten } from "@/lib/meta-ads/ad-plan";
import {
  adSetPlanFromRow,
  describeAdSet,
  validateAdSetPlan,
} from "@/lib/meta-ads/ad-set-plan";
import { metaObjectiveOptions } from "@/lib/meta-ads/objectives";
import { CTA_OPTIONS } from "@/lib/creative/concepts";
import { loadAdImageReadiness } from "@/lib/meta-ads/ad-image-view";
import { MetaBuildWorkspace } from "@/components/campaigns/MetaBuildWorkspace";
import { MetaRelaunchControl } from "@/components/campaigns/meta-stats/MetaRelaunchControl";
import { MetaFlowSteps } from "@/components/campaigns/meta/MetaFlowSteps";
import { metaFlowSteps, nextMetaStep } from "@/components/campaigns/meta/meta-flow";
import { BuildRowActions } from "@/components/campaigns/BuildRowActions";
import { OBJECTIVE_LABELS, formatMicros, formatDateTime } from "@/components/ui/format";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

// ─────────────────────────────────────────────────────────────────────────────
// Ported from the SaaS `app/(dashboard)/workspaces/[id]/meta-pipelines/[metaPipelineId]/page.tsx`
// (Phase 8). Every read, the ad set verdict, the flow, the launch-state rule and every
// sentence are unchanged.
//
// CHANGED (conversion-forced):
//   · The workspace comes from the verified session (S3): `requirePageSession` +
//     `ensureInstalled`; the connection view from `loadWorkspaceSetup`; the website is the
//     shop's (S8). No `workspaceId` prop reaches a component; every link is `/app/...`.
//   · `PageHeader` → `s-page` (breadcrumb to Campaigns; "Campaign stats" as the primary
//     action once fully launched; "Ad set", "Ad" and "All campaigns" as secondary actions;
//     the Meta / objective / budget / market badges under the description). `EmptyState`
//     → an `s-banner` with a link back. `NotFoundWorkspace` is gone: the session's store
//     is the workspace. Alerts → `s-banner` (brand → info); the "Campaign setup" card →
//     an `s-section` with the Edit control beside its description; the `<dl>` → an
//     `s-grid` of label/value pairs.
//   · `metadata` is not exported: the embedded admin titles the page from `s-page`.
// ─────────────────────────────────────────────────────────────────────────────

// STEP 6e ADDS "Ad set" TO THE RAIL. The step existed in the payload all along
// — `campaign-plan.ts` has always built one — and had no screen, so the rail
// showed a five-step flow whose second-largest object a merchant could not see.
/**
 * ONE META AD BUILD: creative, the Studio, review and launch.
 *
 * `params` is a Promise in Next.js 16 — see AGENTS.md.
 *
 * The creative validation runs HERE, on the server, with the same pure function
 * the PUT route uses — so the problems and warnings the page shows on load are
 * the ones the save would report. It performs no Graph call: the launch
 * validation is an explicit click.
 */
export default async function MetaPipelinePage({
  params,
  searchParams,
}: {
  params: Promise<{ metaPipelineId: string }>;
  searchParams: Promise<PageSearchParams>;
}) {
  const [{ metaPipelineId }, sp] = await Promise.all([params, searchParams]);
  const path = `/app/meta-pipelines/${metaPipelineId}`;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Meta campaign">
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
  const view = await loadWorkspaceSetup(workspace);
  const { metaView } = view;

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

  const launchedCampaign = await findMetaCampaignForPipeline(workspaceId, metaPipelineId);

  // THE AD SET (Step 6e). Read here so the campaign page reports the delivery
  // settings a launch would actually send, not the fixed shape Step 6c had.
  // Both calls are stored reads and pure functions — no Graph call on a load.
  const adSetRow = await findMetaAdSetPlan(workspaceId, metaPipelineId);
  const adSetPlan = adSetPlanFromRow(adSetRow, pipeline.locationCode);
  const adSetVerdict = validateAdSetPlan(adSetPlan);
  const adSetSummary = describeAdSet(adSetPlan, adSetVerdict.countryCodes);
  // ── LAUNCHED MEANS CAMPAIGN + AD SET + AD, all recorded ────────────────
  //
  // Not "a campaign row exists": that is the launch's FIRST checkpoint, so a
  // launch that failed at the ad set read as launched on every screen. The
  // shared loader decides; `launched` here LOCKS the editors (complete, or a
  // launch in flight), and the rail's tick uses the complete state only.
  const launchState = await loadMetaLaunchState(workspaceId, metaPipelineId);
  const fullyLaunched = launchState?.state === "launched";
  const launched = fullyLaunched || launchState?.state === "launching";

  // THE AD (Step 6g). Its own row when there is one; the campaign's frozen
  // creative fields when there is not, so a build written before the Ad had an
  // identity still renders its copy.
  const adRow = await findMetaAdPlan(workspaceId, metaPipelineId);
  const ad = adPlanFromRow(adRow, pipeline);
  const hasCreative = isAdWritten(ad);

  // THE FLOW, FROM STORED STATE. A tick means the step was completed, never
  // that the screen was opened — see `MetaFlowSteps`.
  // The rail's own tick for the pictures, from stored state like every other.
  const adImages = await loadAdImageReadiness(workspaceId, metaPipelineId);
  const steps = metaFlowSteps({
    metaPipelineId,
    adSetSaved: adSetRow !== null,
    adSetReady: adSetVerdict.problems.length === 0,
    adImagesReady: adImages.complete,
    adImagesCount: { ready: adImages.ready, total: adImages.total },
    adWritten: hasCreative,
    // THE CAMPAIGN SCREEN DOES NOT TICK THE REVIEW. Knowing whether a verdict
    // is still current means re-fingerprinting the ad's text, and a tick this
    // screen has not earned is worse than none — the Ad screen owns that badge.
    reviewCurrent: false,
    reviewClean: false,
    launched: fullyLaunched,
  });
  const next = nextMetaStep(steps);

  const currency = view.meta?.currencyCode ?? null;

  return (
    <s-page heading={pipeline.name}>
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href="/app/campaigns">
        Campaigns
      </s-link>
      {/* META'S OWN STATS PAGE, for a campaign that fully launched — its
          live status, pause/resume and insights live there. Never the
          Google stats route: the two platforms share no campaign id. */}
      {launchedCampaign && fullyLaunched ? (
        <s-button slot="primary-action" variant="primary" icon="chart-vertical" href={`/app/meta-campaigns/${launchedCampaign._id}/stats`}>
          Campaign stats
        </s-button>
      ) : null}
      <s-button slot="secondary-actions" href={`/app/meta-pipelines/${metaPipelineId}/ad-set`}>
        Ad set
      </s-button>
      <s-button slot="secondary-actions" href={`/app/meta-pipelines/${metaPipelineId}/ad`}>
        Ad
      </s-button>
      <s-button slot="secondary-actions" href="/app/campaigns">
        All campaigns
      </s-button>

      <s-stack gap="base">
        <s-stack gap="small-200">
          <s-paragraph color="subdued">
            Step 1 of the Meta flow. The objective, budget and landing page live here; who sees the ad is the ad set, and the words and image are the ad.
          </s-paragraph>
          <s-stack direction="inline" gap="small-200">
            <s-badge tone="neutral" icon="social-ad">
              Meta ad
            </s-badge>
            <s-badge tone="neutral">{OBJECTIVE_LABELS[pipeline.objective] ?? pipeline.objective}</s-badge>
            <s-badge tone="neutral">{`${formatMicros(pipeline.budgetDailyMicros, currency)}/day`}</s-badge>
            <s-badge tone={adSetVerdict.countryCodes.length > 0 ? "neutral" : "warning"}>
              {adSetVerdict.countryCodes.length > 0
                ? adSetVerdict.countryCodes.join(", ")
                : "No target market yet"}
            </s-badge>
          </s-stack>
        </s-stack>

        <MetaFlowSteps steps={steps} current="campaign" />

        {/* THE NEXT THING TO DO, NAMED AND LINKED. The campaign screen used to
            end in a creative editor, so there was nothing telling a merchant the
            flow continued anywhere else. */}
        {next && !launched ? (
          <s-banner tone="info" heading={`Next: ${next.label}`}>
            <s-paragraph>{next.hint}</s-paragraph>
            <s-button slot="secondary-actions" href={next.href!}>
              Open {next.label.toLowerCase()}
            </s-button>
          </s-banner>
        ) : null}

        {!metaView.campaigns.available && !launched ? (
          <s-banner tone="warning" heading="This campaign cannot launch on Meta yet">
            <s-paragraph>{metaView.campaigns.reason}</s-paragraph>
            <s-button slot="secondary-actions" href="/app/settings">
              Open settings
            </s-button>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {/* THE AD SET OWNS THE MARKETS NOW, so this reports the AD SET's verdict
            rather than the campaign's single `locationCode` — a campaign whose ad
            set targets three countries is not market-less, whatever the campaign
            row says. `adSetVerdict` is the same function the launch refuses on. */}
        {adSetVerdict.problems.length > 0 && !launched ? (
          <s-banner
            tone="warning"
            heading={
              adSetVerdict.problems.length === 1
                ? "This campaign's ad set needs one more thing"
                : `This campaign's ad set needs ${adSetVerdict.problems.length} things`
            }
          >
            <s-unordered-list>
              {adSetVerdict.problems.map((problem) => (
                <s-list-item key={`${problem.kind}-${problem.message}`}>{problem.message}</s-list-item>
              ))}
            </s-unordered-list>
            <s-button slot="secondary-actions" href={`/app/meta-pipelines/${metaPipelineId}/ad-set`}>
              Open the ad set
            </s-button>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        <s-section heading="Campaign setup">
          <s-stack gap="base">
            <s-stack direction="inline" gap="small-200" alignItems="start" justifyContent="space-between">
              <s-text color="subdued">The settings AutoAds AI will send. Nothing here was read back from Meta.</s-text>
              {
                // EDIT ONLY, AND ONLY BEFORE IT LAUNCHES. Once the campaign exists
                // on the merchant's Meta account the route refuses the edit — these
                // settings were SENT, and changing them here would only make this
                // app's record disagree with the account. Delete lives on the
                // campaigns list, where the row disappearing is the feedback.
                //
                // This control is what makes the "no target market" warning above
                // actionable: the create wizard lets a market be chosen later, and
                // until now nothing anywhere could set one.
                launched ? undefined : (
                  <BuildRowActions
                    platform="meta"
                    allowDelete={false}
                    objectives={metaObjectiveOptions()}
                    currency={currency}
                    build={{
                      id: metaPipelineId,
                      name: pipeline.name,
                      objective: pipeline.objective,
                      budgetDailyMicros: pipeline.budgetDailyMicros,
                      landingPageUrl: pipeline.landingPageUrl ?? null,
                      locationCode: pipeline.locationCode ?? null,
                    }}
                  />
                )
              }
            </s-stack>
            <s-grid gridTemplateColumns="@container (inline-size > 640px) 1fr 1fr 1fr 1fr, 1fr 1fr" gap="base">
              <Detail label="Objective" value={OBJECTIVE_LABELS[pipeline.objective] ?? pipeline.objective} />
              <Detail
                label="Daily budget"
                value={`${formatMicros(pipeline.budgetDailyMicros, currency)}${currency ? "" : " (account currency)"}`}
              />
              <Detail label="Audience" value={adSetSummary.audience} wide />
              <Detail label="Placements" value={adSetSummary.placements} wide />
              <Detail label="Schedule" value={adSetSummary.schedule} />
              <Detail
                label="Call to action"
                value={
                  CTA_OPTIONS.find((option) => option.value === ad.callToAction)
                    ?.label ?? "Learn More"
                }
              />
              <Detail
                label="Landing page"
                value={pipeline.landingPageUrl ?? `${storeWebsiteUrl(workspace)} (this business's site)`}
                wide
              />
              <Detail label="Created" value={formatDateTime(pipeline.createdAt)} />
              {/* ONLY A COMPLETE LAUNCH gets a launched date — the campaign row alone
                  is the first of three checkpoints. */}
              {launchedCampaign && fullyLaunched ? (
                <Detail label="Launched" value={formatDateTime(launchedCampaign.launchedAt)} />
              ) : null}
            </s-grid>
          </s-stack>
        </s-section>

        {launchedCampaign?.localStatus === "removed" ? (
          <MetaRelaunchControl campaignId={launchedCampaign._id} />
        ) : null}

        <MetaBuildWorkspace
          metaPipelineId={metaPipelineId}
          stage={pipeline.stage}
          launch={
            launchState ?? { state: "not_launched", failureCode: null, failureMessage: null, created: [] }
          }
        />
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
