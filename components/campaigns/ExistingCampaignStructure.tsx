"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ClosedTool, EmptyTool } from "@/components/campaigns/ToolSection";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// Ad groups (Google) / ad sets (Meta) of an existing campaign: see each one's
// status and pause or enable it. Read LIVE on a click, held in state only. A
// change takes two presses; the list shown afterwards is a fresh read.
//
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/ExistingCampaignStructure.tsx.
// Same state, handlers and wording. Changed only where the conversion forces it: no
// `workspaceId` prop (S3), the route is `/api/campaigns/discover/structure`; Button →
// `s-button`, Badge → `s-badge`, Alert → `s-banner`, the list → `s-stack` rows.

type Platform = "google" | "meta";

interface Item {
  id: string;
  name: string;
  status: string;
}

interface Reply {
  ok?: boolean;
  error?: string;
  message?: string;
  adGroups?: Item[];
  adSets?: Item[];
  truncated?: boolean;
  note?: string;
}

const NOUN: Record<Platform, string> = { google: "ad group", meta: "ad set" };
const isLive = (s: string) => s === "ENABLED" || s === "ACTIVE";
const isPaused = (s: string) => s === "PAUSED";

export function ExistingCampaignStructure({ platform, campaignId }: { platform: Platform; campaignId: string }) {
  const noun = NOUN[platform];
  const [items, setItems] = useState<Item[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<{ id: string; action: "pause" | "enable" } | null>(null);
  const [notice, setNotice] = useState<{ tone: "success" | "critical"; text: string } | null>(null);

  async function call(payload: Record<string, unknown>): Promise<Reply | null> {
    try {
      const response = await fetch(`/api/campaigns/discover/structure`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ platform, campaignId, ...payload }),
      });
      const body = (await response.json().catch(() => null)) as Reply | null;
      return { ...(body ?? {}), ok: response.ok && body?.ok !== false, error: body?.error };
    } catch {
      return null;
    }
  }

  async function load(): Promise<void> {
    const reply = await call({ action: "list" });
    if (!reply) {
      setNotice({ tone: "critical", text: "Could not reach AutoAds AI. Nothing was changed." });
      return;
    }
    const list = reply.adGroups ?? reply.adSets;
    if (!reply.ok || !list) {
      setNotice({ tone: "critical", text: reply.error ?? `The ${noun}s could not be read.` });
      return;
    }
    setItems(list);
    setTruncated(Boolean(reply.truncated));
    setNote(reply.note ?? null);
  }

  async function open_() {
    setOpen(true);
    if (busy) return;
    setBusy(true);
    setNotice(null);
    await load();
    setBusy(false);
  }

  async function submit(item: Item, action: "pause" | "enable") {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    const reply = await call({ action, objectId: item.id, confirm: true });
    if (!reply) {
      setNotice({ tone: "critical", text: "Could not reach AutoAds AI. It is not known whether the change was applied — reload the list." });
    } else if (!reply.ok) {
      setNotice({ tone: "critical", text: reply.error ?? `The ${noun} was not changed.` });
    } else {
      setNotice({ tone: "success", text: reply.message ?? "Updated." });
      await load();
    }
    setConfirming(null);
    setBusy(false);
  }

  // Loads once when the page opens; "Hide" folds it away and "Show" re-reads.
  // The first read is an effect EVENT (React 19.2), so it always calls the current handler
  // without making the effect re-run; the ref still stops the dev double-invoke.
  const openOnMount = useEffectEvent(() => open_());
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      await openOnMount();
    })();
  }, []);

  const title = platform === "google" ? "Ad groups" : "Ad sets";
  if (!open) return <ClosedTool title={title} onOpen={open_} />;

  return (
    <s-box padding="base" border="base" borderRadius="base">
      <s-stack gap="small-300">
        <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-200">
          <s-heading>
            {title}
            {items ? ` (${items.length}${truncated ? "+" : ""})` : ""}
          </s-heading>
          <s-stack direction="inline" gap="small-200">
            <s-button variant="tertiary" disabled={busy} loading={busy && confirming === null} onClick={() => void open_()}>
              Reload
            </s-button>
            <s-button variant="tertiary" disabled={busy} onClick={() => setOpen(false)}>
              Hide
            </s-button>
          </s-stack>
        </s-stack>

        {notice ? (
          <s-banner tone={notice.tone} heading={notice.tone === "success" ? "Applied" : "Not applied"}>
            <s-paragraph>{notice.text}</s-paragraph>
            {notice.tone === "critical" ? <AskAssistantButton /> : null}
          </s-banner>
        ) : null}

        {items === null ? null : items.length === 0 ? (
          <EmptyTool title={`No ${noun}s`}>This campaign has no {noun}s that are active or paused.</EmptyTool>
        ) : (
          <s-stack gap="small-200">
            {items.map((item, index) => {
              const pending = confirming?.id === item.id ? confirming.action : null;
              return (
                <s-stack key={item.id} gap="small-200">
                  {index > 0 ? <s-divider /> : null}
                  <s-grid gridTemplateColumns="minmax(0, 1fr) auto auto" gap="small-300" alignItems="center">
                    <s-text type="strong">{item.name}</s-text>
                    <s-badge tone={isLive(item.status) ? "success" : "neutral"}>
                      {item.status.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase())}
                    </s-badge>
                    {pending ? (
                      <s-stack direction="inline" gap="small-200">
                        <s-button variant="primary" loading={busy} onClick={() => void submit(item, pending)}>
                          Confirm — {pending === "pause" ? "pause" : "resume"} this {noun}
                        </s-button>
                        <s-button variant="tertiary" disabled={busy} onClick={() => setConfirming(null)}>
                          Cancel
                        </s-button>
                      </s-stack>
                    ) : isLive(item.status) ? (
                      <s-button
                        variant="secondary"
                        disabled={busy || confirming !== null}
                        onClick={() => setConfirming({ id: item.id, action: "pause" })}
                      >
                        Pause
                      </s-button>
                    ) : isPaused(item.status) ? (
                      <s-button
                        variant="secondary"
                        disabled={busy || confirming !== null}
                        onClick={() => setConfirming({ id: item.id, action: "enable" })}
                      >
                        {platform === "google" ? "Enable" : "Resume"}
                      </s-button>
                    ) : (
                      <s-text />
                    )}
                  </s-grid>
                </s-stack>
              );
            })}
          </s-stack>
        )}
        {truncated ? <s-text color="subdued">Only the first {noun}s are shown; this campaign has more.</s-text> : null}
        <s-text color="subdued">{note ?? `Status only. Changing an ${noun} does not change the campaign's own status.`}</s-text>
      </s-stack>
    </s-box>
  );
}
