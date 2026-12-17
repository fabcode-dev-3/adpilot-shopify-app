"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ClosedTool, EmptyTool } from "@/components/campaigns/ToolSection";
import type { KeywordMatchType } from "@/lib/domain/vocabulary";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// Keywords of a Google campaign that already exists on the ad account. Read LIVE
// on a click, held in state only. Every change takes TWO presses; the server
// re-checks everything, and the list shown after a change is a fresh read.
//
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/ExistingCampaignKeywords.tsx.
// Same state, handlers and wording. Changed only where the conversion forces it: no
// `workspaceId` prop (S3), the route is `/api/campaigns/discover/keywords`; Button →
// `s-button`, Alert → `s-banner`, checkbox → `s-checkbox`, `<textarea>` → `s-text-area`,
// `<select>` → `s-select`.

interface Keyword {
  criterionId: string;
  adGroupId: string;
  adGroupName: string;
  text: string;
  matchType: KeywordMatchType;
  status: "ENABLED" | "PAUSED";
}

interface Refusal {
  text: string;
  matchType: string;
  reason: string;
  message: string;
}

interface Reply {
  ok?: boolean;
  error?: string;
  message?: string;
  keywords?: Keyword[];
  truncated?: boolean;
  note?: string;
  rejected?: Refusal[];
}

type Change = "pause" | "enable" | "remove" | "add";

const MATCH_LABEL: Record<KeywordMatchType, string> = { broad: "Broad", phrase: "Phrase", exact: "Exact" };
const MAX = 20;

export function ExistingCampaignKeywords({ campaignId }: { campaignId: string }) {
  const [list, setList] = useState<Keyword[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState<Change | null>(null);
  const [draft, setDraft] = useState("");
  const [matchType, setMatchType] = useState<KeywordMatchType>("phrase");
  const [adGroupId, setAdGroupId] = useState("");
  const [notice, setNotice] = useState<{ tone: "success" | "critical"; text: string } | null>(null);
  const [refused, setRefused] = useState<Refusal[]>([]);

  const items = draft
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const adGroups = [...new Map((list ?? []).map((k) => [k.adGroupId, k.adGroupName])).entries()];
  const chosen = (list ?? []).filter((k) => selected.has(k.criterionId));

  async function call(payload: Record<string, unknown>): Promise<Reply | null> {
    try {
      const response = await fetch(`/api/campaigns/discover/keywords`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ platform: "google", campaignId, ...payload }),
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
    if (!reply.ok || !reply.keywords) {
      setNotice({ tone: "critical", text: reply.error ?? "The keywords could not be read." });
      return;
    }
    setList(reply.keywords);
    setTruncated(Boolean(reply.truncated));
    setNote(reply.note ?? null);
    setSelected(new Set());
    setAdGroupId((current) => current || reply.keywords?.[0]?.adGroupId || "");
  }

  async function open_() {
    setOpen(true);
    if (busy) return;
    setBusy(true);
    setNotice(null);
    await load();
    setBusy(false);
  }

  async function run(change: Change) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    setRefused([]);
    const payload =
      change === "add"
        ? { action: "add", confirm: true, items: items.map((text) => ({ adGroupId, text, matchType })) }
        : { action: change, confirm: true, criterionIds: [...selected] };
    const reply = await call(payload);
    if (!reply) {
      setNotice({ tone: "critical", text: "Could not reach AutoAds AI. It is not known whether the change was applied — reload the list." });
    } else if (!reply.ok) {
      setNotice({ tone: "critical", text: reply.error ?? "Nothing was changed." });
      setRefused(reply.rejected ?? []);
    } else {
      if (change === "add") setDraft("");
      setNotice({ tone: "success", text: reply.message ?? "Done." });
      await load();
    }
    setConfirming(null);
    setBusy(false);
  }

  function toggle(id: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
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

  if (!open) return <ClosedTool title={"Keywords"} onOpen={open_} />;

  const actions: { change: Exclude<Change, "add">; label: string; confirm: string; danger?: boolean }[] = [
    { change: "pause", label: "Pause", confirm: "Confirm — pause" },
    { change: "enable", label: "Enable", confirm: "Confirm — enable" },
    { change: "remove", label: "Remove", confirm: "Confirm — remove permanently", danger: true },
  ];

  return (
    <s-box padding="base" border="base" borderRadius="base">
      <s-stack gap="small-300">
        <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-200">
          <s-heading>Keywords{list ? ` (${list.length}${truncated ? "+" : ""})` : ""}</s-heading>
          <s-stack direction="inline" gap="small-200">
            <s-button
              variant="tertiary"
              disabled={busy || confirming !== null}
              loading={busy && confirming === null}
              onClick={() => void open_()}
            >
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

        {refused.length > 0 ? (
          <s-stack gap="small-200">
            {refused.map((r) => (
              <s-box key={`${r.text}:${r.matchType}:${r.reason}`} padding="small-300" border="base" borderRadius="base">
                <s-paragraph>
                  <s-text type="strong">“{r.text}”</s-text> — {r.message}
                </s-paragraph>
              </s-box>
            ))}
          </s-stack>
        ) : null}

        {list === null ? null : list.length === 0 ? (
          <EmptyTool title="No keywords">
            This campaign has no keywords yet. Keywords you add to an ad group will appear here.
          </EmptyTool>
        ) : (
          <s-box border="base" borderRadius="base" padding="small-300">
            <s-stack gap="small-200">
              {list.map((k, index) => (
                <s-stack key={k.criterionId} gap="small-200">
                  {index > 0 ? <s-divider /> : null}
                  <s-grid gridTemplateColumns="auto minmax(0, 1fr) auto auto auto" gap="small-300" alignItems="center">
                    <s-checkbox
                      accessibilityLabel={`Select ${k.text}`}
                      checked={selected.has(k.criterionId)}
                      disabled={busy || confirming !== null}
                      onChange={() => toggle(k.criterionId)}
                    />
                    <s-text>{k.text}</s-text>
                    <s-text color="subdued">{MATCH_LABEL[k.matchType]}</s-text>
                    <s-text color="subdued">{k.adGroupName}</s-text>
                    <s-text color="subdued">{k.status === "PAUSED" ? "Paused" : "Enabled"}</s-text>
                  </s-grid>
                </s-stack>
              ))}
            </s-stack>
          </s-box>
        )}
        {truncated ? <s-text color="subdued">Only the first keywords are shown; this campaign has more.</s-text> : null}

        {chosen.length > 0 ? (
          <s-stack direction="inline" gap="small-200" alignItems="center">
            {actions.map(({ change, label, confirm, danger }) =>
              confirming === change ? (
                <s-stack key={change} direction="inline" gap="small-200">
                  <s-button
                    variant="primary"
                    tone={danger ? "critical" : undefined}
                    loading={busy}
                    onClick={() => void run(change)}
                  >
                    {confirm} {chosen.length}
                  </s-button>
                  <s-button variant="tertiary" disabled={busy} onClick={() => setConfirming(null)}>
                    Cancel
                  </s-button>
                </s-stack>
              ) : confirming === null ? (
                <s-button key={change} variant="secondary" disabled={busy} onClick={() => setConfirming(change)}>
                  {label} selected ({chosen.length})
                </s-button>
              ) : null,
            )}
          </s-stack>
        ) : null}
        {confirming === "remove" ? (
          <s-text tone="critical">
            Removing is permanent — Google cannot restore a removed keyword. Pause it instead to keep it.
          </s-text>
        ) : null}

        {adGroups.length > 0 ? (
          <s-stack gap="small-200">
            <s-text-area
              label={`Add keywords — one per line, up to ${MAX}`}
              rows={3}
              value={draft}
              disabled={busy || confirming !== null}
              onInput={(e) => setDraft(e.currentTarget.value)}
            />
            <s-grid gridTemplateColumns="minmax(0, 14rem) minmax(0, 10rem) auto auto" gap="small-200" alignItems="end">
              <s-select
                label="Ad group"
                value={adGroupId}
                disabled={busy || confirming !== null}
                onChange={(e) => setAdGroupId(e.currentTarget.value)}
              >
                {adGroups.map(([id, name]) => (
                  <s-option key={id} value={id}>
                    {name}
                  </s-option>
                ))}
              </s-select>
              <s-select
                label="Match type"
                value={matchType}
                disabled={busy || confirming !== null}
                onChange={(e) => setMatchType(e.currentTarget.value as KeywordMatchType)}
              >
                {(Object.keys(MATCH_LABEL) as KeywordMatchType[]).map((m) => (
                  <s-option key={m} value={m}>
                    {MATCH_LABEL[m]}
                  </s-option>
                ))}
              </s-select>
              {confirming === "add" ? (
                <>
                  <s-button variant="primary" loading={busy} onClick={() => void run("add")}>
                    Confirm — add {items.length} to Google Ads
                  </s-button>
                  <s-button variant="tertiary" disabled={busy} onClick={() => setConfirming(null)}>
                    Cancel
                  </s-button>
                </>
              ) : (
                <>
                  <s-button
                    variant="secondary"
                    disabled={busy || confirming !== null || items.length === 0 || items.length > MAX || !adGroupId}
                    onClick={() => setConfirming("add")}
                  >
                    Add keywords
                  </s-button>
                  <s-text />
                </>
              )}
            </s-grid>
            {items.length > MAX ? <s-text tone="critical">Add at most {MAX} at a time.</s-text> : null}
          </s-stack>
        ) : null}

        <s-text color="subdued">
          {note ?? "Read live. New keywords can only go into an ad group that already has keywords on this campaign."}
        </s-text>
      </s-stack>
    </s-box>
  );
}
