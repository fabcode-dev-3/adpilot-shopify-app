"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ConfirmModal } from "@/components/polaris/ConfirmModal";
import { useUnsavedChangesWarning } from "@/components/polaris/useUnsavedChangesWarning";
import { useToast } from "@/components/polaris/useToast";
import { AdGroupCopyCard, type AdGroupCopyCardProps } from "./AdGroupCopyCard";
import { missingCopyMessage } from "./messages";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/adcopy/
// AdGroupCopyWorkspace.tsx. State (`openId`, `confirming`, `run`, `runResult`), the
// "write all missing" loop, the stop control and every sentence are the SaaS's. Changed
// only where the conversion forces it: no `workspaceId` prop (S3; the generate URL is
// /api/pipelines/{pipelineId}/ad-groups/{id}/copy/generate), Card → s-section, Alert →
// s-banner, Modal → the shared `ConfirmModal` (App Bridge-hosted `s-modal`).
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// EVERY AD GROUP'S AD, ONE CARD EACH.
//
// The container owns only which card is open. Every other piece of state — the
// text, the save, the generation — belongs to the card whose ad group it is, so
// editing one group cannot touch another's: there is no shared copy state here
// to touch.
//
// ── ONE OPEN AT A TIME ──
//
// Fifteen headlines and four descriptions is a tall editor and five expanded is
// a page nobody can navigate. The first group with no copy opens by default,
// because that is the one the merchant came to write.
// ─────────────────────────────────────────────────────────────────────────────

export type AdGroupCopyRow = Omit<AdGroupCopyCardProps,
  "pipelineId" | "websiteUrl" | "campaignLandingPage" | "locked" | "open" | "onToggle"
>;

export function AdGroupCopyWorkspace({
  pipelineId,
  groups,
  websiteUrl,
  campaignLandingPage,
  locked,
}: {
  pipelineId: string;
  groups: AdGroupCopyRow[];
  websiteUrl: string | null;
  campaignLandingPage: string | null;
  locked: boolean;
}) {
  const firstUnwritten = groups.find(
    (group) => group.initialHeadlines.length === 0 || group.initialDescriptions.length === 0,
  );
  const [openId, setOpenId] = useState<string | null>(
    firstUnwritten?.adGroupId ?? groups[0]?.adGroupId ?? null,
  );

  const router = useRouter();
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const [run, setRun] = useState<{ done: number; total: number; current: string } | null>(null);
  const [runResult, setRunResult] = useState<{ wrote: number; failed: { name: string; why: string }[]; stopped: boolean } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const cancelledRef = useRef(false);
  // Leaving mid-run stops the loop (it lives in this page), so warn like unsaved work.
  useUnsavedChangesWarning(run !== null);

  const missing = groups.filter(
    (group) => group.initialHeadlines.length === 0 || group.initialDescriptions.length === 0,
  );

  // WRITE EVERY MISSING AD GROUP'S COPY, ONE AFTER ANOTHER. Each request is the
  // card's own generate route, so the same checks, the same metering and the same
  // "write nothing unless the set is complete and checked" rule apply. Groups
  // that already have copy are never touched. One failing group does not stop the
  // rest, and every failure is named at the end.
  async function writeAllMissing() {
    const targets = missing;
    if (targets.length === 0 || run) return;
    cancelledRef.current = false;
    setRunResult(null);
    let wrote = 0;
    const failed: { name: string; why: string }[] = [];
    for (let i = 0; i < targets.length; i += 1) {
      if (cancelledRef.current) break;
      const group = targets[i];
      setRun({ done: i, total: targets.length, current: group.name });
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const res = await fetch(
          `/api/pipelines/${pipelineId}/ad-groups/${group.adGroupId}/copy/generate`,
          { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal: controller.signal },
        );
        if (res.ok) wrote += 1;
        else {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          failed.push({ name: group.name, why: body?.error ?? "No copy was written." });
          // A ceiling or rate limit will refuse every remaining group too.
          if (res.status === 402 || res.status === 429) break;
        }
      } catch {
        if (cancelledRef.current) break;
        failed.push({ name: group.name, why: "The request did not complete." });
      }
    }
    abortRef.current = null;
    setRun(null);
    setRunResult({ wrote, failed, stopped: cancelledRef.current });
    toast.notify({
      tone: failed.length > 0 ? "warning" : "success",
      title: cancelledRef.current ? "Stopped writing ad copy" : "Finished writing ad copy",
      message: `${wrote} ad group${wrote === 1 ? "" : "s"} written${failed.length > 0 ? `, ${failed.length} could not be` : ""}.`,
    });
    router.refresh();
  }

  function stopRun() {
    cancelledRef.current = true;
    abortRef.current?.abort();
  }

  const written = groups.filter(
    (group) => group.initialHeadlines.length > 0 && group.initialDescriptions.length > 0,
  ).length;

  return (
    <s-section heading="Ad copy, per ad group">
      <s-stack gap="base">
        <s-query-container>
          <s-grid gridTemplateColumns="@container (inline-size > 560px) 1fr auto, 1fr" gap="small-200" alignItems="start">
            <s-text color="subdued">
              Each ad group gets its own Responsive Search Ad, written for the searches that group
              matches. Nothing here is shared between them.
            </s-text>
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-badge tone={written === groups.length && groups.length > 0 ? "success" : "neutral"}>
                {`${written} of ${groups.length} written`}
              </s-badge>
              {run ? (
                <s-button variant="secondary" onClick={stopRun}>
                  Stop
                </s-button>
              ) : missing.length > 0 && !locked ? (
                <s-button variant="secondary" onClick={() => setConfirming(true)}>
                  {missing.length === 1 ? "Write copy for 1 ad group" : `Write copy for ${missing.length} ad groups`}
                </s-button>
              ) : null}
            </s-stack>
          </s-grid>
        </s-query-container>

        {run ? (
          <s-banner tone="info" heading={`Writing ad copy — ${run.done + 1} of ${run.total}`}>
            <s-paragraph>
              Now writing <s-text type="strong">{run.current}</s-text>. Each ad group takes about a
              minute or two. Keep this page open; ad groups already written are saved as they finish.
            </s-paragraph>
          </s-banner>
        ) : null}
        {runResult ? (
          <s-banner
            tone={runResult.failed.length > 0 ? "warning" : "success"}
            heading={runResult.stopped ? "Stopped" : "Finished writing"}
          >
            <s-paragraph>{`${runResult.wrote} ad group${runResult.wrote === 1 ? "" : "s"} written.`}</s-paragraph>
            {runResult.failed.length > 0 ? (
              <s-unordered-list>
                {runResult.failed.map((f) => (
                  <s-list-item key={f.name}>
                    <s-text type="strong">{f.name}:</s-text> {f.why}
                  </s-list-item>
                ))}
              </s-unordered-list>
            ) : null}
            {runResult.failed.length > 0 ? <AskAssistantButton /> : null}
          </s-banner>
        ) : null}
        {groups.length === 0 ? (
          <s-banner tone="warning" heading="This campaign has no ad groups yet">
            <s-paragraph>
              Ad copy is written per ad group, so there is nothing to write until the keywords are
              grouped. Open the keywords step and analyze them — the classifier names the groups.
            </s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {written < groups.length && groups.length > 0 ? (
          // ONE EXPRESSION, NOT PROSE INTERLEAVED WITH EXPRESSIONS. Built as a
          // single string because the interleaved version rendered
          // "still haveno ad copy" in the browser — JSX dropped the space
          // between an expression and the text following it.
          <s-banner tone="info">
            <s-paragraph>{missingCopyMessage(groups.length - written)}</s-paragraph>
          </s-banner>
        ) : null}

        {groups.map((group) => (
          <AdGroupCopyCard
            key={group.adGroupId}
            {...group}
            pipelineId={pipelineId}
            websiteUrl={websiteUrl}
            campaignLandingPage={campaignLandingPage}
            locked={locked}
            open={openId === group.adGroupId}
            onToggle={() => setOpenId(openId === group.adGroupId ? null : group.adGroupId)}
          />
        ))}
      </s-stack>
      <ConfirmModal
        open={confirming}
        onClose={() => setConfirming(false)}
        heading={`Write copy for ${missing.length} ad group${missing.length === 1 ? "" : "s"}?`}
        confirmLabel="Write copy"
        onConfirm={() => {
          setConfirming(false);
          void writeAllMissing();
        }}
      >
        <s-stack gap="small-200">
          <s-paragraph>
            AutoAds AI writes each ad group&rsquo;s headlines and descriptions from your website and that
            group&rsquo;s keywords. Ad groups that already have copy are not touched.
          </s-paragraph>
          <s-paragraph color="subdued">
            This uses your AI allowance, one request per ad group, and takes about a minute or two each.
            Keep this page open until it finishes.
          </s-paragraph>
        </s-stack>
      </ConfirmModal>
    </s-section>
  );
}
