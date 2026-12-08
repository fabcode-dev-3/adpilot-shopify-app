import type { ConnectionProblem } from "@/lib/ui/connection-problems";

// Rebuilt in Polaris from ../adpilot-saas/components/campaigns/ConnectionHealthBanner.tsx.
// Shown at the top of the pages people work from, so a connection that has stopped
// working is noticed BEFORE a launch or a refresh fails on it. It states the state
// machine's own sentence and links to the card that fixes it. It renders nothing when
// every connected account is healthy — a banner that is always there is one people learn
// to ignore.
export function ConnectionHealthBanner({ problems }: { problems: ConnectionProblem[] }) {
  if (problems.length === 0) return null;
  return (
    <s-stack gap="base">
      {problems.map((problem) => (
        <s-banner key={problem.platform} tone={problem.reconnect ? "critical" : "warning"} heading={`${problem.label}: ${problem.headline}`}>
          <s-paragraph>{problem.detail}</s-paragraph>
          <s-button slot="secondary-actions" href={problem.href}>
            {problem.reconnect ? "Reconnect" : "Open settings"}
          </s-button>
        </s-banner>
      ))}
    </s-stack>
  );
}
