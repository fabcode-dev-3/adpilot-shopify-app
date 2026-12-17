"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ClosedTool, EmptyTool } from "@/components/campaigns/ToolSection";
import { charLength, MAX_DESCRIPTION_CHARS, MAX_HEADLINE_CHARS } from "@/lib/copy/rsa";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// Responsive search ad copy of a Google campaign that already exists on the ad
// account. Read LIVE on a click, held in state only. Editing goes in two steps —
// "Review change" shows the old and the new text side by side, and only then does
// a second press send it. The server validates again (the merchant's words are
// refused with the reason, never truncated) and the list afterwards is a fresh read.
//
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/ExistingCampaignAdCopy.tsx.
// Same state, handlers and wording. Changed only where the conversion forces it: no
// `workspaceId` prop (S3), the route is `/api/campaigns/discover/ads`; Button → `s-button`,
// Alert → `s-banner`, the raw `<textarea>`s → `s-text-area`, lists → `s-unordered-list`.

interface Ad {
  adId: string;
  adGroupId: string;
  adGroupName: string;
  status: "ENABLED" | "PAUSED";
  headlines: string[];
  descriptions: string[];
  hasPins: boolean;
}

interface Reply {
  ok?: boolean;
  error?: string;
  message?: string;
  ads?: Ad[];
  truncated?: boolean;
  note?: string;
  problems?: string[];
}

const lines = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

export function ExistingCampaignAdCopy({ campaignId }: { campaignId: string }) {
  const [ads, setAds] = useState<Ad[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [headlines, setHeadlines] = useState("");
  const [descriptions, setDescriptions] = useState("");
  const [reviewing, setReviewing] = useState(false);
  const [notice, setNotice] = useState<{ tone: "success" | "critical"; text: string } | null>(null);
  const [problems, setProblems] = useState<string[]>([]);

  async function call(payload: Record<string, unknown>): Promise<Reply | null> {
    try {
      const response = await fetch(`/api/campaigns/discover/ads`, {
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
    if (!reply.ok || !reply.ads) {
      setNotice({ tone: "critical", text: reply.error ?? "The ads could not be read." });
      return;
    }
    setAds(reply.ads);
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

  function startEdit(ad: Ad) {
    setEditing(ad.adId);
    setHeadlines(ad.headlines.join("\n"));
    setDescriptions(ad.descriptions.join("\n"));
    setReviewing(false);
    setProblems([]);
    setNotice(null);
  }

  async function submit(ad: Ad) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    setProblems([]);
    const reply = await call({
      action: "update",
      confirm: true,
      adId: ad.adId,
      headlines: lines(headlines),
      descriptions: lines(descriptions),
    });
    if (!reply) {
      setNotice({ tone: "critical", text: "Could not reach AutoAds AI. It is not known whether the change was applied — reload the list." });
    } else if (!reply.ok) {
      setNotice({ tone: "critical", text: reply.error ?? "The ad was not changed." });
      setProblems(reply.problems ?? []);
      setReviewing(false);
    } else {
      setNotice({ tone: "success", text: reply.message ?? "Updated." });
      setEditing(null);
      setReviewing(false);
      await load();
    }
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

  if (!open) return <ClosedTool title={"Ad copy"} onOpen={open_} />;

  return (
    <s-box padding="base" border="base" borderRadius="base">
      <s-stack gap="small-300">
        <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-200">
          <s-heading>Ad copy{ads ? ` (${ads.length}${truncated ? "+" : ""} ads)` : ""}</s-heading>
          <s-stack direction="inline" gap="small-200">
            <s-button
              variant="tertiary"
              disabled={busy || editing !== null}
              loading={busy && editing === null}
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
            {problems.length > 0 ? (
              <s-unordered-list>
                {problems.map((p) => (
                  <s-list-item key={p}>{p}</s-list-item>
                ))}
              </s-unordered-list>
            ) : null}
            {notice.tone === "critical" ? <AskAssistantButton /> : null}
          </s-banner>
        ) : null}

        {ads === null ? null : ads.length === 0 ? (
          <EmptyTool title="No responsive search ads">
            This campaign has no active responsive search ads to edit. Ads of other types are not shown here.
          </EmptyTool>
        ) : (
          <s-stack gap="small-300">
            {ads.map((ad) => {
              const isEditing = editing === ad.adId;
              const newH = lines(headlines);
              const newD = lines(descriptions);
              return (
                <s-box key={ad.adId} padding="small-300" border="base" borderRadius="base">
                  <s-stack gap="small-200">
                    <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-200">
                      <s-text type="strong">
                        {ad.adGroupName} · {ad.status === "PAUSED" ? "Paused" : "Enabled"}
                      </s-text>
                      {!isEditing ? (
                        ad.hasPins ? (
                          <s-text color="subdued">Has pinned assets — edit in Google Ads</s-text>
                        ) : (
                          <s-button variant="secondary" disabled={busy || editing !== null} onClick={() => startEdit(ad)}>
                            Edit copy
                          </s-button>
                        )
                      ) : null}
                    </s-stack>

                    {!isEditing ? (
                      <s-grid gridTemplateColumns="repeat(auto-fit, minmax(220px, 1fr))" gap="small-300">
                        <s-unordered-list>
                          {ad.headlines.map((h) => (
                            <s-list-item key={h}>{h}</s-list-item>
                          ))}
                        </s-unordered-list>
                        <s-unordered-list>
                          {ad.descriptions.map((d) => (
                            <s-list-item key={d}>{d}</s-list-item>
                          ))}
                        </s-unordered-list>
                      </s-grid>
                    ) : reviewing ? (
                      <s-stack gap="small-300">
                        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(220px, 1fr))" gap="small-300">
                          <s-stack gap="small-100">
                            <s-text color="subdued">Now</s-text>
                            <s-unordered-list>
                              {[...ad.headlines, ...ad.descriptions].map((t) => (
                                <s-list-item key={`o:${t}`}>{t}</s-list-item>
                              ))}
                            </s-unordered-list>
                          </s-stack>
                          <s-stack gap="small-100">
                            <s-text color="subdued">After</s-text>
                            <s-unordered-list>
                              {[...newH, ...newD].map((t) => (
                                <s-list-item key={`n:${t}`}>{t}</s-list-item>
                              ))}
                            </s-unordered-list>
                          </s-stack>
                        </s-grid>
                        <s-text tone="critical">
                          Google reviews the new text before it serves and can never restore the previous text.
                        </s-text>
                        <s-stack direction="inline" gap="small-200">
                          <s-button variant="primary" loading={busy} onClick={() => void submit(ad)}>
                            Confirm — update ad on Google Ads
                          </s-button>
                          <s-button variant="tertiary" disabled={busy} onClick={() => setReviewing(false)}>
                            Back
                          </s-button>
                        </s-stack>
                      </s-stack>
                    ) : (
                      <s-stack gap="small-200">
                        <s-text-area
                          label={`Headlines — one per line, 3 to 15, up to ${MAX_HEADLINE_CHARS} characters each`}
                          rows={6}
                          value={headlines}
                          onInput={(e) => setHeadlines(e.currentTarget.value)}
                        />
                        <s-text color="subdued">
                          {newH.length} headlines
                          {newH.some((h) => charLength(h) > MAX_HEADLINE_CHARS) ? " — one is over the limit" : ""}
                        </s-text>
                        <s-text-area
                          label={`Descriptions — one per line, 2 to 4, up to ${MAX_DESCRIPTION_CHARS} characters each`}
                          rows={4}
                          value={descriptions}
                          onInput={(e) => setDescriptions(e.currentTarget.value)}
                        />
                        <s-text color="subdued">
                          {newD.length} descriptions
                          {newD.some((d) => charLength(d) > MAX_DESCRIPTION_CHARS) ? " — one is over the limit" : ""}
                        </s-text>
                        <s-stack direction="inline" gap="small-200">
                          <s-button variant="secondary" disabled={busy} onClick={() => setReviewing(true)}>
                            Review change
                          </s-button>
                          <s-button variant="tertiary" disabled={busy} onClick={() => setEditing(null)}>
                            Cancel
                          </s-button>
                        </s-stack>
                      </s-stack>
                    )}
                  </s-stack>
                </s-box>
              );
            })}
          </s-stack>
        )}
        {truncated ? <s-text color="subdued">Only the first ads are shown; this campaign has more.</s-text> : null}
        <s-text color="subdued">
          {note ?? "Responsive search ads only, read live. Editing sends the ad back through Google's ad review."}
        </s-text>
      </s-stack>
    </s-box>
  );
}
