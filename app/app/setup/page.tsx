import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { loadWorkspaceSetup } from "@/lib/ui/workspace-setup";
import { liveHref } from "@/lib/ui/live-routes";
import { META_ADS_ENABLED } from "@/lib/ui/features";
import { SetupSteps } from "@/components/polaris/SetupSteps";
import { CapabilityList } from "@/components/polaris/CapabilityList";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

// ─────────────────────────────────────────────────────────────────────────────
// GETTING STARTED (Phase 6). Ported from ../adpilot-saas/app/(dashboard)/workspaces/[id]/setup
// and rebuilt in Polaris.
//
// ── THE FOUR RULES THIS SCREEN EXISTS TO TEACH ──
//   · Google Search needs NEITHER Meta NOR Merchant Center.
//   · Shopping and Performance Max need Merchant Center.
//   · Meta is completely independent of Google and of Merchant Center.
//   · So only two steps are required, and a store with those two is done.
// They are stated on the page rather than left to be inferred from the ordering.
//
// NOTHING HERE BLOCKS ANYTHING. CHANGED: the SaaS "Create campaign" action is not shown
// until the campaign builder exists (Phase 7); the "ready" banner says what can be built.
// ─────────────────────────────────────────────────────────────────────────────

const REQUIREMENTS: {
  icon: "search" | "product-list" | "social-ad";
  title: string;
  requirement: "required" | "optional";
  unlocks: string;
}[] = [
  { icon: "search", title: "Google Ads", requirement: "required", unlocks: "Search campaigns — immediately, with nothing else connected." },
  {
    icon: "product-list",
    title: "Merchant Center",
    requirement: "optional",
    unlocks: "Shopping and Performance Max, which need a readable product feed. Search is unaffected.",
  },
  // Meta Ads is switched off (lib/ui/features.ts); its row is filtered out below.
  {
    icon: "social-ad",
    title: "Meta ad account and Page",
    requirement: "optional",
    unlocks: "Meta ads on Facebook and Instagram. Completely independent of Google and Merchant Center.",
  },
];

export default async function SetupPage({ searchParams }: { searchParams: Promise<PageSearchParams> }) {
  const sp = await searchParams;
  const session = await requirePageSession("/app/setup", sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl("/app/setup", sp));
    return (
      <s-page heading="Getting started">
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

  const { setup } = await loadWorkspaceSetup(result.workspace);
  const available = setup.capabilities.filter((capability) => capability.available);
  const nextHref = liveHref(setup.nextAction?.href);

  return (
    <s-page heading="Set up AutoAds AI for this store">
      <AssistantPageButton />
      <s-section>
        <s-stack gap="small-300">
          <s-stack direction="inline" gap="small-300">
            <s-badge tone={setup.ready ? "success" : "warning"}>{setup.ready ? "Ready to build" : "Setup incomplete"}</s-badge>
            <s-badge tone="neutral">
              {setup.requiredDone} of {setup.requiredTotal} required steps
            </s-badge>
            <s-badge tone="neutral">
              {setup.optionalDone} of {setup.optionalTotal} optional connections
            </s-badge>
          </s-stack>
          <s-text color="subdued">
            Two steps are required. Everything else is optional and only unlocks additional campaign types — you can add
            it later without redoing anything.
          </s-text>
        </s-stack>
      </s-section>

      {setup.ready ? (
        <s-banner tone="success" heading="This store can build campaigns">
          <s-paragraph>
            {available.length === 1
              ? `${available[0].label} campaigns are available now.`
              : `${available.length} campaign types are available now.`}{" "}
            The optional connections below would add the rest — none of them is required for what you can already run.
          </s-paragraph>
        </s-banner>
      ) : setup.nextAction ? (
        <s-banner tone="info" heading={`Next: ${setup.nextAction.label}`}>
          <s-paragraph>{setup.nextAction.description}</s-paragraph>
          {nextHref ? (
            <s-button slot="secondary-actions" href={nextHref}>
              {setup.nextAction.label}
            </s-button>
          ) : null}
        </s-banner>
      ) : null}

      <s-section heading="Your setup">
        <s-stack gap="base">
          <s-text color="subdued">
            Required steps must be finished before this store can build. Optional ones can be left indefinitely.
          </s-text>
          <s-text type="strong">
            {setup.requiredDone} of {setup.requiredTotal} required steps complete
          </s-text>
          <SetupSteps steps={setup.steps} />
        </s-stack>
      </s-section>

      <s-section heading="What each connection is for">
        <s-stack gap="base">
          <s-text color="subdued">These dependencies are real and this is all of them. Nothing else gates anything.</s-text>
          {REQUIREMENTS.filter((row) => META_ADS_ENABLED || row.icon !== "social-ad").map((row) => (
            <s-grid key={row.title} gridTemplateColumns="auto 1fr" gap="small-300" alignItems="start">
              <s-icon type={row.icon} />
              <s-stack gap="small-200">
                <s-stack direction="inline" gap="small-300" alignItems="center">
                  <s-text type="strong">{row.title}</s-text>
                  <s-badge tone={row.requirement === "required" ? "info" : "neutral"}>
                    {row.requirement === "required" ? "Required" : "Optional"}
                  </s-badge>
                </s-stack>
                <s-text color="subdued">{row.unlocks}</s-text>
              </s-stack>
            </s-grid>
          ))}
          <s-banner tone="success">
            <s-paragraph>
              <s-text type="strong">
                {META_ADS_ENABLED
                  ? "You do not need Meta to run Google, or Merchant Center to run Search."
                  : "You do not need Merchant Center to run Search."}
              </s-text>{" "}
              A store with one connected Google Ads account is fully usable.
            </s-paragraph>
          </s-banner>
        </s-stack>
      </s-section>

      <s-section heading="Campaign types for this store">
        <s-stack gap="base">
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-text color="subdued">Checked live against what is connected right now.</s-text>
            <s-button href="/app/settings">Connections</s-button>
          </s-stack>
          <CapabilityList capabilities={setup.capabilities} />
        </s-stack>
      </s-section>

      {setup.attention.map((item) => (
        <s-banner key={item.title} tone="warning" heading={item.title}>
          <s-paragraph>{item.detail}</s-paragraph>
          <s-button slot="secondary-actions" href={item.href}>
            Open settings
          </s-button>
          <AskAssistantButton />
        </s-banner>
      ))}
    </s-page>
  );
}
