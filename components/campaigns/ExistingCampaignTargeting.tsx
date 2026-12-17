"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ClosedTool, EmptyTool } from "@/components/campaigns/ToolSection";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// Ad-set targeting (age, gender, countries) of a Meta campaign that already
// exists on the ad account. Read LIVE on a click, held in state only. A change
// takes two steps — "Review change" shows now vs after, and only then does a
// second press send it. Everything else the ad set targets (interests, custom
// audiences, exclusions) is carried through unchanged and listed.
//
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/ExistingCampaignTargeting.tsx.
// Same state, handlers and wording. Changed only where the conversion forces it: no
// `workspaceId` prop (S3), the route is `/api/campaigns/discover/targeting`; Button →
// `s-button`, Alert → `s-banner`, the raw inputs → `s-number-field` / `s-select` /
// `s-text-field`.

type Gender = "all" | "male" | "female";

interface AdSet {
  id: string;
  name: string;
  status: string;
  effectiveStatus: string | null;
  ageMin: number;
  ageMax: number;
  gender: Gender;
  countries: string[] | null;
  geoEditable: boolean;
  geoNote: string | null;
  advantageAudience: boolean;
  alsoTargeted: string[];
}

interface Reply {
  ok?: boolean;
  error?: string;
  message?: string;
  adSets?: AdSet[];
  truncated?: boolean;
  note?: string;
}

const GENDER_LABEL: Record<Gender, string> = { all: "All genders", male: "Men", female: "Women" };
const describe = (a: { ageMin: number; ageMax: number; gender: Gender; countries: string[] | null }) =>
  `Ages ${a.ageMin}–${a.ageMax}${a.ageMax >= 65 ? "+" : ""} · ${GENDER_LABEL[a.gender]} · ${a.countries?.join(", ") ?? "countries not editable"}`;

export function ExistingCampaignTargeting({ campaignId }: { campaignId: string }) {
  const [adSets, setAdSets] = useState<AdSet[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [ageMin, setAgeMin] = useState("");
  const [ageMax, setAgeMax] = useState("");
  const [gender, setGender] = useState<Gender>("all");
  const [countries, setCountries] = useState("");
  const [reviewing, setReviewing] = useState(false);
  const [notice, setNotice] = useState<{ tone: "success" | "critical"; text: string } | null>(null);

  async function call(payload: Record<string, unknown>): Promise<Reply | null> {
    try {
      const response = await fetch(`/api/campaigns/discover/targeting`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ platform: "meta", campaignId, ...payload }),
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
    if (!reply.ok || !reply.adSets) {
      setNotice({ tone: "critical", text: reply.error ?? "The ad sets could not be read." });
      return;
    }
    setAdSets(reply.adSets);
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

  function startEdit(a: AdSet) {
    setEditing(a.id);
    setAgeMin(String(a.ageMin));
    setAgeMax(String(a.ageMax));
    setGender(a.gender);
    setCountries(a.countries?.join(", ") ?? "");
    setReviewing(false);
    setNotice(null);
  }

  const parsedCountries = countries.split(/[\s,]+/).map((c) => c.trim().toUpperCase()).filter(Boolean);

  function proposed(a: AdSet) {
    return {
      ageMin: Number(ageMin),
      ageMax: Number(ageMax),
      gender,
      countries: a.geoEditable ? parsedCountries : a.countries,
    };
  }

  async function submit(a: AdSet) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    const p = proposed(a);
    const reply = await call({
      action: "update",
      confirm: true,
      adSetId: a.id,
      ageMin: p.ageMin,
      ageMax: p.ageMax,
      gender: p.gender,
      ...(a.geoEditable ? { countries: p.countries } : {}),
    });
    if (!reply) {
      setNotice({ tone: "critical", text: "Could not reach AutoAds AI. It is not known whether the change was applied — reload the list." });
    } else if (!reply.ok) {
      setNotice({ tone: "critical", text: reply.error ?? "The targeting was not changed." });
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

  if (!open) return <ClosedTool title={"Ad-set targeting"} onOpen={open_} />;

  return (
    <s-box padding="base" border="base" borderRadius="base">
      <s-stack gap="small-300">
        <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-200">
          <s-heading>Ad-set targeting{adSets ? ` (${adSets.length}${truncated ? "+" : ""})` : ""}</s-heading>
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
            {notice.tone === "critical" ? <AskAssistantButton /> : null}
          </s-banner>
        ) : null}

        {adSets === null ? null : adSets.length === 0 ? (
          <EmptyTool title="No editable ad sets">This campaign has no active or paused ad sets to edit.</EmptyTool>
        ) : (
          <s-stack gap="small-300">
            {adSets.map((a) => {
              const isEditing = editing === a.id;
              return (
                <s-box key={a.id} padding="small-300" border="base" borderRadius="base">
                  <s-stack gap="small-200">
                    <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-200">
                      <s-text type="strong">
                        {a.name} · {a.status === "PAUSED" ? "Paused" : a.status === "ACTIVE" ? "Active" : a.status}
                      </s-text>
                      {!isEditing ? (
                        <s-button variant="secondary" disabled={busy || editing !== null} onClick={() => startEdit(a)}>
                          Edit targeting
                        </s-button>
                      ) : null}
                    </s-stack>
                    <s-text color="subdued">{describe(a)}</s-text>
                    {a.alsoTargeted.length > 0 ? (
                      <s-text color="subdued">
                        Also targeted by: {a.alsoTargeted.map((k) => k.replace(/_/g, " ")).join(", ")} — unchanged by any
                        edit here.
                      </s-text>
                    ) : null}
                    {a.advantageAudience ? (
                      <s-text color="subdued">Advantage+ audience is on, so Meta may show this ad beyond these limits.</s-text>
                    ) : null}

                    {isEditing && reviewing ? (
                      <s-stack gap="small-300">
                        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(220px, 1fr))" gap="small-300">
                          <s-stack gap="small-100">
                            <s-text color="subdued">Now</s-text>
                            <s-text>{describe(a)}</s-text>
                          </s-stack>
                          <s-stack gap="small-100">
                            <s-text color="subdued">After</s-text>
                            <s-text>{describe(proposed(a))}</s-text>
                          </s-stack>
                        </s-grid>
                        <s-text tone="critical">
                          This changes who sees a live ad. Meta may send the ad set back into its learning phase.
                        </s-text>
                        <s-stack direction="inline" gap="small-200">
                          <s-button variant="primary" loading={busy} onClick={() => void submit(a)}>
                            Confirm — update targeting on Meta
                          </s-button>
                          <s-button variant="tertiary" disabled={busy} onClick={() => setReviewing(false)}>
                            Back
                          </s-button>
                        </s-stack>
                      </s-stack>
                    ) : isEditing ? (
                      <s-stack gap="small-200">
                        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(10rem, 14rem))" gap="small-300" alignItems="end">
                          <s-number-field
                            label="Youngest age"
                            min={13}
                            max={65}
                            value={ageMin}
                            onInput={(e) => setAgeMin(e.currentTarget.value)}
                          />
                          <s-number-field
                            label="Oldest age (65 = 65+)"
                            min={13}
                            max={65}
                            value={ageMax}
                            onInput={(e) => setAgeMax(e.currentTarget.value)}
                          />
                          <s-select label="Gender" value={gender} onChange={(e) => setGender(e.currentTarget.value as Gender)}>
                            {(Object.keys(GENDER_LABEL) as Gender[]).map((g) => (
                              <s-option key={g} value={g}>
                                {GENDER_LABEL[g]}
                              </s-option>
                            ))}
                          </s-select>
                        </s-grid>
                        {a.geoEditable ? (
                          <s-text-field
                            label="Countries — two-letter codes, e.g. GB, US"
                            value={countries}
                            onInput={(e) => setCountries(e.currentTarget.value)}
                          />
                        ) : (
                          <s-text color="subdued">{a.geoNote}</s-text>
                        )}
                        <s-stack direction="inline" gap="small-200">
                          <s-button variant="secondary" disabled={busy} onClick={() => setReviewing(true)}>
                            Review change
                          </s-button>
                          <s-button variant="tertiary" disabled={busy} onClick={() => setEditing(null)}>
                            Cancel
                          </s-button>
                        </s-stack>
                      </s-stack>
                    ) : null}
                  </s-stack>
                </s-box>
              );
            })}
          </s-stack>
        )}
        {truncated ? <s-text color="subdued">Only the first ad sets are shown; this campaign has more.</s-text> : null}
        <s-text color="subdued">
          {note ?? "Age, gender and countries only, read live. Other targeting is carried through unchanged."}
        </s-text>
      </s-stack>
    </s-box>
  );
}
