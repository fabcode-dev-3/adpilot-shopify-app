import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { storeDisplayName } from "@/lib/workspace/store-identity";
import { classifyPage, pageLabel } from "@/lib/assistant/context";
import { liveHref } from "@/lib/ui/live-routes";
import { safeFrom } from "@/components/assistant/handoff";
import { AssistantWorkspace } from "@/components/assistant/AssistantWorkspace";

export const dynamic = "force-dynamic";

// THE AI ASSISTANT, AS A PAGE (Phase 9). The SaaS assistant was a drawer
// (`components/assistant/AssistantDrawer.tsx`, opened from the top bar on every page); here
// it is its own Polaris page (user decision 2026-12-04: no custom drawer). The chat itself
// is `AssistantWorkspace` (the drawer's state and logic, client-side, all reads through
// `/api/assistant/...`). This server page only:
//   · verifies the session and the installation first (`requirePageSession` +
//     `ensureInstalled`, S12), exactly as every page does;
//   · reads `?from=` — the app path the merchant came from — through `safeFrom` (only a
//     path inside this app is accepted). It is a HINT for the context: the API resolves
//     every id in it against this store's own rows. It also gives the breadcrumb back to
//     that page (when the page is live);
//   · passes the store's display name for the context line (the SaaS `workspaceName`, S8).
// Nothing here reads a platform, calls the model or writes anything.
export default async function AssistantPage({ searchParams }: { searchParams: Promise<PageSearchParams> }) {
  const path = "/app/assistant";
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Assistant">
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

  const from = safeFrom(typeof sp.from === "string" ? sp.from : null);
  const back = liveHref(from);
  const backLabel = from ? pageLabel(classifyPage(from.split(/[?#]/, 1)[0])) : null;

  return (
    <s-page heading="Assistant">
      {back && backLabel ? (
        <s-link slot="breadcrumb-actions" href={back}>
          {backLabel}
        </s-link>
      ) : null}
      <AssistantWorkspace key={from ?? ""} workspaceName={storeDisplayName(result.workspace)} from={from} />
    </s-page>
  );
}
