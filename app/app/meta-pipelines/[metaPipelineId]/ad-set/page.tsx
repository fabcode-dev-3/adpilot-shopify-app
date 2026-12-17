import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { loadWorkspaceSetup } from "@/lib/ui/workspace-setup";
import { loadMetaLaunchState } from "@/lib/meta-ads/launch-status";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { findMetaAdSetPlan } from "@/lib/db/repo/meta-ad-set-plans";
import {
  adSetPlanFromRow,
  describeAdSet,
  describeDelivery,
  isSendableAdSetPlan,
  validateAdSetPlan,
} from "@/lib/meta-ads/ad-set-plan";
import { GEO_TARGET_OPTIONS, countryFlagEmoji } from "@/lib/google-ads/geo";
import { AdSetWorkspace } from "@/components/campaigns/adset/AdSetWorkspace";
import { MetaFlowSteps } from "@/components/campaigns/meta/MetaFlowSteps";
import { loadAdImageReadiness } from "@/lib/meta-ads/ad-image-view";
import { metaFlowSteps } from "@/components/campaigns/meta/meta-flow";
import { findMetaAdPlan } from "@/lib/db/repo/meta-ad-plans";
import { adPlanFromRow, isAdWritten } from "@/lib/meta-ads/ad-plan";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

// ─────────────────────────────────────────────────────────────────────────────
// Ported from the SaaS
// `app/(dashboard)/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-set/page.tsx` (Phase 8).
// Every read, the verdict, the flow, the launch-state rule and every sentence are unchanged.
//
// CHANGED (conversion-forced):
//   · The workspace comes from the verified session (S3): `requirePageSession` +
//     `ensureInstalled`; the connection view from `loadWorkspaceSetup`. No `workspaceId`
//     prop reaches a component; every link is `/app/...`.
//   · `PageHeader` → `s-page` headed "Step 2 — Who sees it, and where" (breadcrumb to the
//     campaign, "Back to campaign" secondary action; the campaign / step badges under the
//     description). `EmptyState` → an `s-banner` with a link back; `NotFoundWorkspace` is
//     gone (the session's store is the workspace). Alerts → `s-banner` (brand → info).
//   · `metadata` is not exported: the embedded admin titles the page from `s-page`.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * THE AD SET STEP — the second level of `Campaign → Ad Set → Ad`.
 *
 * `params` is a Promise in Next.js 16 — see AGENTS.md.
 *
 * GET NEVER SPENDS. Everything this page renders is either stored (the campaign,
 * the ad set row, the connection) or PURE (`validateAdSetPlan`,
 * `describeAdSet`, `describeDelivery`, `GEO_TARGET_OPTIONS`). No Graph call —
 * in particular no reach estimate, which the reference fetches on load and which
 * would be a metered read on every render (§3.6.5).
 *
 * The verdict is computed HERE with the same function the PUT route and the
 * launch call, so what a merchant reads on arrival is what a save would report
 * and what a launch would refuse on.
 */
export default async function AdSetPage({
  params,
  searchParams,
}: {
  params: Promise<{ metaPipelineId: string }>;
  searchParams: Promise<PageSearchParams>;
}) {
  const [{ metaPipelineId }, sp] = await Promise.all([params, searchParams]);
  const path = `/app/meta-pipelines/${metaPipelineId}/ad-set`;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Ad set">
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

  const [row] = await Promise.all([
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

  const plan = adSetPlanFromRow(row, pipeline.locationCode);
  const verdict = validateAdSetPlan(plan);

  // THE FLOW, FROM STORED STATE. The ad is read only to know whether its step
  // is done — this screen edits nothing on it.
  const adRow = await findMetaAdPlan(workspaceId, metaPipelineId);
  // The rail's own tick for the pictures, from stored state like every other.
  const adImages = await loadAdImageReadiness(workspaceId, metaPipelineId);
  const steps = metaFlowSteps({
    metaPipelineId,
    adSetSaved: row !== null,
    adSetReady: verdict.problems.length === 0,
    adImagesReady: adImages.complete,
    adImagesCount: { ready: adImages.ready, total: adImages.total },
    adWritten: isAdWritten(adPlanFromRow(adRow, pipeline)),
    // The Ad screen owns the review badge — see the campaign page's own note.
    reviewCurrent: false,
    reviewClean: false,
    launched: fullyLaunched,
  });

  return (
    <s-page heading="Step 2 — Who sees it, and where">
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href={`/app/meta-pipelines/${metaPipelineId}`}>
        {pipeline.name}
      </s-link>
      <s-button slot="secondary-actions" href={`/app/meta-pipelines/${metaPipelineId}`}>
        Back to campaign
      </s-button>

      <s-stack gap="base">
        <s-stack gap="small-200">
          <s-paragraph color="subdued">
            The ad set decides the audience, the placements and the schedule. The campaign owns the objective and the budget; the words and the image are the ad.
          </s-paragraph>
          <s-stack direction="inline" gap="small-200">
            <s-badge tone="neutral" icon="social-ad">
              {pipeline.name}
            </s-badge>
            {/* THE BADGE NAMES THE STEP, not the campaign. "Ready to launch"
                on an ad-set screen claims the whole campaign is ready when
                only this step is — and a merchant who reads it that way goes
                looking for a Launch button that is not there yet. */}
            <s-badge tone={verdict.problems.length === 0 ? "success" : "warning"}>
              {verdict.problems.length === 0
                ? "Ad set ready"
                : `${verdict.problems.length} to fix`}
            </s-badge>
            {row ? null : <s-badge tone="neutral">Not saved yet</s-badge>}
          </s-stack>
        </s-stack>

        <MetaFlowSteps steps={steps} current="ad_set" />

        {!metaView.campaigns.available && !launched ? (
          <s-banner tone="warning" heading="This campaign cannot launch on Meta yet">
            <s-paragraph>{metaView.campaigns.reason}</s-paragraph>
            <s-button slot="secondary-actions" href="/app/settings">
              Open settings
            </s-button>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {verdict.problems.length === 0 && !launched ? (
          <s-banner tone="info" heading="Next: write the ad">
            <s-paragraph>
              This ad set is ready. The words and the image a person actually sees are the next
              step — and the one after that is AutoAds AI&rsquo;s review of the wording.
            </s-paragraph>
            <s-button slot="secondary-actions" href={`/app/meta-pipelines/${metaPipelineId}/ad`}>
              Open the ad
            </s-button>
          </s-banner>
        ) : null}

        <AdSetWorkspace
          metaPipelineId={metaPipelineId}
          launched={launched}
          currency={view.meta?.currencyCode ?? null}
          markets={GEO_TARGET_OPTIONS.map((option) => ({
            code: option.code,
            name: option.name,
            countryCode: option.countryCode,
            flag: countryFlagEmoji(option.countryCode),
          }))}
          initial={{
            saved: row !== null,
            adSet: {
              locationCodes: plan.locationCodes,
              ageMin: plan.ageMin,
              ageMax: plan.ageMax,
              genders: plan.genders,
              advantageAudience: plan.advantageAudience,
              placements: plan.placements,
              startTime: plan.startTime ? plan.startTime.toISOString() : null,
              endTime: plan.endTime ? plan.endTime.toISOString() : null,
            },
            budgetDailyMicros: pipeline.budgetDailyMicros,
            delivery: describeDelivery(pipeline.objective),
            summary: describeAdSet(plan, verdict.countryCodes),
            problems: verdict.problems,
            warnings: verdict.warnings,
            countryCodes: verdict.countryCodes,
            sendable: isSendableAdSetPlan(verdict),
          }}
        />
      </s-stack>
    </s-page>
  );
}
