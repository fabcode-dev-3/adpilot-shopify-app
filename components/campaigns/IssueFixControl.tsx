"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { buildApplyBody, type LineFix } from "@/lib/copy/apply-fix";
import { useToast } from "@/components/polaris/useToast";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/IssueFixControl.tsx.
// State, handlers and wording are the SaaS's. Changed only where the conversion forces it:
// the markup is Polaris (Alert → s-banner, Button → s-button, the suggestion card → s-box),
// and the toast is the admin's App Bridge toast (`components/polaris/useToast`, same API).
// The URLs arrive in `target` from the caller, which builds them as /api/... (S3).
// ─────────────────────────────────────────────────────────────────────────────

/** Where a suggestion is asked for and where an applied one is saved. */
export interface IssueFixTarget {
  suggestUrl: string;
  applyUrl: string;
  headlines: string[];
  descriptions: string[];
}

// ONE FLAGGED LINE: ask for a fix, then APPLY it or DISCARD it.
//
// Asking is a click, never automatic — a suggestion is a metered model call and a
// review screen must not spend by being opened. Nothing changes the copy until
// "Apply": that saves through the ad copy step's own PUT, so the same validator
// refuses what Google would refuse. Applying makes the stored verdict out of
// date by the fingerprint rule, so the page is refreshed and offers a re-check.
export function IssueFixControl({
  target,
  field,
  index,
}: {
  target: IssueFixTarget;
  field: "headline" | "description";
  index: number;
}) {
  const router = useRouter();
  const toast = useToast();
  const [phase, setPhase] = useState<"idle" | "asking" | "ready" | "applying" | "applied">("idle");
  const [fix, setFix] = useState<(LineFix & { explanation: string }) | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);

  async function ask() {
    setPhase("asking");
    setMessage(null);
    setProblems([]);
    const res = await fetch(target.suggestUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ field, index }),
    });
    const body = (await res.json().catch(() => null)) as {
      error?: string;
      message?: string;
      suggestion?: { original: string; replacement: string; explanation: string } | null;
    } | null;
    if (!res.ok) {
      setMessage(body?.error ?? "A fix could not be suggested.");
      setPhase("idle");
      return;
    }
    if (!body?.suggestion) {
      setMessage(body?.message ?? "No safe suggestion was found for this line.");
      setPhase("idle");
      return;
    }
    setFix({ field, index, ...body.suggestion });
    setPhase("ready");
  }

  async function apply() {
    if (!fix) return;
    const built = buildApplyBody(target.headlines, target.descriptions, fix);
    if (!built.ok) {
      setMessage(built.reason);
      setFix(null);
      setPhase("idle");
      return;
    }
    setPhase("applying");
    setMessage(null);
    setProblems([]);
    const res = await fetch(target.applyUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(built.body),
    });
    const body = (await res.json().catch(() => null)) as { error?: string; problems?: string[] } | null;
    if (!res.ok) {
      setMessage(body?.error ?? "That copy could not be saved.");
      setProblems(body?.problems ?? []);
      setPhase("ready");
      return;
    }
    // SAVED. The suggestion already passed the deterministic checks before it was
    // offered, and the lines that were not touched are not re-reviewed. Refreshing
    // re-renders the finding as FIXED, because the saved line no longer matches
    // the text the review flagged.
    setPhase("applied");
    toast.notify({ tone: "success", title: "Fix applied", message: "Only this line changed." });
    router.refresh();
  }

  function discard() {
    setFix(null);
    setMessage(null);
    setProblems([]);
    setPhase("idle");
  }

  if (phase === "applied") {
    return (
      <s-banner tone="success">
        <s-paragraph>
          Applied. The new wording passed AutoAds AI&rsquo;s checks. Lines you did not change are not
          re-reviewed.
        </s-paragraph>
      </s-banner>
    );
  }

  return (
    <s-stack gap="small-200">
      {message ? (
        <s-banner tone="warning">
          <s-paragraph>{message}</s-paragraph>
          {problems.length > 0 ? (
            <s-unordered-list>
              {problems.map((p, i) => (
                <s-list-item key={i}>{p}</s-list-item>
              ))}
            </s-unordered-list>
          ) : null}
          <AskAssistantButton />
        </s-banner>
      ) : null}

      {fix && (phase === "ready" || phase === "applying") ? (
        <s-box padding="small-200" border="base" borderRadius="base" background="subdued">
          <s-stack gap="small-200">
            <s-text color="subdued">Suggested fix</s-text>
            <s-text type="strong">&ldquo;{fix.replacement}&rdquo;</s-text>
            {fix.explanation ? <s-text color="subdued">{fix.explanation}</s-text> : null}
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-button variant="primary" loading={phase === "applying"} onClick={() => void apply()}>
                {phase === "applying" ? "Applying…" : "Apply"}
              </s-button>
              <s-button variant="secondary" disabled={phase === "applying"} onClick={discard}>
                Discard
              </s-button>
            </s-stack>
          </s-stack>
        </s-box>
      ) : (
        <s-box>
          <s-button variant="secondary" loading={phase === "asking"} onClick={() => void ask()}>
            {phase === "asking" ? "Writing a fix…" : "Suggest a fix"}
          </s-button>
        </s-box>
      )}
    </s-stack>
  );
}
