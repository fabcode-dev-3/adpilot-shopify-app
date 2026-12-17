import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { findMetaConnection } from "@/lib/db/repo/connections";
import { toPublicMetaConnection } from "@/lib/workspace/serialize";
import { describeMetaConnection } from "@/lib/workspace/meta-connection-state";
import { storeDisplayName } from "@/lib/workspace/store-identity";
import { MetaAccountPicker } from "@/components/settings/MetaAccountPicker";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

// Phase 6: ported from the SaaS `app/(dashboard)/workspaces/[id]/connections/meta/page.tsx`.
// Changed only where the conversion forces it: the workspace comes from the verified
// session (S3) instead of a URL id, so there is no "not found" case; the breadcrumbs become
// a link back to Settings; the store name comes from `storeDisplayName` (the shop's name,
// else its myshopify domain), because `Workspace.name` is absent until the shop query runs.

/**
 * Choose the Meta ad account, Page and (optional) Pixel.
 *
 * A SERVER COMPONENT THAT READS ONLY THE STORED CONNECTION. It computes the
 * state machine's view here and renders a decision, exactly as the Google
 * picker page does — but unlike that page it does **not** load the lists.
 *
 * That difference is deliberate: the Meta lists are two metered Graph reads,
 * and §3.6.5's rule is that a page load never spends. The picker component
 * fetches them — Pixels included — on ONE explicit click instead, which also keeps the fetch out of
 * a React effect (D24).
 */
export default async function MetaConnectionPage({
  searchParams,
}: {
  searchParams: Promise<PageSearchParams>;
}) {
  const path = "/app/connections/meta";
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Choose your Meta assets">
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
  const raw = await findMetaConnection(workspace._id);
  const connection = raw ? toPublicMetaConnection(raw) : null;
  const view = describeMetaConnection(connection);

  // Either picker being available is enough to show the form — a merchant who
  // has an ad account but no Page must be able to finish the second half.
  const canPick = view.accountPicker.available || view.pagePicker.available;

  return (
    <s-page heading="Choose your Meta assets">
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href="/app/settings">
        Settings
      </s-link>
      <s-stack gap="base">
        <s-paragraph>
          {`One Meta login can manage several ad accounts, Pages and Pixels. Pick the ones ${storeDisplayName(workspace)} should use — they are saved together. This does not affect Google Ads.`}
        </s-paragraph>

        {canPick ? (
          <MetaAccountPicker
            selectedAdAccountId={connection?.adAccountId ?? null}
            selectedPageId={connection?.pageId ?? null}
            // Already null unless verified for the stored ad account (`selectedMetaPixel`).
            selectedPixelId={connection?.pixelId ?? null}
          />
        ) : (
          // The reason is rendered VISIBLY, never in a tooltip — the same rule
          // every gated control in this project follows.
          <s-banner tone="warning" heading={view.headline}>
            <s-paragraph>
              {view.accountPicker.reason ??
                view.pagePicker.reason ??
                "This step is not available yet."}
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
