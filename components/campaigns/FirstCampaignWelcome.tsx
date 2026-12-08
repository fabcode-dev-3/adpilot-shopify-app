import { GlossaryTip } from "@/components/polaris/GlossaryTip";
import { HOW_IT_WORKS, type WelcomeOption } from "@/lib/ui/first-campaign";

// The first thing a store with no campaigns sees. It renders the options it is handed;
// which are available, and why one is not, was decided by the same functions the API uses.
//
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/FirstCampaignWelcome.tsx.
// Same copy and order. Changed only where the conversion forces it: no `workspaceId` prop
// (S3) — the action goes to `/app/campaigns/new`; Card → `s-section`, the step and option
// tiles → `s-grid` of `s-box`, InfoTip → GlossaryTip, ButtonLink → `s-button href`.
export function FirstCampaignWelcome({ options }: { options: WelcomeOption[] }) {
  const create = "/app/campaigns/new";
  return (
    <s-section heading="Let's launch your first campaign">
      <s-stack gap="base">
        <s-paragraph>
          Everything is connected. A campaign is an ad that shows up when the right people look. It takes three short
          steps, and nothing is charged until you turn it on.
        </s-paragraph>

        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(200px, 1fr))" gap="small-300">
          {HOW_IT_WORKS.map((step, i) => (
            <s-box key={step.title} padding="small-300" border="base" borderRadius="base">
              <s-stack gap="small-100">
                <s-text color="subdued">Step {i + 1}</s-text>
                <s-text type="strong">{step.title}</s-text>
                <s-text color="subdued">{step.body}</s-text>
              </s-stack>
            </s-box>
          ))}
        </s-grid>

        <s-stack gap="small-200">
          <s-text type="strong">What would you like to make?</s-text>
          <s-grid gridTemplateColumns="repeat(auto-fit, minmax(240px, 1fr))" gap="small-300">
            {options.map((option) => (
              <s-box key={option.type} padding="small-300" border="base" borderRadius="base">
                <s-stack gap="small-200">
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    <s-text type="strong">{option.title}</s-text>
                    {option.glossary ? <GlossaryTip term={option.glossary} /> : null}
                    {option.recommended ? <s-badge tone="info">Start here</s-badge> : null}
                  </s-stack>
                  <s-text>{option.summary}</s-text>
                  <s-text color="subdued">{option.suits}</s-text>
                  {option.available ? null : <s-text tone="caution">Not available yet: {option.reason}</s-text>}
                </s-stack>
              </s-box>
            ))}
          </s-grid>
        </s-stack>

        <s-box>
          <s-button variant="primary" href={create}>
            Create your first campaign
          </s-button>
        </s-box>
      </s-stack>
    </s-section>
  );
}
