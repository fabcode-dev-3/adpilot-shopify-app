import type { ReactNode } from "react";
import { CampaignStatusBar } from "./CampaignStatusBar";
import { RelaunchControl } from "./RelaunchControl";
import { GooglePolicySummary, type PolicyReviewEntry } from "./GooglePolicySummary";
import type { CampaignLocalStatus } from "@/lib/domain/vocabulary";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Ported from the SaaS `components/campaigns/CampaignOverview.tsx` (Phase 7). Same exports and
// props, minus `workspaceId` (S3): every link is `/app/...`. The markup is Polaris: cards are
// `s-section`s, the lifecycle rail is an `s-ordered-list` with a check icon on finished steps,
// asset rows are `s-box`es, callouts are badges. Every sentence and every rule is unchanged.
//
// A LAUNCHED CAMPAIGN, AS SOMETHING TO MANAGE RATHER THAN A LAUNCH RECEIPT.
//
// ── EVERY FIGURE HERE IS STORED STATE, AND ITS PROVENANCE IS LABELLED ──
//
// The lifecycle rail, the ad groups and the assets all come from rows this
// workspace already holds. Nothing on this page is a live read of Google, and
// two places say so outright: the status bar (which offers a real refresh) and
// the assets section (which says what AutoAds AI SENT, not what the account
// currently carries).
//
// ── HOW MANY ASSETS WERE SENT IS THE LAUNCH'S OWN RECORD ──
//
// `assetsSentAtLaunch` is the `assetCount` the launch wrote to its
// `campaign_created` change-log entry — the one number that describes what
// actually went to Google. The rows listed under it are this build's CURRENT
// assets with their approval state: approval can change after launch, so
// listing today's approved rows as "sent" would claim a sitelink approved
// yesterday is on a campaign that has never carried it.
//
// That distinction is the reason the reference screenshot's wording — "Read
// straight from Google Ads" — is NOT copied. This app has no asset read-back,
// so claiming one would be inventing provenance for data that came from our own
// database.
//
// ── A DELETED CAMPAIGN IS STILL THIS PAGE, NOT A DEAD END ──
//
// When the last confirmed read says the campaign was removed at Google, the
// overview keeps rendering everything below — the keywords, the copy, the
// assets this build holds are all still real and still editable — and adds the
// one thing that is now true: the campaign is gone, it cannot be restored, and
// a relaunch would create a NEW one. Hiding the build behind an error would
// take away the very screens a merchant needs to fix before relaunching.
//
// ── WHAT IS DELIBERATELY ABSENT ──
//
// Per-ad-group enabled/paused state, and a primary-group marker. Neither is
// stored by `CampaignAdGroup`, so both would have to be invented to render, and
// a fabricated "Enabled" badge on a group that is actually paused is worse than
// an honest gap.
// ─────────────────────────────────────────────────────────────────────────────

export interface OverviewAdGroup {
  id: string;
  name: string;
  keywordCount: number;
  finalUrl: string | null;
}

export interface OverviewAsset {
  kind: "sitelink" | "callout" | "structured_snippet";
  linkText?: string | null;
  description1?: string | null;
  description2?: string | null;
  finalUrl?: string | null;
  calloutText?: string | null;
  snippetHeader?: string | null;
  snippetValues?: string[] | null;
  /** Whether a human approved it. Only approved assets are sent by a launch. */
  approved: boolean;
}

export interface LifecycleStep {
  label: string;
  detail: string;
  /** `done` only where real stored state says so. Never assumed. */
  state: "done" | "current" | "todo";
}

export function CampaignOverview({
  pipelineId,
  campaignId,
  campaignName,
  landingPageUrl,
  campaignTypeLabel,
  status,
  statusConfirmedAt,
  dailyBudgetMicros,
  lifecycle,
  keywordsAdded,
  keywordsEnabled,
  copySendable,
  adCopyBadge,
  adCopyDescription,
  adGroups,
  assets,
  assetsSentAtLaunch,
  policyReview,
}: {
  pipelineId: string;
  campaignId: string;
  campaignName: string;
  landingPageUrl: string | null;
  campaignTypeLabel: string;
  status: CampaignLocalStatus;
  statusConfirmedAt: string | null;
  /** The stored daily budget (micros), for the budget control. */
  dailyBudgetMicros?: number;
  lifecycle: LifecycleStep[];
  keywordsAdded: number;
  keywordsEnabled: number;
  copySendable: boolean;
  /** The ad copy card's count, already group-aware — the build page's own. */
  adCopyBadge: string;
  adCopyDescription: string;
  adGroups: OverviewAdGroup[];
  /** Every asset this build holds, approved or not. */
  assets: OverviewAsset[];
  /** From the launch's change-log entry. Null when no entry was recorded. */
  assetsSentAtLaunch: number | null;
  policyReview: PolicyReviewEntry[];
}) {
  const base = `/app/pipelines/${pipelineId}`;
  // The stored answer from the last COMPLETED read (`reconcile`), never a
  // guess: `removed` is written only when Google itself said so.
  const deleted = status === "removed";
  const sitelinks = assets.filter((a) => a.kind === "sitelink");
  const callouts = assets.filter((a) => a.kind === "callout");
  const snippets = assets.filter((a) => a.kind === "structured_snippet");
  const unapprovedCount = assets.filter((a) => !a.approved).length;

  return (
    <s-stack gap="base">
      <CampaignStatusBar
        campaignId={campaignId}
        status={status}
        confirmedAt={statusConfirmedAt}
        dailyBudgetMicros={dailyBudgetMicros}
      />

      {/* CAMPAIGN STATS — PRIMARY, and the reference's own reasoning for that:
          the page a merchant comes to a live campaign FOR should not be the
          hardest link on the screen to find. It is offered for a removed
          campaign too, because its history is exactly what a relaunch decision
          is made from. */}
      <s-stack direction="inline" gap="small-200">
        <s-button
          variant="primary"
          icon="chart-vertical"
          href={`/app/campaigns/${campaignId}/stats`}
          accessibilityLabel="Campaign stats: spend, clicks, conversions, the analysis and the optimizer log for this campaign"
        >
          Campaign stats
        </s-button>
      </s-stack>

      {deleted ? (
        <s-banner tone="warning" heading="This campaign was deleted in Google Ads">
          <s-stack gap="small-200">
            <s-paragraph>
              <s-text type="strong">{campaignName}</s-text> is no longer on the account, so nothing is spending.
              Removal is permanent in Google Ads — neither this app nor the Google Ads interface can restore it.
            </s-paragraph>
            <s-paragraph>
              Relaunching creates a NEW campaign from the keywords and ad copy approved right now, with a new id and
              no performance history. Everything below is still editable first — review the ad copy and approve any
              extensions you want on the new campaign.
            </s-paragraph>
            <s-stack direction="inline" gap="small-200">
              <RelaunchControl pipelineId={pipelineId} />
              <s-button href={`${base}/ad-copy`}>Review ad copy</s-button>
            </s-stack>
          </s-stack>
          <AskAssistantButton />
        </s-banner>
      ) : null}

      {/* RAIL LEFT, WORK RIGHT — the reference's shape, in Polaris sections. */}
      <s-grid gridTemplateColumns="@container (inline-size > 760px) 260px minmax(0, 1fr), minmax(0, 1fr)" gap="base">
        <s-section heading="Progress">
          <s-ordered-list>
            {lifecycle.map((step) => (
              <s-list-item key={step.label}>
                <s-stack gap="small-100">
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    {step.state === "done" ? <s-icon type="check-circle" tone="success" size="small" /> : null}
                    <s-text type="strong" color={step.state === "todo" ? "subdued" : "base"}>
                      {step.label}
                    </s-text>
                    {step.state === "current" ? <s-badge tone="info">Current</s-badge> : null}
                  </s-stack>
                  <s-text color="subdued">{step.detail}</s-text>
                </s-stack>
              </s-list-item>
            ))}
          </s-ordered-list>
        </s-section>

        <s-stack gap="base">
          <s-grid gridTemplateColumns="@container (inline-size > 560px) 1fr 1fr, 1fr" gap="base">
            <s-section heading="Keywords">
              <s-stack gap="small-300">
                <s-box>
                  <s-badge tone={keywordsEnabled > 0 ? "success" : "neutral"}>{keywordsEnabled} launched</s-badge>
                </s-box>
                <s-paragraph color="subdued">
                  {keywordsAdded} added to this build, {keywordsEnabled} of them enabled and sent.
                </s-paragraph>
                <s-box>
                  <s-button href={`${base}/keywords`}>Open keywords step</s-button>
                </s-box>
              </s-stack>
            </s-section>

            <s-section heading="Ad copy">
              <s-stack gap="small-300">
                <s-box>
                  <s-badge tone={copySendable ? "success" : "neutral"}>{adCopyBadge}</s-badge>
                </s-box>
                <s-paragraph color="subdued">{adCopyDescription}</s-paragraph>
                <s-box>
                  <s-button href={`${base}/ad-copy`}>Open ad copy step</s-button>
                </s-box>
              </s-stack>
            </s-section>
          </s-grid>

          <s-section heading="Ad groups">
            <s-stack gap="small-300">
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-text color="subdued">The ad groups AutoAds AI created on the account at launch.</s-text>
                <s-badge tone="neutral">{adGroups.length}</s-badge>
              </s-stack>
              {adGroups.length === 0 ? (
                <s-text color="subdued">No ad groups were recorded for this campaign.</s-text>
              ) : (
                adGroups.map((group) => (
                  <s-box key={group.id} padding="small-300" border="base" borderRadius="base">
                    <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="small-300" alignItems="center">
                      <s-stack gap="small-100">
                        <s-text type="strong">{group.name}</s-text>
                        <s-text color="subdued">
                          {group.keywordCount} keyword{group.keywordCount === 1 ? "" : "s"}
                          {group.finalUrl ? ` · ${group.finalUrl}` : ""}
                        </s-text>
                      </s-stack>
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        <s-button variant="tertiary" href={`${base}/keywords`}>
                          Edit
                        </s-button>
                        {/* Per-group pausing needs a route and a stored per-group
                            status; neither exists, so this states that rather
                            than rendering a control that does nothing. */}
                        <s-text color="subdued">Pause in Google Ads</s-text>
                      </s-stack>
                    </s-grid>
                  </s-box>
                ))
              )}
              <s-text color="subdued">
                Per-ad-group enabled/paused state is not tracked by AutoAds AI yet, so none is shown here rather than a
                badge that could be wrong. The campaign-level status is above.
              </s-text>
            </s-stack>
          </s-section>

          <GooglePolicySummary adCopyHref={`${base}/ad-copy`} entries={policyReview} />

          <s-section heading="Attached assets">
            <s-stack gap="base">
              <s-stack gap="small-200">
                <s-paragraph color="subdued">
                  Sitelinks, callouts and structured snippets. Only approved assets are sent, and only at launch or
                  relaunch — AutoAds AI does not read assets back from Google Ads, so anything changed in Google since
                  launch is not reflected here.
                </s-paragraph>
                <s-box>
                  <s-badge tone={assetsSentAtLaunch ? "success" : "neutral"}>
                    {assetsSentAtLaunch === null
                      ? "Sent count not recorded"
                      : `${assetsSentAtLaunch} sent at launch`}
                  </s-badge>
                </s-box>
              </s-stack>
              {assetsSentAtLaunch === 0 && unapprovedCount > 0 ? (
                <s-banner tone="info" heading="No assets were attached to this campaign">
                  <s-paragraph>
                    This build holds {unapprovedCount} asset{unapprovedCount === 1 ? "" : "s"} that{" "}
                    {unapprovedCount === 1 ? "was" : "were"} never approved, so the launch sent none. Approving{" "}
                    {unapprovedCount === 1 ? "it" : "them"} now does not add {unapprovedCount === 1 ? "it" : "them"}{" "}
                    to this live campaign — AutoAds AI attaches assets only when a campaign is launched or relaunched.
                  </s-paragraph>
                </s-banner>
              ) : null}
              <AssetSection title="Sitelinks" count={sitelinks.length}>
                {sitelinks.map((asset, i) => (
                  <s-box key={i} padding="small-300" border="base" borderRadius="base">
                    <s-stack gap="small-100">
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        <s-text type="strong">{asset.linkText}</s-text>
                        <ApprovalBadge approved={asset.approved} />
                      </s-stack>
                      {asset.description1 || asset.description2 ? (
                        <s-text color="subdued">
                          {[asset.description1, asset.description2].filter(Boolean).join(" · ")}
                        </s-text>
                      ) : null}
                      {asset.finalUrl ? <s-text tone="info">{asset.finalUrl}</s-text> : null}
                    </s-stack>
                  </s-box>
                ))}
              </AssetSection>

              <AssetSection title="Callouts" count={callouts.length}>
                <s-stack direction="inline" gap="small-200">
                  {callouts.map((asset, i) => (
                    <s-badge
                      key={i}
                      tone={asset.approved ? "success" : "neutral"}
                      icon={asset.approved ? "check" : undefined}
                    >
                      {asset.approved ? asset.calloutText : `${asset.calloutText ?? ""} (not approved — not sent)`}
                    </s-badge>
                  ))}
                </s-stack>
              </AssetSection>

              <AssetSection title="Structured snippets" count={snippets.length}>
                {snippets.map((asset, i) => (
                  <s-box key={i} padding="small-300" border="base" borderRadius="base">
                    <s-stack gap="small-100">
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        <s-text type="strong">{asset.snippetHeader}</s-text>
                        <ApprovalBadge approved={asset.approved} />
                      </s-stack>
                      <s-text color="subdued">{(asset.snippetValues ?? []).join(", ")}</s-text>
                    </s-stack>
                  </s-box>
                ))}
              </AssetSection>
            </s-stack>
          </s-section>
        </s-stack>
      </s-grid>

      <s-text color="subdued">
        {campaignName} · {campaignTypeLabel}
        {landingPageUrl ? ` · ${landingPageUrl}` : ""}
      </s-text>
    </s-stack>
  );
}

function AssetSection({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <s-stack gap="small-200">
      <s-stack direction="inline" gap="small-200" alignItems="center">
        <s-text type="strong">{title}</s-text>
        <s-badge tone="neutral">{count}</s-badge>
      </s-stack>
      {count === 0 ? <s-text color="subdued">None in this build.</s-text> : <s-stack gap="small-200">{children}</s-stack>}
    </s-stack>
  );
}

function ApprovalBadge({ approved }: { approved: boolean }) {
  return approved ? <s-badge tone="success">Approved</s-badge> : <s-badge tone="neutral">Not approved — not sent</s-badge>;
}
