import { formatRelative } from "@/components/ui/format";

// The audit log, rendered (rebuilt in Polaris from
// ../adpilot-saas/components/campaigns/ActivityFeed.tsx).
//
// IT SHOWS THE ACTION AND THE OUTCOME, NEVER THE DETAIL PAYLOAD: `detail` is diagnostic
// data, and the vocabulary is a closed set, so each action gets a written sentence.
// A REFUSAL IS SHOWN, not filtered out — those rows explain why something a merchant
// expected did not happen.
//
// CHANGED: the SaaS `workspace.*` sentences (create/rename/delete a business) are gone
// with those actions (S3, S5); the Shopify installation and sync actions are added.
const ACTION_LABELS: Record<string, string> = {
  "app.installed": "AutoAds AI installed",
  "app.reinstalled": "AutoAds AI reinstalled",
  "app.uninstalled": "AutoAds AI uninstalled",
  "app.scopes_updated": "Shopify permissions updated",
  "shopify.reauth_required": "Shopify access needs renewing",
  "connection.sync_requested": "Product sync requested",
  "connection.connect_started": "Authorization started",
  "connection.connected": "Ad account connected",
  "connection.account_selected": "Ad account chosen",
  "connection.reconnected": "Connection re-authorized",
  "connection.disconnected": "Connection removed",
  "connection.revoked": "Permission revoked by the platform",
  "connection.status_changed": "Connection status changed",
  "connection.decrypt_failed": "Stored credential could not be read",
  "platform.mutation": "Change made on the ad platform",
  "job.refused": "Background job refused",
  "job.failed": "Background job failed",
  "quota.exceeded": "Usage limit reached",
  "cron.fan_out": "Scheduled run",
  "retention.swept": "Old data removed",
  "pipeline.created": "Campaign draft created",
  "pipeline.deleted": "Campaign draft deleted",
  "campaign.launch_requested": "Launch requested",
  "campaign.launched": "Campaign launched (paused)",
  "campaign.launch_failed": "Launch failed",
  "campaign.paused": "Campaign paused",
  "campaign.resumed": "Campaign resumed",
  "campaign.budget_changed": "Budget changed",
  "campaign.reconciled": "Campaign reconciled with the platform",
  "store.crawl_requested": "Store read started",
  "store.crawl_failed": "Store read failed",
  "store.knowledge_activated": "Store knowledge updated",
};

const PLATFORM_LABEL: Record<string, string> = { google: "Google", meta: "Meta", shopify: "Shopify" };

export function ActivityFeed({
  entries,
}: {
  entries: { id: string; action: string; outcome: string; platform: string | null; createdAt: Date | string }[];
}) {
  if (entries.length === 0) {
    return (
      <s-paragraph>
        <s-text color="subdued">
          Nothing recorded yet. Authorizations, account selections, launches and changes to a campaign appear here —
          routine successful work is deliberately not logged, so the trail stays readable.
        </s-text>
      </s-paragraph>
    );
  }
  return (
    <s-stack gap="small-300">
      {entries.map((entry) => (
        <s-stack key={entry.id} gap="none">
          <s-stack direction="inline" gap="small-300" alignItems="center">
            <s-text type="strong">{ACTION_LABELS[entry.action] ?? entry.action}</s-text>
            {entry.platform ? <s-badge tone="neutral">{PLATFORM_LABEL[entry.platform] ?? entry.platform}</s-badge> : null}
            {entry.outcome !== "success" ? (
              <s-badge tone={entry.outcome === "refused" ? "warning" : "critical"}>
                {entry.outcome === "refused" ? "Refused" : "Failed"}
              </s-badge>
            ) : null}
          </s-stack>
          <s-text color="subdued">{formatRelative(entry.createdAt)}</s-text>
        </s-stack>
      ))}
    </s-stack>
  );
}
