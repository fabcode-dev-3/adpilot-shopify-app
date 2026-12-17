"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ClosedTool, EmptyTool } from "@/components/campaigns/ToolSection";
import { describeNegativeMatchType } from "@/lib/keywords/negatives";
import type { KeywordMatchType } from "@/lib/domain/vocabulary";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// Campaign-level negative keywords for a Google campaign that already exists on
// the ad account. The list is read LIVE on a click and held in this component's
// state only. Every change takes TWO presses; the server re-checks everything
// (including that a negative would not switch off the campaign's own keywords)
// and the list shown after a change is a fresh read, never a guess.
//
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/ExistingCampaignNegatives.tsx.
// Same state, handlers and wording. Changed only where the conversion forces it: no
// `workspaceId` prop (S3), the route is `/api/campaigns/discover/negatives`; Button →
// `s-button`, Alert → `s-banner`, checkbox → `s-checkbox`, `<textarea>` → `s-text-area`,
// `<select>` → `s-select`.

interface Negative {
  criterionId: string;
  text: string;
  matchType: KeywordMatchType;
}

interface Refusal {
  text: string;
  matchType: string;
  rejection: string;
  message: string;
  examples: string[];
}

interface Reply {
  ok?: boolean;
  error?: string;
  message?: string;
  negatives?: Negative[];
  truncated?: boolean;
  note?: string;
  rejected?: Refusal[];
}

const MATCH_LABEL: Record<KeywordMatchType, string> = { broad: "Broad", phrase: "Phrase", exact: "Exact" };
const MAX_ADD = 20;

export function ExistingCampaignNegatives({ campaignId }: { campaignId: string }) {
  const [list, setList] = useState<Negative[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const [matchType, setMatchType] = useState<KeywordMatchType>("phrase");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState<"add" | "remove" | null>(null);
  const [notice, setNotice] = useState<{ tone: "success" | "critical"; text: string } | null>(null);
  const [refused, setRefused] = useState<Refusal[]>([]);

  const items = draft
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  async function call(payload: Record<string, unknown>): Promise<Reply | null> {
    try {
      const response = await fetch(`/api/campaigns/discover/negatives`, {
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

  async function load(): Promise<boolean> {
    const reply = await call({ action: "list" });
    if (!reply) {
      setNotice({ tone: "critical", text: "Could not reach AutoAds AI. Nothing was changed." });
      return false;
    }
    if (!reply.ok || !reply.negatives) {
      setNotice({ tone: "critical", text: reply.error ?? "The negative keywords could not be read." });
      return false;
    }
    setList(reply.negatives);
    setTruncated(Boolean(reply.truncated));
    setNote(reply.note ?? null);
    setSelected(new Set());
    return true;
  }

  async function open_() {
    setOpen(true);
    if (busy) return;
    setBusy(true);
    setNotice(null);
    await load();
    setBusy(false);
  }

  async function add() {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    setRefused([]);
    const reply = await call({
      action: "add",
      confirm: true,
      items: items.map((text) => ({ text, matchType })),
    });
    if (!reply) {
      setNotice({ tone: "critical", text: "Could not reach AutoAds AI. It is not known whether the change was applied — reload the list." });
    } else if (!reply.ok) {
      setNotice({ tone: "critical", text: reply.error ?? "Nothing was added." });
      setRefused(reply.rejected ?? []);
    } else {
      setDraft("");
      setNotice({ tone: "success", text: reply.message ?? "Added." });
      await load();
    }
    setConfirming(null);
    setBusy(false);
  }

  async function remove() {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    const reply = await call({ action: "remove", confirm: true, criterionIds: [...selected] });
    if (!reply) {
      setNotice({ tone: "critical", text: "Could not reach AutoAds AI. It is not known whether the change was applied — reload the list." });
    } else if (!reply.ok) {
      setNotice({ tone: "critical", text: reply.error ?? "Nothing was removed." });
    } else {
      setNotice({ tone: "success", text: reply.message ?? "Removed." });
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

  if (!open) return <ClosedTool title={"Negative keywords"} onOpen={open_} />;

  return (
    <s-box padding="base" border="base" borderRadius="base">
      <s-stack gap="small-300">
        <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-200">
          <s-heading>Negative keywords{list ? ` (${list.length}${truncated ? "+" : ""})` : ""}</s-heading>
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
              <s-box key={`${r.text}:${r.matchType}`} padding="small-300" border="base" borderRadius="base">
                <s-stack gap="small-100">
                  <s-paragraph>
                    <s-text type="strong">“{r.text}”</s-text> — {r.message}
                  </s-paragraph>
                  {r.examples.length > 0 ? <s-text color="subdued">e.g. {r.examples.join(" · ")}</s-text> : null}
                </s-stack>
              </s-box>
            ))}
          </s-stack>
        ) : null}

        {list === null ? null : list.length === 0 ? (
          <EmptyTool title="No campaign-level negative keywords">
            Nothing is blocked at campaign level. Negatives on a shared list or on an ad group are not shown here.
          </EmptyTool>
        ) : (
          <s-box border="base" borderRadius="base" padding="small-300">
            <s-stack gap="small-200">
              {list.map((n, index) => (
                <s-stack key={n.criterionId} gap="small-200">
                  {index > 0 ? <s-divider /> : null}
                  <s-grid gridTemplateColumns="auto minmax(0, 1fr) auto" gap="small-300" alignItems="center">
                    <s-checkbox
                      accessibilityLabel={`Select ${n.text}`}
                      checked={selected.has(n.criterionId)}
                      disabled={busy || confirming === "add"}
                      onChange={() => toggle(n.criterionId)}
                    />
                    <s-text>{n.text}</s-text>
                    <s-text color="subdued">{MATCH_LABEL[n.matchType]}</s-text>
                  </s-grid>
                </s-stack>
              ))}
            </s-stack>
          </s-box>
        )}
        {truncated ? <s-text color="subdued">Only the first negatives are shown; this campaign has more.</s-text> : null}

        {selected.size > 0 ? (
          <s-stack direction="inline" gap="small-200" alignItems="center">
            {confirming === "remove" ? (
              <>
                <s-button variant="primary" tone="critical" loading={busy} onClick={() => void remove()}>
                  Confirm — remove {selected.size} from Google Ads
                </s-button>
                <s-button variant="tertiary" disabled={busy} onClick={() => setConfirming(null)}>
                  Cancel
                </s-button>
              </>
            ) : (
              <s-button
                variant="secondary"
                disabled={busy || confirming !== null}
                onClick={() => setConfirming("remove")}
              >
                Remove selected ({selected.size})
              </s-button>
            )}
          </s-stack>
        ) : null}

        <s-stack gap="small-200">
          <s-text-area
            label={`Add negative keywords — one per line, up to ${MAX_ADD}`}
            rows={3}
            value={draft}
            disabled={busy || confirming !== null}
            onInput={(e) => setDraft(e.currentTarget.value)}
          />
          <s-grid gridTemplateColumns="minmax(0, 10rem) auto auto" gap="small-200" alignItems="end">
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
                <s-button variant="primary" loading={busy} onClick={() => void add()}>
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
                  disabled={busy || confirming !== null || items.length === 0 || items.length > MAX_ADD}
                  onClick={() => setConfirming("add")}
                >
                  Add negatives
                </s-button>
                <s-text />
              </>
            )}
          </s-grid>
          <s-text color="subdued">{describeNegativeMatchType(matchType)}</s-text>
          {items.length > MAX_ADD ? <s-text tone="critical">Add at most {MAX_ADD} at a time.</s-text> : null}
        </s-stack>

        <s-text color="subdued">
          {note ??
            "Campaign-level negatives only, read live. AutoAds AI refuses a negative that would switch off one of this campaign's own keywords."}
        </s-text>
      </s-stack>
    </s-box>
  );
}
