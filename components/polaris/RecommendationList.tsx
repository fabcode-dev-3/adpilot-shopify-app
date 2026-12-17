import type { Recommendation, RecommendationImpact } from "@/lib/ui/recommendations";
import { liveHref } from "@/lib/ui/live-routes";

// Renders what `buildRecommendations` derived, and nothing else (rebuilt in Polaris from
// ../adpilot-saas/components/campaigns/RecommendationList.tsx, compact variant).
//
// THE EMPTY STATE IS A REAL ANSWER, not a placeholder waiting for an engine. An action
// whose page does not exist yet (campaign builds, Phase 7) is shown as its sentence
// without a link — never a link to nowhere.

function impactTone(impact: RecommendationImpact): "info" | "success" | "neutral" {
  return impact === "blocking" ? "info" : impact === "opportunity" ? "success" : "neutral";
}

function impactLabel(impact: RecommendationImpact): string {
  return impact === "blocking" ? "Required" : impact === "opportunity" ? "Opportunity" : "For information";
}

export function RecommendationList({ recommendations }: { recommendations: Recommendation[] }) {
  if (recommendations.length === 0) {
    return (
      <s-paragraph>
        <s-text color="subdued">
          Setup is complete, no build is waiting on you, and every campaign type this store supports is available.
          AutoAds AI has no account-level optimizer, so it will not invent advice here.
        </s-text>
      </s-paragraph>
    );
  }
  return (
    <s-stack gap="base">
      {recommendations.map((item, index) => {
        const href = liveHref(item.action?.href);
        return (
          <s-stack key={item.id} gap="small-200">
            {index > 0 ? <s-divider /> : null}
            <s-stack direction="inline" gap="small-300" alignItems="center">
              <s-text type="strong">{item.title}</s-text>
              <s-badge tone={impactTone(item.impact)}>{impactLabel(item.impact)}</s-badge>
            </s-stack>
            <s-text color="subdued">{item.detail}</s-text>
            {item.action && href ? (
              <s-box>
                <s-button href={href} variant={item.impact === "blocking" ? "primary" : "secondary"}>
                  {item.action.label}
                </s-button>
              </s-box>
            ) : null}
          </s-stack>
        );
      })}
    </s-stack>
  );
}
