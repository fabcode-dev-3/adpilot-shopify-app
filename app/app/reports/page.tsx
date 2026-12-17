import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { loadWorkspaceSetup } from "@/lib/ui/workspace-setup";
import { listCampaigns } from "@/lib/db/repo/campaigns";
import { listMetaCampaigns } from "@/lib/db/repo/meta-campaigns";
import { listReports } from "@/lib/db/repo/reports";
import { ReportTable } from "@/components/campaigns/ReportTable";
import { CAMPAIGN_TYPE_LABELS, formatDateTime } from "@/components/ui/format";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

/**
 * REPORTS (Phase 7). Ported from the SaaS `app/(dashboard)/workspaces/[id]/reports/page.tsx`.
 * Changed only where the conversion forces it: the workspace comes from the verified session
 * (S3); PageHeader → `s-page`, Card → `s-section`, Alert → `s-banner`, EmptyState → a bordered
 * `s-box` with the same title and wording; platform glyphs → `s-icon`.
 *
 * ── THE ONE RULE THIS PAGE IS BUILT AROUND ──
 *
 * "AN ABSENT DAY IS NOT A ZERO DAY." The report collection deliberately has no
 * fill-missing-days helper, because a gap means we did not read — not that
 * nothing happened. So this page renders exactly the days that exist, labels
 * how many that is, and never totals a range as though the missing days were zeros.
 *
 * There is also no per-day report collection for Meta in this build, and that
 * is stated rather than papered over.
 *
 * NO READ HAPPENS HERE. Fetching fresh figures from a platform is queued work,
 * not a side effect of opening a page.
 */
export default async function ReportsPage({
  searchParams,
}: {
  searchParams: Promise<PageSearchParams>;
}) {
  const path = "/app/reports";
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Reports">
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
  const currency = view.google?.currencyCode ?? null;

  const [campaigns, metaCampaigns] = await Promise.all([listCampaigns(workspaceId), listMetaCampaigns(workspaceId)]);

  // One read per launched Google campaign. Reports are stored per campaign per
  // day, and the repository's only list query is scoped to a single campaign —
  // by design, since a cross-campaign query would not carry the workspace
  // filter the tenancy invariant requires.
  const withReports = await Promise.all(
    campaigns.map(async (campaign) => ({
      campaign,
      days: await listReports(workspaceId, campaign._id, 60),
    })),
  );

  const anyDays = withReports.some((entry) => entry.days.length > 0);

  return (
    <s-page heading="Reports">
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href="/app">
        Dashboard
      </s-link>

      <s-stack gap="large">
        <s-stack gap="small-200">
          <s-text color="subdued">
            Performance for campaigns AutoAds AI launched, from confirmed platform reads only.
          </s-text>
          <s-stack direction="inline" gap="small-200">
            <s-badge tone="neutral">{campaigns.length} Google campaigns</s-badge>
            <s-badge tone="neutral">{metaCampaigns.length} Meta campaigns</s-badge>
            {anyDays ? (
              <s-badge tone="success">Has confirmed reads</s-badge>
            ) : (
              <s-badge tone="neutral">No confirmed reads yet</s-badge>
            )}
          </s-stack>
        </s-stack>

        <s-banner tone="info" heading="How to read these figures">
          <s-paragraph>
            Each row is a day AutoAds AI successfully read from the platform. A missing day means the read did not happen
            — never that the campaign had no activity. Nothing here is estimated, interpolated or filled in, and a
            range is never totalled as though absent days were zeros. The platform remains the authority on live
            performance.
          </s-paragraph>
        </s-banner>

        {campaigns.length === 0 && metaCampaigns.length === 0 ? (
          <s-section heading="Nothing has been launched from this store yet">
            <s-stack gap="base">
              <s-paragraph>
                Reports appear once a campaign exists on the platform and a read has been confirmed. AutoAds AI will not
                show sample or estimated figures in the meantime.
              </s-paragraph>
              <s-box>
                <s-button variant="primary" href="/app/campaigns/new">
                  Create a campaign
                </s-button>
              </s-box>
            </s-stack>
          </s-section>
        ) : (
          <>
            {/* ── Google ─────────────────────────────────────────────────── */}
            {campaigns.length > 0 ? (
              <s-stack gap="base">
                <s-stack gap="small-100">
                  <s-heading>Google campaigns</s-heading>
                  <s-text color="subdued">Daily figures are stored per campaign for up to 13 months.</s-text>
                </s-stack>
                {withReports.map(({ campaign, days }) => (
                  <s-section key={campaign._id} heading={campaign.campaignName}>
                    <s-stack gap="base">
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        <s-text color="subdued">
                          {`${CAMPAIGN_TYPE_LABELS[campaign.campaignType] ?? campaign.campaignType} · launched ${formatDateTime(campaign.launchedAt)}`}
                        </s-text>
                        <s-badge tone={days.length > 0 ? "success" : "neutral"}>
                          {days.length} day{days.length === 1 ? "" : "s"} read
                        </s-badge>
                      </s-stack>
                      {days.length === 0 ? (
                        <s-box padding="base" border="base" borderRadius="base">
                          <s-text color="subdued">
                            No day has been read for this campaign yet, so there is nothing to report. This is not a
                            claim that the campaign had no impressions — it means AutoAds AI has no confirmed read to show
                            you.
                          </s-text>
                        </s-box>
                      ) : (
                        <ReportTable
                          days={days.map((day) => ({
                            dateKey: day.dateKey,
                            impressions: day.impressions ?? null,
                            clicks: day.clicks ?? null,
                            costMicros: day.costMicros ?? null,
                            conversions: day.conversions ?? null,
                            fetchedAt: day.fetchedAt,
                          }))}
                          currency={currency}
                        />
                      )}
                    </s-stack>
                  </s-section>
                ))}
              </s-stack>
            ) : null}

            {/* ── Meta ───────────────────────────────────────────────────── */}
            {metaCampaigns.length > 0 ? (
              <s-section heading="Meta campaigns">
                <s-stack gap="base">
                  <s-text color="subdued">
                    Launched by AutoAds AI. Daily insight storage for Meta is not part of this build.
                  </s-text>
                  <s-stack gap="small-100">
                    <s-text type="strong">
                      {`${metaCampaigns.length} Meta campaign${metaCampaigns.length === 1 ? "" : "s"} launched`}
                    </s-text>
                    <s-text color="subdued">Each was created paused on the connected ad account.</s-text>
                  </s-stack>
                  <s-stack gap="small-200">
                    {metaCampaigns.map((campaign) => (
                      <s-box key={campaign._id} padding="small-300" border="base" borderRadius="base">
                        <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="base" alignItems="center">
                          <s-text type="strong">{campaign.campaignName}</s-text>
                          <s-text color="subdued">launched {formatDateTime(campaign.launchedAt)}</s-text>
                        </s-grid>
                      </s-box>
                    ))}
                  </s-stack>
                  <s-text color="subdued">
                    Meta figures are not part of this report. Each campaign&apos;s own stats page (View stats on the
                    Campaigns list) shows the figures AutoAds AI has read from Meta for it; Meta Ads Manager has the full
                    picture.
                  </s-text>
                </s-stack>
              </s-section>
            ) : null}

            {!anyDays && campaigns.length > 0 ? (
              <s-box padding="base" border="base" borderRadius="base">
                <s-stack gap="small-200">
                  <s-text type="strong">No confirmed reads yet</s-text>
                  <s-text color="subdued">
                    Campaigns exist on the platform, but no day has been read into AutoAds AI. Figures appear here once a
                    read is confirmed — until then there is genuinely nothing to show.
                  </s-text>
                </s-stack>
              </s-box>
            ) : null}
          </>
        )}
      </s-stack>
    </s-page>
  );
}
