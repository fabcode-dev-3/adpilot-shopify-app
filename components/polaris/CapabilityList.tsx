import type { CampaignCapability } from "@/lib/ui/setup-progress";

// WHAT THIS STORE CAN BUILD RIGHT NOW — every type, available or not (ported from
// ../adpilot-saas/components/campaigns/CapabilityGrid.tsx). An unavailable type carries
// the reason the availability function returned, unchanged and visible — never a tooltip,
// never a filtered list. Server-safe.
export function CapabilityList({ capabilities }: { capabilities: CampaignCapability[] }) {
  return (
    <s-grid gridTemplateColumns="repeat(auto-fit, minmax(240px, 1fr))" gap="base">
      {capabilities.map((capability) => (
        <s-box key={`${capability.platform}-${capability.type}`} padding="base" border="base" borderRadius="base">
          <s-stack gap="small-200">
            <s-stack direction="inline" gap="small-300" alignItems="center" justifyContent="space-between">
              <s-text type="strong">{capability.label}</s-text>
              {capability.available ? <s-badge tone="success">Available</s-badge> : <s-badge tone="neutral">Not yet</s-badge>}
            </s-stack>
            <s-text color="subdued">{capability.platform === "google" ? "Google Ads" : "Meta"}</s-text>
            {!capability.available && capability.reason ? <s-text color="subdued">{capability.reason}</s-text> : null}
          </s-stack>
        </s-box>
      ))}
    </s-grid>
  );
}
