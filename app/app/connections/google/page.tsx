import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { findGoogleConnection } from "@/lib/db/repo/connections";
import { toPublicGoogleConnection } from "@/lib/workspace/serialize";
import { describeGoogleConnection } from "@/lib/workspace/connection-state";
import { loadAccountPickerData } from "@/lib/google-ads/account-list";
import { GoogleAccountPicker } from "@/components/settings/GoogleAccountPicker";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

// Choose the Google Ads account (Phase 6). Ported from the SaaS
// `app/(dashboard)/workspaces/[id]/connections/google/page.tsx`. Changed only where the
// conversion forces it: the workspace comes from the verified session (S3) instead of a
// URL id, so there is no "not found" case; breadcrumbs become a link back to Settings.
export default async function GoogleConnectionPage({
  searchParams,
}: {
  searchParams: Promise<PageSearchParams>;
}) {
  const path = "/app/connections/google";
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Choose an Ads account">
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
  const raw = await findGoogleConnection(workspace._id);
  const connection = raw ? toPublicGoogleConnection(raw) : null;
  const view = describeGoogleConnection(connection);

  // Loaded on the SERVER, so there is no client fetch waterfall and no data
  // fetching inside a React effect. Only read when the picker is actually
  // available — an unavailable picker must not spend a Google call.
  const picker = view.accountPicker.available
    ? await loadAccountPickerData(workspace._id)
    : null;

  return (
    <s-page heading="Choose an Ads account">
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href="/app/settings">
        Settings
      </s-link>
      <s-stack gap="base">
        <s-paragraph>
          {`One Google account can manage several Ads accounts. Pick the one ${workspace.name ?? "this store"} should use — campaigns are created on it.`}
        </s-paragraph>

        {view.accountPicker.available && picker?.ok ? (
          <GoogleAccountPicker data={picker.data} />
        ) : (
          // The reason is rendered VISIBLY, never in a tooltip — the same rule the
          // reference projects settled on for every gated control.
          <s-banner tone="warning" heading={view.headline}>
            <s-paragraph>
              {view.accountPicker.reason ??
                (picker && !picker.ok ? picker.error : "This step is not available yet.")}
            </s-paragraph>
            <s-button slot="secondary-actions" href="/app/settings">
              Back to settings
            </s-button>
            <AskAssistantButton />
          </s-banner>
        )}
      </s-stack>
    </s-page>
  );
}
