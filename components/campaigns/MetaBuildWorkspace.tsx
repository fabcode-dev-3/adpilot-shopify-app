"use client";

import { LaunchProgress } from "@/components/campaigns/LaunchProgress";
import { metaLaunchProgress } from "@/lib/launch-progress";
import { NO_WORKER_MESSAGE, NO_WORKER_TITLE } from "@/lib/queue/worker-health";
import { StageBadge } from "./BuildList";
import type { MetaLaunchState } from "@/lib/meta-ads/launch-state";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 8) from ../adpilot-saas/components/campaigns/MetaBuildWorkspace.tsx.
// Same export, same props minus `workspaceId` (S3: it only built the preview URL, which is now
// `/app/meta-pipelines/{id}/preview`). Every state, branch and sentence is the SaaS's. Changed
// only in markup: Alert → `s-banner` (danger → critical, brand/neutral → info), the failure
// code `<code>` → an `s-badge`; Card/CardHeader/CardFooter → an `s-section` headed "Check and
// launch" with the stage badge beside its description, the inset note → an `s-box`, and the
// ButtonLink → an `s-button icon="rocket"`.
//
// THE CAMPAIGN SCREEN'S LAST PANEL: check what will be sent, and launch it.
//
// ── WHAT USED TO BE HERE, AND WHY IT IS NOT ──
//
// This file also carried a full ad-creative editor and a "Creative Studio"
// panel. That was right when the campaign was the only screen there was; it
// stopped being right the moment the Ad got its own (Step 6g), because the
// SAME four fields were then editable in two places with nothing on screen
// saying which one the launch would read. The image was on a third.
//
// Both moved to the ad, which is the level they belong to:
//
//   · the words and the button → `components/campaigns/ad/AdWorkspace.tsx`
//   · the image               → `components/campaigns/ad/AdMediaPanel.tsx`
//   · the AI copy assistant   → inside the ad editor, as an option
//
// NOTHING IN THE BACKEND CHANGED. The same routes, the same queued jobs, the
// same `setMetaCreative`, the same assets endpoint — this was two duplicated
// surfaces, not two implementations, and the duplicate is what went.
// ─────────────────────────────────────────────────────────────────────────────

export function MetaBuildWorkspace({
  metaPipelineId,
  stage,
  launch,
}: {
  metaPipelineId: string;
  stage: string;
  /** The shared launch state — `loadMetaLaunchState`. Never inferred here. */
  launch: Pick<MetaLaunchState, "state" | "failureCode" | "failureMessage" | "created"> &
    Partial<Pick<MetaLaunchState, "failedStep">> & { workerStalled?: boolean };
}) {
  const launched = launch.state === "launched";
  return (
    <s-stack gap="base">
      {/* THE REAL OUTCOME. This alert used to say "Nothing was created" after
          a launch that had created the campaign — the failure message now
          names the step it stopped at and exactly what exists on Meta. */}
      {launch.state === "failed" ? (
        <s-banner tone="critical" heading="The last launch attempt failed">
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-text>{launch.failureMessage}</s-text>
            {launch.failureCode ? <s-badge tone="neutral">{launch.failureCode}</s-badge> : null}
          </s-stack>
          <AskAssistantButton />
        </s-banner>
      ) : null}
      {launch.state === "launching" ? (
        <LaunchProgress
          steps={metaLaunchProgress({
            state: launch.state,
            created: launch.created,
            failedStep: launch.failedStep ?? null,
            workerStalled: launch.workerStalled,
          })}
        />
      ) : null}
      {launch.state === "launching" && launch.workerStalled ? (
        <s-banner tone="warning" heading={NO_WORKER_TITLE}>
          <s-paragraph>{NO_WORKER_MESSAGE}</s-paragraph>
          <AskAssistantButton />
        </s-banner>
      ) : launch.state === "launching" ? (
        <s-banner tone="info" heading="Launching">
          <s-paragraph>
            AutoAds AI is creating the campaign, ad set and ad on Meta, all paused. This page shows
            the result once every step has finished — or the step that failed.
          </s-paragraph>
        </s-banner>
      ) : null}

      <MetaLaunchPanel metaPipelineId={metaPipelineId} stage={stage} launched={launched} />
    </s-stack>
  );
}

/**
 * THE CAMPAIGN SCREEN'S LAST PANEL — a way INTO the launch, not a launch.
 *
 * This used to check and launch on its own: a second door with its own button
 * and its own confirm, which skipped the review a merchant reads on the Preview
 * step. There is ONE launch now — the review modal on Preview & launch, gated
 * by `checkMetaLaunchReadiness` — and this panel sends people there.
 */
function MetaLaunchPanel({
  metaPipelineId,
  stage,
  launched,
}: {
  metaPipelineId: string;
  stage: string;
  launched: boolean;
}) {
  const previewHref = `/app/meta-pipelines/${metaPipelineId}/preview`;
  return (
    <s-section heading="Check and launch">
      <s-stack gap="base">
        <s-stack direction="inline" gap="small-200" alignItems="start" justifyContent="space-between">
          <s-text color="subdued">
            Launching happens on Preview &amp; launch, after one review of everything that will be
            created. It is not an ad review — Meta reviews the ad itself after you submit it.
          </s-text>
          <StageBadge platform="meta" stage={stage} />
        </s-stack>
        {launched ? (
          <s-banner tone="success" heading="This ad has been launched">
            <s-paragraph>
              The campaign, ad set and ad exist on the Meta ad account and were created paused.
              Resume them in Meta Ads Manager when you are ready for them to spend.
            </s-paragraph>
          </s-banner>
        ) : (
          <s-box background="subdued" border="base" borderRadius="base" padding="base">
            <s-stack direction="inline" gap="small-200" alignItems="start">
              <s-icon type="check" tone="success" size="small" />
              <s-paragraph>
                <s-text type="strong">Launching creates your campaign on Meta, PAUSED.</s-text>{" "}
                The review lists every blocker with the step that fixes it, and Launch stays
                disabled until nothing blocks. Whether the AD is allowed is decided by
                Meta&apos;s own review, after you submit it.
              </s-paragraph>
            </s-stack>
          </s-box>
        )}
        <s-stack direction="inline">
          <s-button variant="primary" icon="rocket" href={previewHref}>
            {launched ? "View what was launched" : "Review and launch"}
          </s-button>
        </s-stack>
      </s-stack>
    </s-section>
  );
}
