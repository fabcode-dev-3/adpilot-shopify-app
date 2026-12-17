"use client";

import { useState } from "react";

// "Suggest a fix" under a Google refusal.
//
// It asks the server for fixes (rules decide what can change; the model only explains what
// the rules do not cover), shows each as a plain list of what WILL change, and applies one
// only when the person presses Apply. Then it asks the screen to check with Google again.
// It decides nothing itself, and nothing is applied on its own.
//
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/GoogleFixPanel.tsx.
// State, handlers and copy are the SaaS's. Changed only where the conversion forces it: no
// `workspaceId` prop (S3; the route is /api/pipelines/{id}/launch/fix), and the markup is
// Polaris (bordered s-box cards, s-text-field, s-unordered-list, s-button; the raw
// "Use “XX”" link-button is an s-button variant="tertiary").

export interface RefusalIssueDto {
  code: string | null;
  field: string | null;
  part: string;
  adGroupName: string | null;
}

interface ProposalDto {
  id: string;
  title: string;
  why: string;
  summary: string[];
  input:
    | { field: "feed_label"; label: string; placeholder: string; suggestion: string | null }
    | { field: "bid"; label: string; suggestionMicros: number | null }
    | null;
}

interface SuggestResponse {
  proposals?: ProposalDto[];
  advice?: string | null;
  adviceNote?: string | null;
  error?: string;
}

export function GoogleFixPanel({
  pipelineId,
  issues,
  onApplied,
}: {
  pipelineId: string;
  issues: RefusalIssueDto[];
  /** Asked to check with Google again once a fix has been applied. */
  onApplied: () => void | Promise<void>;
}) {
  const url = `/api/pipelines/${pipelineId}/launch/fix`;
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SuggestResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [applying, setApplying] = useState<string | null>(null);
  const [done, setDone] = useState<string[] | null>(null);

  async function suggest() {
    setLoading(true);
    setError(null);
    setDone(null);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "suggest", issues }),
      });
      const body = (await res.json().catch(() => null)) as SuggestResponse | null;
      if (!res.ok && !body?.proposals) {
        setError(body?.error ?? "A fix could not be suggested just now. Try again.");
        return;
      }
      setResult(body);
      // A bid starts at the merchant's own Bid Cap when they have one. They still confirm it.
      const start: Record<string, string> = {};
      for (const p of body?.proposals ?? []) {
        if (p.input?.field === "bid" && p.input.suggestionMicros) start[p.id] = String(p.input.suggestionMicros / 1_000_000);
      }
      setAnswers(start);
    } catch {
      setError("A fix could not be suggested. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }

  async function apply(proposal: ProposalDto) {
    setApplying(proposal.id);
    setError(null);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "apply", issues, proposalId: proposal.id, answer: answers[proposal.id] ?? "" }),
      });
      const body = (await res.json().catch(() => null)) as { error?: string; summary?: string[] } | null;
      if (!res.ok) {
        setError(body?.error ?? "That fix could not be applied.");
        return;
      }
      setDone(body?.summary ?? ["Applied."]);
      setResult(null);
      // The screen checks with Google again and replaces this panel with the new verdict.
      await onApplied();
    } catch {
      setError("That fix could not be applied. Check your connection and try again.");
    } finally {
      setApplying(null);
    }
  }

  if (done) {
    return (
      <s-box border="base" borderRadius="base" padding="small-200">
        <s-stack gap="small-200">
          <s-text type="strong">Fix applied. Checking with Google again…</s-text>
          <s-unordered-list>
            {done.map((line, i) => (
              <s-list-item key={i}>{line}</s-list-item>
            ))}
          </s-unordered-list>
        </s-stack>
      </s-box>
    );
  }

  return (
    <s-stack gap="small-300">
      <s-divider />
      {!result ? (
        <s-stack gap="small-200">
          <s-box>
            <s-button onClick={() => void suggest()} disabled={loading}>
              {loading ? "Working out a fix…" : "Suggest a fix"}
            </s-button>
          </s-box>
          <s-text color="subdued">Nothing changes until you press Apply on a fix.</s-text>
        </s-stack>
      ) : null}

      {result?.proposals?.map((p) => (
        <s-box key={p.id} border="base" borderRadius="base" padding="small-200" background="base">
          <s-stack gap="small-200">
            <s-text type="strong">{p.title}</s-text>
            <s-text color="subdued">{p.why}</s-text>
            <s-text type="strong">This will:</s-text>
            <s-unordered-list>
              {p.summary.map((line, i) => (
                <s-list-item key={i}>{line}</s-list-item>
              ))}
            </s-unordered-list>
            {p.input ? (
              <s-stack gap="small-200">
                <s-text-field
                  label={p.input.label}
                  value={answers[p.id] ?? ""}
                  onInput={(e) => {
                    const value = e.currentTarget.value;
                    setAnswers((a) => ({ ...a, [p.id]: value }));
                  }}
                  maxLength={p.input.field === "bid" ? 12 : 20}
                  placeholder={p.input.field === "feed_label" ? p.input.placeholder : "e.g. 5"}
                />
                {p.input.field === "feed_label" && p.input.suggestion ? (
                  <s-box>
                    <s-button
                      variant="tertiary"
                      onClick={() => setAnswers((a) => ({ ...a, [p.id]: (p.input as { suggestion: string }).suggestion }))}
                    >
                      {`Use “${p.input.suggestion}” (your target market's country code)`}
                    </s-button>
                  </s-box>
                ) : null}
                {p.input.field === "bid" && p.input.suggestionMicros ? (
                  <s-text color="subdued">Started at your own Bid Cap. Change it if you like.</s-text>
                ) : null}
              </s-stack>
            ) : null}
            <s-box>
              <s-button
                variant="primary"
                onClick={() => void apply(p)}
                disabled={applying !== null || (p.input !== null && (answers[p.id] ?? "").trim() === "")}
              >
                {applying === p.id ? "Applying…" : "Apply this fix and check again"}
              </s-button>
            </s-box>
          </s-stack>
        </s-box>
      ))}

      {result && (result.proposals?.length ?? 0) === 0 ? (
        <s-box border="base" borderRadius="base" padding="small-200" background="base">
          <s-stack gap="small-200">
            <s-text type="strong">No automatic fix for this one</s-text>
            {result.advice ? (
              <>
                <s-paragraph>{result.advice}</s-paragraph>
                <s-text color="subdued">
                  This is AI advice, not a change. Nothing was applied, and it may not be the whole story.
                </s-text>
              </>
            ) : (
              <s-text color="subdued">
                {result.adviceNote ?? "AutoAds AI cannot change this itself. Use the steps above, or ask the assistant."}
              </s-text>
            )}
          </s-stack>
        </s-box>
      ) : null}

      {error ? (
        <s-text tone="critical" type="strong">
          {error}
        </s-text>
      ) : null}
    </s-stack>
  );
}
