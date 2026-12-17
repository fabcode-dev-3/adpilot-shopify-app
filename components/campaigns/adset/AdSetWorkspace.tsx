"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useUnsavedChangesWarning } from "@/components/polaris/useUnsavedChangesWarning";
import { useToast } from "@/components/polaris/useToast";
import { SearchableSelect } from "@/components/polaris/SearchableSelect";
import { GlossaryTip } from "@/components/polaris/GlossaryTip";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import {
  META_DEVICE_PLATFORMS,
  META_PUBLISHER_PLATFORMS,
  positionsForPlatform,
  positionsFieldFor,
  type MetaPlacementSpec,
} from "@/lib/meta-ads/placements";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 8) from ../adpilot-saas/components/campaigns/adset/AdSetWorkspace.tsx.
// Same exports (`AdSetWorkspace`, `AdSetView`, `MarketOption`), same props minus `workspaceId`
// (S3: it only built URLs). Every piece of state, every handler, the request bodies, the
// two-press suggestion rule and every sentence are the SaaS's. Changed only where the
// conversion forces it:
//   · URLs: the routes are `/api/meta-pipelines/{id}/ad-set` (+ `/suggest`) and a clean save
//     goes to `/app/meta-pipelines/{id}/ad`.
//   · Markup: Card → `s-section`; Alert → `s-banner` (the save error → `ProblemBanner` with
//     the server's message); Combobox → `SearchableSelect`; the market pills with an × button
//     → removable `s-clickable-chip`s (`s-chip` once launched); TextInput type=number →
//     `s-number-field`; Select → `s-select`; Toggle → `s-switch` (disabled once launched,
//     where the SaaS hid it — the summary card reports the stored value either way);
//     the two placement-mode cards → `s-clickable` boxes with a "Selected" badge; checkbox
//     rows → `s-checkbox`; TextInput type=date → `s-date-field` (same `YYYY-MM-DD` value);
//     InfoTip → `GlossaryTip`; the delivery badges → `s-badge`; `<dl>` rows → `s-stack`s.
//
// THE AD SET EDITOR — audience, placements and schedule.
//
// ── IT DECIDES NOTHING ──
//
// Every problem and every warning on screen is the server's, from
// `validateAdSetPlan`, re-fetched after each save. This component does not
// re-derive whether an ad set is sendable, does not re-check an age range and
// does not decide which placements are coherent — a second implementation here
// would disagree with the launch eventually, and the merchant would be reading
// the one that is not the gate.
//
// It does two local checks and they are the two that are not judgements: the
// date inputs are date fields so a malformed string cannot be typed, and Save
// is disabled while a save is in flight.
//
// ── THE SUGGESTION IS NEVER APPLIED WITHOUT A PRESS ──
//
// `Suggest` puts a proposal on screen with its reasons and its basis line. It
// changes NO form state. `Apply` writes the three suggested fields into the
// form, still unsaved, so the merchant sees exactly what they are about to
// store and can change it before saving — and Save is the same PUT their own
// edits go through. Two deliberate acts between the model and the ad set.
//
// A proposal the server marked not applicable is still SHOWN, with the reason
// and no Apply button. Hiding it would leave a merchant who pressed Suggest
// looking at nothing.
// ─────────────────────────────────────────────────────────────────────────────

export interface AdSetView {
  saved: boolean;
  adSet: {
    locationCodes: number[];
    ageMin: number;
    ageMax: number;
    genders: "all" | "male" | "female";
    advantageAudience: boolean;
    placements: MetaPlacementSpec;
    startTime: string | null;
    endTime: string | null;
  };
  budgetDailyMicros: number;
  delivery: { optimizationGoal: string; billingEvent: string; reason: string };
  summary: { audience: string; placements: string; schedule: string };
  problems: { kind: string; message: string }[];
  warnings: { kind: string; message: string }[];
  countryCodes: string[];
  sendable: boolean;
}

export interface MarketOption {
  code: number;
  name: string;
  countryCode: string;
  flag: string;
}

interface Suggestion {
  ageMin: number;
  ageMax: number;
  genders: "all" | "male" | "female";
  placements: MetaPlacementSpec;
  reasons: { age: string; genders: string; placements: string };
}

export function AdSetWorkspace({
  metaPipelineId,
  initial,
  markets,
  currency,
  launched,
}: {
  metaPipelineId: string;
  initial: AdSetView;
  markets: MarketOption[];
  currency: string | null;
  /** A launched ad set is read-only — the route refuses the PUT with a 409. */
  launched: boolean;
}) {
  const router = useRouter();
  const base = `/api/meta-pipelines/${metaPipelineId}/ad-set`;

  const [view, setView] = useState<AdSetView>(initial);
  const [locationCodes, setLocationCodes] = useState<number[]>(initial.adSet.locationCodes);
  const [ageMin, setAgeMin] = useState(String(initial.adSet.ageMin));
  const [ageMax, setAgeMax] = useState(String(initial.adSet.ageMax));
  const [genders, setGenders] = useState(initial.adSet.genders);
  const [advantageAudience, setAdvantageAudience] = useState(
    initial.adSet.advantageAudience,
  );
  const [placements, setPlacements] = useState<MetaPlacementSpec>(initial.adSet.placements);
  const [startTime, setStartTime] = useState(toDayInput(initial.adSet.startTime));
  const [endTime, setEndTime] = useState(toDayInput(initial.adSet.endTime));

  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [suggesting, setSuggesting] = useState(false);
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const [suggestionBasis, setSuggestionBasis] = useState<string | null>(null);
  const [suggestionProblems, setSuggestionProblems] = useState<string[]>([]);
  const [suggestionApplicable, setSuggestionApplicable] = useState(false);
  const [suggestionError, setSuggestionError] = useState<string | null>(null);

  const marketById = useMemo(
    () => new Map(markets.map((market) => [market.code, market])),
    [markets],
  );

  const marketOptions = markets
    .filter((market) => !locationCodes.includes(market.code))
    .map((market) => ({
      value: String(market.code),
      label: `${market.flag}  ${market.name}`,
      hint: market.countryCode,
    }));

  // UNSAVED WORK — see the same block in the ad editor.
  const formKey = JSON.stringify([locationCodes, ageMin, ageMax, genders, advantageAudience, placements, startTime, endTime]);
  const [baseline, setBaseline] = useState(formKey);
  useUnsavedChangesWarning(formKey !== baseline);
  const toast = useToast();

  async function save() {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const res = await fetch(base, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          locationCodes,
          ageMin: Number(ageMin),
          ageMax: Number(ageMax),
          genders,
          advantageAudience,
          placements,
          startTime: startTime === "" ? null : startTime,
          endTime: endTime === "" ? null : endTime,
        }),
      });

      // `.catch(() => null)` because a crashed route answers with HTML, and a
      // bare `res.json()` would throw in this handler and leave the form stuck
      // with nothing on screen.
      const payload = (await res.json().catch(() => null)) as
        | (AdSetView & { error?: string })
        | null;

      if (!res.ok) {
        setError(payload?.error ?? "Those ad set settings could not be saved.");
        return;
      }
      if (payload) setView(payload);
      setBaseline(formKey);
      setSaved(true);
      toast.notify({ id: "save:adset", tone: "success", title: "Ad set saved" });

      // No validation errors — move straight to the ad, the next step in the
      // flow. `Open the ad` in the "Next: write the ad" banner above did the
      // same navigation on a click; this is that same step, taken for the
      // merchant once there is nothing left to fix.
      if (payload && payload.problems.length === 0) {
        router.push(`/app/meta-pipelines/${metaPipelineId}/ad`);
        return;
      }

      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  async function suggest() {
    setSuggesting(true);
    setSuggestionError(null);
    try {
      const res = await fetch(`${base}/suggest`, { method: "POST" });
      const payload = (await res.json().catch(() => null)) as {
        suggestion?: Suggestion;
        basis?: string;
        problems?: string[];
        applicable?: boolean;
        error?: string;
      } | null;

      if (!res.ok || !payload?.suggestion) {
        setSuggestion(null);
        setSuggestionError(
          payload?.error ?? "A suggestion could not be produced. Nothing has changed.",
        );
        return;
      }
      setSuggestion(payload.suggestion);
      setSuggestionBasis(payload.basis ?? null);
      setSuggestionProblems(payload.problems ?? []);
      setSuggestionApplicable(payload.applicable === true);
    } finally {
      setSuggesting(false);
    }
  }

  /** Writes the proposal into the FORM. Still unsaved until Save is pressed. */
  function applySuggestion() {
    if (!suggestion) return;
    setAgeMin(String(suggestion.ageMin));
    setAgeMax(String(suggestion.ageMax));
    setGenders(suggestion.genders);
    setPlacements(suggestion.placements);
    setSuggestion(null);
    setSaved(false);
  }

  const manual = placements.mode === "manual";

  function togglePlatform(platform: string, on: boolean) {
    setPlacements((current) => {
      const platforms = new Set(current.publisherPlatforms ?? []);
      const field = positionsFieldFor(platform);
      if (on) platforms.add(platform);
      else platforms.delete(platform);
      const next: MetaPlacementSpec = {
        ...current,
        mode: "manual",
        publisherPlatforms: [...platforms],
      };
      // Dropping a platform drops its positions with it — a stored position
      // for an unselected platform is exactly the mismatch Meta rejects.
      if (!on && field) next[field] = undefined;
      return next;
    });
    setSaved(false);
  }

  function togglePosition(platform: string, position: string, on: boolean) {
    const field = positionsFieldFor(platform);
    if (!field) return;
    setPlacements((current) => {
      const chosen = new Set(current[field] ?? []);
      if (on) chosen.add(position);
      else chosen.delete(position);
      return { ...current, mode: "manual", [field]: [...chosen] };
    });
    setSaved(false);
  }

  return (
    <s-stack gap="base">
      {launched ? (
        <s-banner tone="info" heading="This ad set is live on Meta">
          <s-paragraph>
            It was created on your Meta ad account, so these settings are a record of what
            was sent and can no longer be changed here. Change it in Meta Ads Manager.
          </s-paragraph>
        </s-banner>
      ) : null}

      {/* ── what the server says about the ad set as saved ───────────────── */}
      {view.problems.length > 0 ? (
        <s-banner tone="warning" heading="This ad set cannot launch yet">
          <s-unordered-list>
            {view.problems.map((problem) => (
              <s-list-item key={`${problem.kind}-${problem.message}`}>{problem.message}</s-list-item>
            ))}
          </s-unordered-list>
          <AskAssistantButton />
        </s-banner>
      ) : null}

      {error ? <ProblemBanner tone="critical" message={error} /> : null}
      {saved && !error ? (
        <s-banner tone="success">
          <s-paragraph>Ad set saved. Nothing has reached Meta — it is sent when you launch.</s-paragraph>
        </s-banner>
      ) : null}

      {/* ── 1. audience ─────────────────────────────────────────────────── */}
      <s-section heading="Who sees this ad">
        <s-stack gap="base">
          <s-stack direction="inline" gap="small-200" alignItems="start" justifyContent="space-between">
            <s-text color="subdued">
              Meta needs a country, an age range and a gender setting. Everything here is a choice — AutoAds AI assumes none of it.
            </s-text>
            {launched ? null : (
              <s-button icon="magic" onClick={suggest} loading={suggesting}>
                {suggesting ? "Reading your site…" : "Suggest an audience"}
              </s-button>
            )}
          </s-stack>

          {suggestionError ? (
            <s-banner tone="warning">
              <s-paragraph>{suggestionError}</s-paragraph>
              <AskAssistantButton text={suggestionError} />
            </s-banner>
          ) : null}

          {suggestion ? (
            <SuggestionCard
              suggestion={suggestion}
              basis={suggestionBasis}
              problems={suggestionProblems}
              applicable={suggestionApplicable}
              onApply={applySuggestion}
              onDismiss={() => setSuggestion(null)}
            />
          ) : null}

          <s-stack gap="small-200">
            <s-text type="strong">Countries (required)</s-text>
            {locationCodes.length > 0 ? (
              <s-stack direction="inline" gap="small-200">
                {locationCodes.map((code) => {
                  const market = marketById.get(code);
                  const label = market ? `${market.flag}  ${market.name}` : `Market ${code}`;
                  return launched ? (
                    <s-chip key={code}>{label}</s-chip>
                  ) : (
                    <s-clickable-chip
                      key={code}
                      removable
                      accessibilityLabel={`Remove ${market?.name ?? code}`}
                      onRemove={() => {
                        setLocationCodes((current) =>
                          current.filter((value) => value !== code),
                        );
                        setSaved(false);
                      }}
                    >
                      {label}
                    </s-clickable-chip>
                  );
                })}
              </s-stack>
            ) : (
              <s-text color="subdued">No country chosen yet.</s-text>
            )}

            {launched ? null : (
              <SearchableSelect
                label="Add a country"
                value={null}
                onChange={(value) => {
                  const code = Number(value);
                  if (!Number.isFinite(code)) return;
                  setLocationCodes((current) =>
                    current.includes(code) ? current : [...current, code],
                  );
                  setSaved(false);
                }}
                options={marketOptions}
                placeholder="Add a country…"
                searchPlaceholder="Search countries…"
                emptyText="No country matches"
              />
            )}
            <s-text color="subdued">
              Where the ad runs. Add as many as you sell to; a launch will not proceed without at least one.
            </s-text>
          </s-stack>

          <s-grid gridTemplateColumns="@container (inline-size > 560px) 1fr 1fr 1fr, 1fr" gap="base">
            <s-number-field
              label="Youngest age"
              details="18 is the lowest AutoAds AI will send."
              min={18}
              max={65}
              value={ageMin}
              disabled={launched}
              onInput={(event) => {
                setAgeMin(event.currentTarget.value);
                setSaved(false);
              }}
            />
            <s-number-field
              label="Oldest age"
              details="65 means 65 and over."
              min={18}
              max={65}
              value={ageMax}
              disabled={launched}
              onInput={(event) => {
                setAgeMax(event.currentTarget.value);
                setSaved(false);
              }}
            />
            <s-select
              label="Gender"
              details="All genders reaches the most people."
              value={genders}
              disabled={launched}
              onChange={(event) => {
                setGenders(event.currentTarget.value as "all" | "male" | "female");
                setSaved(false);
              }}
            >
              <s-option value="all">All genders</s-option>
              <s-option value="male">Men</s-option>
              <s-option value="female">Women</s-option>
            </s-select>
          </s-grid>

          {/* A launched ad set's switch is disabled, and the summary card below
              reports the stored value. */}
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-switch
              label="Let Meta go beyond this audience (Advantage+)"
              details="Meta may show the ad to people outside the ages, genders and countries above when it expects better results. Off by default here, even though Meta's own default is on."
              checked={advantageAudience}
              disabled={launched}
              onChange={(event) => {
                if (launched) return;
                setAdvantageAudience(event.currentTarget.checked);
                setSaved(false);
              }}
            />
            <GlossaryTip term="advantage_audience" />
          </s-stack>
        </s-stack>
      </s-section>

      {/* ── 2. placements ───────────────────────────────────────────────── */}
      <s-section>
        <s-stack gap="base">
          <s-stack gap="small-200">
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-heading>Where it can appear</s-heading>
              <GlossaryTip term="placements" />
            </s-stack>
            <s-text color="subdued">
              Automatic is the recommended setting and is what AutoAds AI has always sent.
            </s-text>
          </s-stack>

          <s-grid gridTemplateColumns="@container (inline-size > 560px) 1fr 1fr, 1fr" gap="base">
            <ModeOption
              title="Automatic (Advantage+)"
              body="Meta places the ad across Facebook, Instagram, Reels and Stories and moves budget toward whatever performs."
              selected={!manual}
              disabled={launched}
              onSelect={() => {
                setPlacements({ mode: "advantage" });
                setSaved(false);
              }}
            />
            <ModeOption
              title="Choose placements"
              body="Narrow it yourself. Every platform you pick needs at least one placement under it, or Meta rejects the ad set."
              selected={manual}
              disabled={launched}
              onSelect={() => {
                setPlacements((current) =>
                  current.mode === "manual"
                    ? current
                    : {
                        mode: "manual",
                        publisherPlatforms: ["facebook", "instagram"],
                        facebookPositions: ["feed"],
                        instagramPositions: ["stream"],
                      },
                );
                setSaved(false);
              }}
            />
          </s-grid>

          {manual ? (
            <s-box background="subdued" border="base" borderRadius="base" padding="base">
              <s-stack gap="base">
                {META_PUBLISHER_PLATFORMS.map((platform) => {
                  const field = positionsFieldFor(platform.value);
                  const selected = (placements.publisherPlatforms ?? []).includes(
                    platform.value,
                  );
                  const chosen = field ? (placements[field] ?? []) : [];
                  return (
                    <s-stack key={platform.value} gap="small-200">
                      <s-checkbox
                        label={platform.label}
                        checked={selected}
                        disabled={launched}
                        onChange={(event) => togglePlatform(platform.value, event.currentTarget.checked)}
                      />
                      {selected ? (
                        <s-box paddingInlineStart="large">
                          <s-stack direction="inline" gap="base">
                            {positionsForPlatform(platform.value).map((position) => (
                              <s-checkbox
                                key={position.value}
                                label={position.label}
                                checked={chosen.includes(position.value)}
                                disabled={launched}
                                onChange={(event) =>
                                  togglePosition(platform.value, position.value, event.currentTarget.checked)
                                }
                              />
                            ))}
                          </s-stack>
                        </s-box>
                      ) : null}
                    </s-stack>
                  );
                })}

                <s-divider />
                <s-stack gap="small-200">
                  <s-text type="strong">Devices</s-text>
                  <s-stack direction="inline" gap="base">
                    {META_DEVICE_PLATFORMS.map((device) => (
                      <s-checkbox
                        key={device.value}
                        label={device.label}
                        checked={(placements.devicePlatforms ?? []).includes(device.value)}
                        disabled={launched}
                        onChange={(event) => {
                          const on = event.currentTarget.checked;
                          setPlacements((current) => {
                            const devices = new Set(current.devicePlatforms ?? []);
                            if (on) devices.add(device.value);
                            else devices.delete(device.value);
                            return {
                              ...current,
                              mode: "manual",
                              devicePlatforms: [...devices],
                            };
                          });
                          setSaved(false);
                        }}
                      />
                    ))}
                  </s-stack>
                  <s-text color="subdued">
                    Choosing neither means both, which is what Meta does when no device is
                    specified.
                  </s-text>
                </s-stack>
              </s-stack>
            </s-box>
          ) : null}
        </s-stack>
      </s-section>

      {/* ── 3. schedule and delivery ────────────────────────────────────── */}
      <s-section heading="When it runs, and how it is delivered">
        <s-stack gap="base">
          <s-text color="subdued">
            Dates are optional. The delivery settings below are fixed by the campaign&apos;s objective.
          </s-text>
          <s-grid gridTemplateColumns="@container (inline-size > 560px) 1fr 1fr, 1fr" gap="base">
            <s-date-field
              label="Start date (optional)"
              details="Leave empty to start as soon as you launch."
              value={startTime}
              disabled={launched}
              onChange={(event) => {
                setStartTime(event.currentTarget.value);
                setSaved(false);
              }}
            />
            <s-date-field
              label="End date (optional)"
              details="Leave empty to run until you stop it."
              value={endTime}
              disabled={launched}
              onChange={(event) => {
                setEndTime(event.currentTarget.value);
                setSaved(false);
              }}
            />
          </s-grid>

          <s-box background="subdued" border="base" borderRadius="base" padding="base">
            <s-stack gap="small-200">
              <s-stack direction="inline" gap="small-200">
                <s-badge tone="neutral">{`Optimising for ${view.delivery.optimizationGoal}`}</s-badge>
                <s-badge tone="neutral">{`Charged per ${view.delivery.billingEvent}`}</s-badge>
                <s-badge tone="neutral">{`${formatBudget(view.budgetDailyMicros, currency)}/day`}</s-badge>
              </s-stack>
              {/* THE REASON RENDERS VISIBLY, never in a tooltip — a control that
                  is not offered with nothing explaining it is the state this
                  project's `available`/`reason` rule exists to remove. */}
              <s-paragraph color="subdued">{view.delivery.reason}</s-paragraph>
              <s-paragraph color="subdued">
                The daily budget belongs to this ad set and is edited on the campaign, where
                it was set — it is stored once so the two can never disagree.
              </s-paragraph>
            </s-stack>
          </s-box>

          {launched ? null : (
            <s-stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
              <s-button variant="primary" onClick={save} loading={saving}>
                {saving ? "Saving…" : "Save ad set"}
              </s-button>
              <s-text color="subdued">Nothing here reaches Meta until you launch.</s-text>
            </s-stack>
          )}
        </s-stack>
      </s-section>

      {/* ── what will be sent ───────────────────────────────────────────── */}
      <s-section heading="What this ad set will send">
        <s-stack gap="base">
          <s-text color="subdued">As saved. Nothing here was read back from Meta.</s-text>
          <s-stack gap="small-200">
            <SummaryRow label="Audience" value={view.summary.audience} />
            <SummaryRow label="Placements" value={view.summary.placements} />
            <SummaryRow label="Schedule" value={view.summary.schedule} />
          </s-stack>
          {!view.saved ? (
            <s-text color="subdued">
              This ad set has not been saved yet, so the above is the default AutoAds AI
              would send — one ad set covering the campaign&rsquo;s market, ages 18–65,
              all genders, automatic placements.
            </s-text>
          ) : null}
        </s-stack>
      </s-section>
    </s-stack>
  );
}

function SuggestionCard({
  suggestion,
  basis,
  problems,
  applicable,
  onApply,
  onDismiss,
}: {
  suggestion: Suggestion;
  basis: string | null;
  problems: string[];
  applicable: boolean;
  onApply: () => void;
  onDismiss: () => void;
}) {
  return (
    <s-box background="subdued" border="base" borderRadius="base" padding="base">
      <s-stack gap="base">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-icon type="magic" tone="info" size="small" />
          <s-text type="strong">A suggested audience</s-text>
        </s-stack>

        <s-stack gap="small-200">
          <SuggestionRow
            label={`Ages ${suggestion.ageMin}–${suggestion.ageMax}`}
            reason={suggestion.reasons.age}
          />
          <SuggestionRow
            label={
              suggestion.genders === "all"
                ? "All genders"
                : suggestion.genders === "male"
                  ? "Men"
                  : "Women"
            }
            reason={suggestion.reasons.genders}
          />
          <SuggestionRow
            label={
              suggestion.placements.mode === "advantage"
                ? "Automatic placements"
                : `Manual placements (${(suggestion.placements.publisherPlatforms ?? []).join(", ")})`
            }
            reason={suggestion.reasons.placements}
          />
        </s-stack>

        {/* ✨ THE DERIVED VOICE, and only because something really was derived:
            the route refuses to ask at all when this workspace has no crawl. */}
        {basis ? <s-text color="subdued">✨ {basis}</s-text> : null}

        {problems.length > 0 ? (
          <s-banner tone="warning" heading="This suggestion cannot be applied as it stands">
            <s-unordered-list>
              {problems.map((problem) => (
                <s-list-item key={problem}>{problem}</s-list-item>
              ))}
            </s-unordered-list>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        <s-stack direction="inline" gap="small-200" alignItems="center">
          {applicable ? (
            <s-button variant="primary" icon="check" onClick={onApply}>
              Use these settings
            </s-button>
          ) : null}
          <s-button variant="tertiary" onClick={onDismiss}>
            Dismiss
          </s-button>
          {applicable ? (
            <s-text color="subdued">This fills the form in. Nothing is stored until you press Save.</s-text>
          ) : null}
        </s-stack>
      </s-stack>
    </s-box>
  );
}

function SuggestionRow({ label, reason }: { label: string; reason: string }) {
  return (
    <s-stack gap="small-100">
      <s-text type="strong">{label}</s-text>
      <s-text color="subdued">{reason}</s-text>
    </s-stack>
  );
}

function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <s-grid gridTemplateColumns="@container (inline-size > 480px) 8rem 1fr, 1fr" gap="small-200">
      <s-text color="subdued">{label}</s-text>
      <s-text>{value}</s-text>
    </s-grid>
  );
}

function ModeOption({
  title,
  body,
  selected,
  disabled,
  onSelect,
}: {
  title: string;
  body: string;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  return (
    <s-box border="base" borderRadius="base" background={selected ? "subdued" : "transparent"}>
      <s-clickable onClick={onSelect} disabled={disabled} accessibilityLabel={title} padding="base" borderRadius="base">
        <s-stack gap="small-200">
          <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-200">
            <s-text type="strong">{title}</s-text>
            {selected ? (
              <s-badge tone="info" icon="check">
                Selected
              </s-badge>
            ) : null}
          </s-stack>
          <s-text color="subdued">{body}</s-text>
        </s-stack>
      </s-clickable>
    </s-box>
  );
}

/**
 * An ISO instant → the `YYYY-MM-DD` a date field needs.
 *
 * UTC, deliberately. `toLocaleDateString` is what produced this project's one
 * shipped hydration mismatch (the server rendered `08/09/2026` and the browser
 * `9/8/2026`, and the page stopped hydrating); `toISOString` renders the same
 * string on both sides.
 */
function toDayInput(iso: string | null): string {
  if (!iso) return "";
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString().slice(0, 10);
}

/** Micros → the account's currency, or the bare figure. Never a guessed symbol. */
function formatBudget(micros: number, currency: string | null): string {
  const major = micros / 1_000_000;
  const rendered = Number.isInteger(major) ? String(major) : major.toFixed(2);
  return currency ? `${currency} ${rendered}` : rendered;
}
