"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ConfirmModal } from "@/components/polaris/ConfirmModal";
import { SearchableSelect } from "@/components/polaris/SearchableSelect";
import { CAMPAIGN_OBJECTIVE_VALUES } from "@/lib/domain/vocabulary";
import { GEO_TARGET_OPTIONS, countryFlagEmoji } from "@/lib/google-ads/geo";
import { OBJECTIVE_LABELS } from "@/components/ui/format";
import { FeedLabelHelp } from "./FeedLabelHelp";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/BuildRowActions.tsx.
// State, handlers, validation, request bodies and every sentence are the SaaS's. Changed
// only where the conversion forces it:
//   · S3: no `workspaceId` prop; the routes are `/api/pipelines/{id}` and
//     `/api/meta-pipelines/{id}`, and the workspace comes from the session token.
//   · Markup: Modal → `ConfirmModal` (the admin-hosted `s-modal`), Field/TextInput/Select →
//     `s-text-field` / `s-number-field` / `s-url-field` / `s-select`, Alert → `s-banner`,
//     Combobox → `SearchableSelect`. The per-build field ids are no longer needed: each
//     Polaris field owns its label.
//
// EDIT AND DELETE, ON A BUILD ROW.
//
// ── THE BUDGET IS TYPED IN THE MERCHANT'S UNITS, STORED IN MICROS ──
//
// Micros exist so money is never a float, and the conversion happens at exactly
// one place on the way in and one on the way out. A merchant types 25; the row
// stores 25_000_000. Showing them micros, or letting a micros figure reach this
// input, is how a budget becomes a million times too large — which on a live
// campaign is not a display bug.
//
// ── DELETE ASKS, AND SAYS WHAT GOES ──
//
// Deleting a build takes its keywords, ad copy, planned ad groups, negatives
// and assets with it. That is the right behaviour — leaving them orphaned is
// worse — but it is not what "delete campaign" sounds like, so the dialog names
// them rather than discovering it afterwards.
//
// A LIVE BUILD OFFERS NEITHER. The server refuses both with a 409; these
// buttons are not rendered for one, so the merchant is not invited to press
// something that cannot work.
//
// ── ONE COMPONENT, BOTH PLATFORMS ──
//
// Google and Meta builds are separate collections with separate routes (D46),
// and `platform` decides the endpoint, the platform's name in the sentences, and
// what the delete dialog says goes with it.
//
// THE OBJECTIVE OPTIONS ARE A PROP, NEVER RE-DERIVED HERE. Meta refuses Sales
// and Leads (D47) and Google does not, and this component must not know that:
// it renders the verdict the server's own pure function returned. A disabled
// option always carries its reason, visibly.
//
// ── A REMOVED CAMPAIGN OFFERS BOTH, WITH DIFFERENT WORDS ──
//
// `removed` means Google has confirmed the campaign is gone, so both refusals
// dissolve (see the route). The controls are identical, but two sentences change,
// because the same words would now be false. What replaces them is the useful
// fact: these settings are what the NEXT campaign is built from.
// ─────────────────────────────────────────────────────────────────────────────

export interface EditableBuild {
  id: string;
  name: string;
  objective: string;
  budgetDailyMicros: number;
  landingPageUrl: string | null;
  locationCode: number | null;
  /** Shopping only: the Merchant Center feed label, and that the field applies. */
  shopping?: boolean;
  feedLabel?: string | null;
  /** App promotion only: the app being promoted. Absent for every other type. */
  app?: { store: string | null; appId: string | null } | null;
}

/** One objective and the platform's verdict on it. Computed on the server. */
export interface BuildObjectiveOption {
  objective: string;
  label: string;
  availability: { available: boolean; reason: string | null };
}

const LOCATION_OPTIONS = GEO_TARGET_OPTIONS.map((option) => ({
  value: String(option.code),
  label: `${countryFlagEmoji(option.countryCode)}  ${option.name}`,
  hint: option.countryCode,
}));

export function BuildRowActions({
  build,
  currency,
  platform = "google",
  objectives,
  allowDelete = true,
  removed = false,
}: {
  build: EditableBuild;
  currency: string | null;
  /** Decides the endpoint and every platform name in the sentences below. */
  platform?: "google" | "meta";
  /**
   * The objectives to offer, with each one's verdict.
   *
   * Omitted falls back to the shared vocabulary with no verdict, which is
   * correct for Google: its gate needs a live read of the account's conversion
   * actions and a dialog must never spend, so nothing is disabled there.
   */
  objectives?: BuildObjectiveOption[];
  /**
   * Offer Delete alongside Edit. False on a build's OWN page, deliberately: a delete
   * there removes the thing the page is about. On a list the row disappearing IS the
   * feedback.
   */
  allowDelete?: boolean;
  /**
   * This build's campaign is CONFIRMED removed on the platform. Changes wording only.
   */
  removed?: boolean;
}) {
  const router = useRouter();
  const platformName = platform === "meta" ? "Meta" : "Google";
  const base = platform === "meta" ? `/api/meta-pipelines/${build.id}` : `/api/pipelines/${build.id}`;

  const objectiveOptions: BuildObjectiveOption[] =
    objectives ??
    CAMPAIGN_OBJECTIVE_VALUES.map((value) => ({
      objective: value,
      label: OBJECTIVE_LABELS[value] ?? value,
      availability: { available: true, reason: null },
    }));

  const [, startTransition] = useTransition();
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState(build.name);
  const [objective, setObjective] = useState(build.objective);
  // Major units in, micros out. See the note above.
  const [budget, setBudget] = useState(String(build.budgetDailyMicros / 1_000_000));
  const [landingPageUrl, setLandingPageUrl] = useState(build.landingPageUrl ?? "");
  const [locationCode, setLocationCode] = useState(build.locationCode != null ? String(build.locationCode) : "");
  const [feedLabel, setFeedLabel] = useState(build.feedLabel ?? "");
  const [appStore, setAppStore] = useState(build.app?.store ?? "google_play");
  const [appInput, setAppInput] = useState(build.app?.appId ?? "");

  function openEdit() {
    setFeedLabel(build.feedLabel ?? "");
    setAppStore(build.app?.store ?? "google_play");
    setAppInput(build.app?.appId ?? "");
    setError(null);
    setName(build.name);
    setObjective(build.objective);
    setBudget(String(build.budgetDailyMicros / 1_000_000));
    setLandingPageUrl(build.landingPageUrl ?? "");
    setLocationCode(build.locationCode != null ? String(build.locationCode) : "");
    setEditing(true);
  }

  async function readError(res: Response, fallback: string) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    return body?.error ?? fallback;
  }

  async function save() {
    const amount = Number(budget);
    if (!Number.isFinite(amount) || amount <= 0) {
      setError("Enter a daily budget greater than zero.");
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const res = await fetch(base, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          objective,
          budgetDailyMicros: Math.round(amount * 1_000_000),
          landingPageUrl: landingPageUrl.trim() === "" ? null : landingPageUrl.trim(),
          locationCode: locationCode === "" ? null : Number(locationCode),
          // Sent ONLY when the person changed it, so a list that did not know the saved
          // label can never blank it by saving some other setting.
          ...(build.shopping && feedLabel.trim() !== (build.feedLabel ?? "")
            ? { feedLabel: feedLabel.trim() === "" ? null : feedLabel.trim() }
            : {}),
          // Same rule: the app is sent only when it changed. The server parses
          // the ID or store link exactly as the create form does.
          ...(build.app &&
          (appInput.trim() !== (build.app.appId ?? "") || appStore !== (build.app.store ?? "google_play"))
            ? { appStore, appInput: appInput.trim() }
            : {}),
        }),
      });
      if (!res.ok) {
        setError(await readError(res, "Those changes could not be saved."));
        return;
      }
      setEditing(false);
      startTransition(() => router.refresh());
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(base, { method: "DELETE" });
      if (!res.ok) {
        setError(await readError(res, "This campaign could not be deleted."));
        return;
      }
      setConfirming(false);
      // THE ROW MUST DISAPPEAR, and `router.refresh()` alone did not make it (SaaS,
      // verified in the browser): wrapping the refresh in a transition makes it a
      // scheduled render rather than one issued from inside a dialog's close handler.
      startTransition(() => router.refresh());
    } finally {
      setBusy(false);
    }
  }

  const chosen = objectiveOptions.find((option) => option.objective === objective);

  return (
    <>
      <s-stack direction="inline" gap="small-200">
        <s-button variant="tertiary" onClick={openEdit} accessibilityLabel={`Edit ${build.name}`}>
          Edit
        </s-button>
        {allowDelete ? (
          <s-button
            variant="tertiary"
            onClick={() => {
              setError(null);
              setConfirming(true);
            }}
            accessibilityLabel={`Delete ${build.name}`}
          >
            Delete
          </s-button>
        ) : null}
      </s-stack>

      <ConfirmModal
        open={editing}
        onClose={() => setEditing(false)}
        heading="Edit campaign"
        confirmLabel="Save changes"
        onConfirm={() => void save()}
        busy={busy}
      >
        <s-stack gap="base">
          <s-paragraph>
            {removed
              ? "These are the settings the NEXT campaign is built from. The removed campaign is not changed — it cannot be, and relaunching creates a new one from exactly what is saved here."
              : `These are the settings this campaign will send. Nothing here has reached ${platformName} yet.`}
          </s-paragraph>

          {error ? (
            <s-banner tone="critical">
              <s-paragraph>{error}</s-paragraph>
              <AskAssistantButton text={error} />
            </s-banner>
          ) : null}

          <s-text-field
            label="Campaign name"
            value={name}
            maxLength={120}
            onInput={(event) => setName(event.currentTarget.value)}
          />

          <s-select label="Objective" value={objective} onChange={(event) => setObjective(event.currentTarget.value)}>
            {objectiveOptions.map((option) => (
              <s-option key={option.objective} value={option.objective} disabled={!option.availability.available}>
                {`${option.label}${option.availability.available ? "" : " — not available"}`}
              </s-option>
            ))}
          </s-select>

          {/* THE REASON RENDERS VISIBLY, never in a tooltip — a disabled option
              with nothing explaining it is the state this pattern removes. */}
          {chosen && !chosen.availability.available ? (
            <s-banner tone="warning" heading={`${chosen.label} is not available`}>
              <s-paragraph>{chosen.availability.reason}</s-paragraph>
              <AskAssistantButton />
            </s-banner>
          ) : null}

          <s-number-field
            label="Daily budget"
            details={
              currency
                ? `In ${currency}, the connected ${platformName} ad account's currency.`
                : `In the connected ${platformName} ad account's currency.`
            }
            min={0}
            step={0.01}
            value={budget}
            onInput={(event) => setBudget(event.currentTarget.value)}
          />

          <s-url-field
            label="Landing page (optional)"
            placeholder="https://example.com/"
            value={landingPageUrl}
            onInput={(event) => setLandingPageUrl(event.currentTarget.value)}
          />

          {build.shopping ? (
            <s-stack gap="small-200">
              <s-text-field
                label="Product feed label"
                details="Which products to show: usually your country code (like IN), or the label set on your feed in Merchant Center. Google needs it to launch a Shopping campaign."
                placeholder="IN"
                maxLength={20}
                value={feedLabel}
                onInput={(event) => setFeedLabel(event.currentTarget.value)}
              />
              <FeedLabelHelp />
            </s-stack>
          ) : null}

          {build.app ? (
            <>
              <s-select label="App store" value={appStore} onChange={(event) => setAppStore(event.currentTarget.value)}>
                <s-option value="google_play">Google Play (Android)</s-option>
                <s-option value="apple_app_store">Apple App Store (iOS)</s-option>
              </s-select>
              <s-text-field
                label="App ID or store link"
                details="The app must be published in that store — Google looks it up. Android: the package name (com.company.app) or the Play Store link. iOS: the App Store link or its number."
                value={appInput}
                maxLength={500}
                onInput={(event) => setAppInput(event.currentTarget.value)}
              />
            </>
          ) : null}

          {/* The same searchable picker as the create wizard, so a market is
              chosen the same way wherever it is chosen. */}
          <SearchableSelect
            label="Target market (optional)"
            value={locationCode || null}
            onChange={setLocationCode}
            options={LOCATION_OPTIONS}
            placeholder="Not set"
            searchPlaceholder="Search countries…"
            emptyText="No country matches"
          />
        </s-stack>
      </ConfirmModal>

      <ConfirmModal
        open={confirming}
        onClose={() => setConfirming(false)}
        heading={`Delete "${build.name}"?`}
        confirmLabel="Delete campaign"
        confirmTone="critical"
        cancelLabel="Keep it"
        onConfirm={() => void remove()}
        busy={busy}
      >
        <s-stack gap="small-300">
          <s-paragraph>This cannot be undone.</s-paragraph>
          {error ? (
            <s-banner tone="critical">
              <s-paragraph>{error}</s-paragraph>
              <AskAssistantButton text={error} />
            </s-banner>
          ) : null}
          <s-paragraph>
            {platform === "meta"
              ? "Its ad text, generated copy variants and generated images are deleted with it. "
              : "Its keywords, ad copy, planned ad groups, negative keywords and assets are deleted with it. "}
            {removed
              ? `The campaign it launched was already removed in ${platformName} Ads, so nothing is spending and nothing on the platform changes. AutoAds AI's record of having created it is deleted too — the 24-month change log keeps the history.`
              : `Nothing was created on ${platformName} for this campaign, so nothing on the platform changes.`}
          </s-paragraph>
        </s-stack>
      </ConfirmModal>
    </>
  );
}
