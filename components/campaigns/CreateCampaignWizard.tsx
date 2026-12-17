"use client";

import { useMemo, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import type { CampaignCapability } from "@/lib/ui/setup-progress";
import { countryCodeForGeoTarget, countryFlagEmoji } from "@/lib/google-ads/geo";
import { UPCOMING_GOOGLE_OBJECTIVES } from "@/lib/google-ads/objectives";
import { parseAppStoreInput } from "@/lib/google-ads/app-campaign";
import { parseYoutubeVideo } from "@/lib/google-ads/youtube-campaign";
import { FlowProgress } from "@/components/polaris/FlowProgress";
import { GlossaryTip } from "@/components/polaris/GlossaryTip";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import { SearchableSelect } from "@/components/polaris/SearchableSelect";
import { FeedLabelHelp } from "./FeedLabelHelp";
import type { GlossaryId } from "@/lib/ui/glossary";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { META_ADS_ENABLED } from "@/lib/ui/features";

// ─────────────────────────────────────────────────────────────────────────────
// Ported from the SaaS `components/campaigns/CreateCampaignWizard.tsx` (Phase 7). Same exports
// (`CreateCampaignWizard`, `ObjectiveHintView`, `GeoOption`, `ObjectiveOption`) and props, minus
// `workspaceId` (S3). Every state, rule, request body, refusal and sentence is unchanged.
//
// CHANGED (conversion-forced):
//   · URLs: the Google create posts to `/api/pipelines`, the Meta create to
//     `/api/meta-pipelines` (built in Phase 8 — until then a Meta create fails and its error is
//     shown verbatim); after a create it pushes `/app/pipelines/…` or `/app/meta-pipelines/…`.
//     "Open setup" → `/app/setup`, Cancel → `/app/campaigns`.
//   · Markup: cards → `s-section`, Alert → `s-banner`/`ProblemBanner`, Field/TextInput →
//     `s-text-field`/`s-url-field`, Select → `s-select` + `s-option` (`disabled` still comes
//     from the platform's availability only), Combobox → `SearchableSelect`, InfoTip →
//     `GlossaryTip`, FlowProgress → the Polaris `FlowProgress`. Platform cards are
//     `s-clickable`s; a type card is an `s-box` whose ONE control (`s-clickable`) holds only
//     the name, with the glossary tip after it, outside it. `<details>` → an `s-button`
//     toggling an `s-box` (Polaris has no `s-details`). Glyphs → `s-icon`.
//   · A field whose label carries a glossary tip shows the label as text + tip, and the
//     field keeps the same name as its (screen-reader) label.
//
// CREATE A CAMPAIGN: platform → type → setup.
//
// ── WHY AN UNAVAILABLE OPTION IS STILL RENDERED ──
//
// Every campaign type appears, with its verdict. An unavailable one is a
// DISABLED card carrying the platform's own reason, because a missing option
// teaches a merchant nothing — and the Search-vs-Shopping distinction is exactly
// what a new user needs to be told. The reasons are the strings the availability
// functions returned, so the sentence shown here and the sentence the API
// refuses with are the same bytes.
//
// ── WHAT THIS COMPONENT DOES NOT DECIDE ──
//
// Nothing. `capabilities` and `metaObjectives` arrive computed from the server's
// pure functions. The POST is the real gate: a merchant who reaches this form
// with a stale page and submits an unavailable type gets a 409 carrying that
// same reason, which is rendered verbatim in the error slot rather than replaced
// with a generic message.
//
// After a successful create it navigates to the BUILD page, which owns the
// remaining two steps of the flow (review and launch). The progress rail names
// all five so the merchant can see what is left.
// ─────────────────────────────────────────────────────────────────────────────

const FLOW = ["Platform", "Campaign type", "Setup", "Review", "Launch"];

/**
 * Which objective to open on, and whether to call it a recommendation.
 *
 * Resolved on the SERVER by `objectiveHint`. This component is handed an
 * objective and a sentence and never the business type it came from — §1 says
 * that hint may decide wording and must never gate a feature, and the surest
 * way to keep that true of a growing component is for it to be unable to read
 * the field at all.
 */
export interface ObjectiveHintView {
  objective: string;
  recommended: boolean;
  reason: string | null;
}

export interface GeoOption {
  code: number;
  name: string;
  /** ISO 3166-1 alpha-2 — draws the flag and is what the search matches on. */
  countryCode: string;
}

export interface ObjectiveOption {
  objective: string;
  label: string;
  /** Can the campaign be SET to this objective? */
  availability: { available: boolean; reason: string | null };
  /**
   * What the LAUNCH step will still require for a selectable objective (Meta
   * Sales: a Pixel). Shown where it is chosen; it does not block selection.
   */
  prerequisite?: string | null;
}

type Platform = "google" | "meta";

/** A field's visible name with its glossary tip right after it (the field keeps the name as its label). */
function TipLabel({ children, term, optional }: { children: ReactNode; term: GlossaryId; optional?: boolean }) {
  return (
    <s-stack direction="inline" gap="small-100" alignItems="center">
      <s-text type="strong">{children}</s-text>
      <GlossaryTip term={term} />
      {optional ? <s-text color="subdued">Optional</s-text> : null}
    </s-stack>
  );
}

export function CreateCampaignWizard({
  workspaceName,
  websiteUrl,
  capabilities,
  metaObjectives,
  geoOptions,
  googleCurrency,
  metaCurrency,
  initialPlatform,
  objectiveHint,
  appPromotion,
  localStoreVisits,
  youtubeReach,
}: {
  workspaceName: string;
  websiteUrl: string;
  capabilities: CampaignCapability[];
  metaObjectives: ObjectiveOption[];
  geoOptions: GeoOption[];
  googleCurrency: string | null;
  metaCurrency: string | null;
  initialPlatform: Platform | null;
  objectiveHint: ObjectiveHintView;
  /** App promotion's verdict — chosen as an objective under Search, built as a Google App campaign. */
  appPromotion: { available: boolean; reason: string | null };
  /** Local store visits' verdict — an objective under Search, built as Performance Max with store goals. */
  localStoreVisits: { available: boolean; reason: string | null };
  /** YouTube's verdict — an objective under Search, built as Demand Gen shown on YouTube only. */
  youtubeReach: { available: boolean; reason: string | null };
}) {
  const router = useRouter();

  // App promotion is chosen as an OBJECTIVE under Search, not as a card of its
  // own — so the "app" type is kept out of the cards and read only for its
  // availability. Google still builds it as an App campaign (it cannot run as
  // Search), which is why the draft is SAVED with campaignType "app".
  const googleCaps = capabilities.filter((capability) => capability.platform === "google");
  const appCapability = appPromotion;
  const metaCaps = capabilities.filter((capability) => capability.platform === "meta");

  // Meta Ads is switched off (lib/ui/features.ts): Google is the only platform, so it is chosen
  // from the start and there is nothing to change it to.
  const [platform, setPlatform] = useState<Platform | null>(META_ADS_ENABLED ? initialPlatform : "google");
  const [type, setType] = useState<string | null>(null);

  const [name, setName] = useState("");
  // OPENS ON THE HINT, and is a plain piece of state from there on: the
  // merchant changes it and nothing re-applies the suggestion over the top.
  const [objective, setObjective] = useState(objectiveHint.objective);
  const [budget, setBudget] = useState("");
  const [landingPageUrl, setLandingPageUrl] = useState(websiteUrl);
  const [locationCode, setLocationCode] = useState<string>("");
  // Shopping only: which feed inside the Merchant Center account to show products from.
  const [feedLabel, setFeedLabel] = useState("");
  const [appStore, setAppStore] = useState<"google_play" | "apple_app_store">("google_play");
  const [appInput, setAppInput] = useState("");
  const [businessName, setBusinessName] = useState(workspaceName.slice(0, 25));
  const [youtubeInput, setYoutubeInput] = useState("");
  /** The "Why are some objectives unavailable?" disclosure. */
  const [whyOpen, setWhyOpen] = useState(false);
  // Built from the single ordered list the server passed, never re-sorted here:
  // the list IS the ordering — it still leads with the common markets — and a
  // component that re-sorted it would show a different one from the launch.
  const marketOptions = geoOptions.map((option) => ({
    value: String(option.code),
    label: `${countryFlagEmoji(option.countryCode)}  ${option.name}`,
    hint: option.countryCode,
  }));

  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);

  const step = platform === null ? 0 : type === null ? 1 : 2;

  const selectedCapability = useMemo(
    () =>
      capabilities.find(
        (capability) => capability.platform === platform && capability.type === type,
      ) ?? null,
    [capabilities, platform, type],
  );

  const currency = platform === "meta" ? metaCurrency : googleCurrency;

  // Google objectives are NOT gated here, and the note beside the field says
  // why: the gate needs a live read of the account's conversion actions, and a
  // page load must never spend. Website traffic is never gated, so it is the
  // pre-selection. Meta's gate IS pure, so its reasons are shown inline.
  const googleObjectives: ObjectiveOption[] = [
          { objective: "website_traffic", label: "Website traffic", availability: { available: true, reason: null } },
          { objective: "leads", label: "Leads", availability: { available: true, reason: null } },
          { objective: "sales", label: "Sales", availability: { available: true, reason: null } },
          // App promotion is offered under SEARCH and built as a Google App
          // campaign (Google offers no other campaign type for it).
          {
            objective: "app_promotion",
            label: "App promotion",
            availability:
              type === "rsa"
                ? appCapability?.available
                  ? { available: true, reason: null }
                  : { available: false, reason: appCapability?.reason ?? "Connect Google Ads first." }
                : {
                    available: false,
                    reason: "App promotion is offered under Search. Choose Search in step 2.",
                  },
          },
          // Local store visits, also offered under SEARCH and built as a
          // Performance Max campaign with store goals.
          {
            objective: "local_store_visits",
            label: "Local store visits and promotions",
            availability:
              type === "rsa"
                ? localStoreVisits.available
                  ? { available: true, reason: null }
                  : { available: false, reason: localStoreVisits.reason ?? "Connect Google Ads first." }
                : {
                    available: false,
                    reason: "Local store visits is offered under Search. Choose Search in step 2.",
                  },
          },
          // YouTube, also offered under SEARCH. Google's API cannot create a
          // Video campaign, so it is built as Demand Gen shown on YouTube only.
          {
            objective: "youtube_reach",
            label: "YouTube reach, views, and engagements",
            availability:
              type === "rsa"
                ? youtubeReach.available
                  ? { available: true, reason: null }
                  : { available: false, reason: youtubeReach.reason ?? "Connect Google Ads first." }
                : {
                    available: false,
                    reason: "YouTube is offered under Search. Choose Search in step 2.",
                  },
          },
          // Shown as Google shows them, and DISABLED: each needs a campaign
          // type AutoAds AI has not built (see UPCOMING_GOOGLE_OBJECTIVES).
          ...UPCOMING_GOOGLE_OBJECTIVES.map((upcoming) => ({
            objective: upcoming.key,
            label: upcoming.label,
            availability: { available: false, reason: upcoming.reason },
          })),
        ];
  const objectives: ObjectiveOption[] = platform === "meta" ? metaObjectives : googleObjectives;
  /** Search + App promotion: saved and launched as a Google App campaign. */
  const isAppPromotion = platform === "google" && type === "rsa" && objective === "app_promotion";
  /** Search + Local store visits: saved and launched as Performance Max with store goals. */
  const isLocalStore = platform === "google" && type === "rsa" && objective === "local_store_visits";
  /** Search + YouTube: saved and launched as Demand Gen on YouTube only. */
  const isYoutube = platform === "google" && type === "rsa" && objective === "youtube_reach";

  function choosePlatform(next: Platform) {
    setPlatform(next);
    setType(next === "meta" ? "meta_ad" : null);
    setError(null);
    if (next === "meta") setObjective("website_traffic");
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!platform || !type) return;

    setError(null);
    setFieldError({});

    const next: Record<string, string> = {};
    const trimmedName = name.trim();
    if (trimmedName.length === 0) next.name = "Give this campaign a name you will recognise.";
    const budgetValue = Number(budget);
    if (!Number.isFinite(budgetValue) || budgetValue <= 0) {
      next.budget = "Enter a daily budget greater than zero.";
    }
    if (isAppPromotion) {
      const parsedApp = parseAppStoreInput(appInput, appStore);
      if (!parsedApp.ok) next.appInput = parsedApp.reason;
    }
    if (isYoutube) {
      const parsedVideo = parseYoutubeVideo(youtubeInput);
      if (!parsedVideo.ok) next.youtubeInput = parsedVideo.reason;
    }
    if (isLocalStore || isYoutube) {
      const nameLength = [...businessName.trim()].length;
      if (nameLength === 0) next.businessName = "Add your business name — Google shows it on the ads.";
      else if (nameLength > 25) next.businessName = "Google allows up to 25 characters for the business name.";
    }
    if (platform === "google" && type === "shopping") {
      if (feedLabel.trim().length === 0) {
        next.feedLabel = "Enter the feed label of the products to show. Google needs it to launch a Shopping campaign.";
      } else if (!/^[A-Za-z0-9_-]{1,20}$/.test(feedLabel.trim())) {
        next.feedLabel = "Use up to 20 letters, numbers, - or _ (for example IN).";
      }
    }
    if (Object.keys(next).length > 0) {
      setFieldError(next);
      return;
    }

    setPending(true);

    const endpoint = platform === "google" ? `/api/pipelines` : `/api/meta-pipelines`;

    const body: Record<string, unknown> = {
      name: trimmedName,
      objective,
      budgetDaily: budgetValue,
    };
    if (platform === "google") {
      body.campaignType = isAppPromotion ? "app" : isLocalStore ? "local" : isYoutube ? "youtube" : type;
    }
    if (isLocalStore || isYoutube) body.businessName = businessName.trim();
    if (isYoutube) body.youtubeInput = youtubeInput.trim();
    if (landingPageUrl.trim().length > 0 && !isAppPromotion) body.landingPageUrl = landingPageUrl.trim();
    if (isAppPromotion) {
      body.appStore = appStore;
      body.appInput = appInput.trim();
    }
    if (locationCode.length > 0) body.locationCode = Number(locationCode);
    if (platform === "google" && type === "shopping") body.feedLabel = feedLabel.trim();

    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    // `.catch(() => null)` because a crashed route answers with HTML, and a bare
    // `res.json()` would throw inside this handler and leave the form stuck with
    // no message — the failure both reference projects recorded.
    const payload = (await res.json().catch(() => null)) as
      | { error?: string; pipeline?: { id?: string } }
      | null;

    if (!res.ok) {
      setPending(false);
      // THE SERVER'S OWN SENTENCE, not a generic one. A 409 here is the
      // availability gate refusing, and its reason is the useful half.
      setError(payload?.error ?? "This campaign could not be created. Try again.");
      return;
    }

    const buildId = payload?.pipeline?.id;
    if (!buildId) {
      setPending(false);
      setError(
        "The campaign was created but its id was not returned, so this page cannot open it. " +
          "Find it in Campaigns.",
      );
      return;
    }

    // ── STRAIGHT TO THE FIRST THING THERE IS TO DO ──
    //
    // A freshly created Google campaign has no keywords and no ad copy, so its
    // overview is a summary of nothing with two "open this step" cards on it.
    // Landing there makes the merchant read a page whose only purpose is to
    // send them one click further, every single time. Keywords is the first
    // step the wizard does not collect, so it is where the work actually
    // continues — and the overview is still one click back up the breadcrumb.
    //
    // META GOES TO ITS OWN PAGE, and that is not an oversight: a Meta ad has no
    // keywords (targeting replaces them), so there is no equivalent step to
    // send it to. Sending it to a route that does not exist to be consistent
    // would be worse than the asymmetry.
    router.push(
      platform === "google"
        ? // An App campaign has no keywords: its next step is the ad itself.
          isAppPromotion || isLocalStore || isYoutube
          ? `/app/pipelines/${buildId}/ad-copy`
          : `/app/pipelines/${buildId}/keywords`
        : `/app/meta-pipelines/${buildId}`,
    );
    router.refresh();
  }

  const nothingAvailable = capabilities.every((capability) => !capability.available);
  const suggestedFeedLabel = locationCode ? countryCodeForGeoTarget(Number(locationCode)) : null;

  return (
    <s-stack gap="base">
      <FlowProgress steps={FLOW} currentIndex={step} />

      {nothingAvailable ? (
        <s-banner tone="warning" heading="No campaign type is available for this business yet">
          <s-paragraph>
            Every option below shows exactly what it is waiting for. The shortest path is a Google Ads connection,
            which unlocks Search on its own.
          </s-paragraph>
          <s-button slot="secondary-actions" href="/app/setup">
            Open setup
          </s-button>
          <AskAssistantButton />
        </s-banner>
      ) : null}

      {/* ── STEP 1 — platform ─────────────────────────────────────────── */}
      <s-section heading="1. Choose a platform">
        <s-stack gap="base">
          <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-300">
            <s-text color="subdued">
              {META_ADS_ENABLED
                ? "Google and Meta are connected separately and neither depends on the other."
                : "Campaigns are built on your connected Google Ads account."}
            </s-text>
            {platform && META_ADS_ENABLED ? (
              <s-button
                variant="tertiary"
                onClick={() => {
                  setPlatform(null);
                  setType(null);
                }}
              >
                Change
              </s-button>
            ) : null}
          </s-stack>
          {platform === null ? (
            <s-grid gridTemplateColumns="@container (inline-size > 560px) 1fr 1fr, 1fr" gap="base">
              <PlatformOption
                icon="search"
                title="Google Ads"
                body="Search, Shopping and Performance Max. Search needs nothing beyond a connected Google Ads account."
                availableCount={googleCaps.filter((capability) => capability.available).length}
                totalCount={googleCaps.length}
                onSelect={() => choosePlatform("google")}
              />
              {META_ADS_ENABLED ? (
                <PlatformOption
                  icon="social-ad"
                  title="Meta Ads"
                  body="Facebook and Instagram ads. You set the campaign, then the ad set, then write the ad — with AI to help on the ad itself."
                  availableCount={metaCaps.filter((capability) => capability.available).length}
                  totalCount={metaCaps.length}
                  onSelect={() => choosePlatform("meta")}
                />
              ) : null}
            </s-grid>
          ) : (
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-icon type={platform === "google" ? "search" : "social-ad"} />
              <s-text type="strong">{platform === "google" ? "Google Ads" : "Meta Ads"}</s-text>
            </s-stack>
          )}
        </s-stack>
      </s-section>

      {/* ── STEP 2 — campaign type ────────────────────────────────────── */}
      {platform ? (
        <s-section heading="2. Choose a campaign type">
          <s-stack gap="base">
            <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-300">
              <s-text color="subdued">
                {platform === "google"
                  ? META_ADS_ENABLED
                    ? "Unavailable types show what they are waiting for. Search never needs Merchant Center or Meta."
                    : "Unavailable types show what they are waiting for. Search never needs Merchant Center."
                  : "Meta ads are a single campaign type in AutoAds AI today."}
              </s-text>
              {type && platform === "google" ? (
                <s-button variant="tertiary" onClick={() => setType(null)}>
                  Change
                </s-button>
              ) : null}
            </s-stack>
            <s-grid gridTemplateColumns="@container (inline-size > 560px) 1fr 1fr, 1fr" gap="base">
              {(platform === "google" ? googleCaps : metaCaps).map((capability) => (
                <TypeOption
                  key={capability.type}
                  capability={capability}
                  selected={type === capability.type}
                  onSelect={() => {
                    setType(capability.type);
                    // App promotion lives under Search. Leaving Search with it
                    // chosen goes back to the one objective that is never gated
                    // — NOT the hint, which is applied once and never re-asserted.
                    if (
                      capability.type !== "rsa" &&
                      (objective === "app_promotion" ||
                        objective === "local_store_visits" ||
                        objective === "youtube_reach")
                    ) {
                      setObjective("website_traffic");
                    }
                    setError(null);
                  }}
                />
              ))}
            </s-grid>
          </s-stack>
        </s-section>
      ) : null}

      {/* ── STEP 3 — setup ───────────────────────────────────────────── */}
      {platform && type && selectedCapability ? (
        <s-section heading="3. Set it up">
          <form onSubmit={submit}>
            <s-stack gap="base">
              <s-text color="subdued">
                {`This campaign is created as a draft on ${workspaceName}. Nothing reaches ${platform === "google" ? "Google" : "Meta"} until you launch it — and a launch creates it paused.`}
              </s-text>

              {!selectedCapability.available && selectedCapability.reason ? (
                <s-banner tone="warning" heading={`${selectedCapability.label} is not available yet`}>
                  <s-paragraph>{selectedCapability.reason}</s-paragraph>
                  <AskAssistantButton />
                </s-banner>
              ) : null}

              {error ? <ProblemBanner tone="critical" message={error} /> : null}

              <s-text-field
                label="Campaign name"
                required
                details="Only you see this. It is also the name AutoAds AI gives the campaign on the platform."
                error={fieldError.name ?? undefined}
                value={name}
                onInput={(e) => setName(e.currentTarget.value)}
                maxLength={120}
                placeholder={`${workspaceName} — ${selectedCapability.label}`}
              />

              <s-grid gridTemplateColumns="@container (inline-size > 560px) 1fr 1fr, 1fr" gap="base">
                <s-stack gap="small-200">
                  <TipLabel term="objective">Objective</TipLabel>
                  <s-select
                    label="Objective"
                    labelAccessibilityVisibility="exclusive"
                    required
                    value={objective}
                    onChange={(e) => setObjective(e.currentTarget.value)}
                    details={
                      platform === "google"
                        ? // THE DERIVED VOICE, and only when something really was
                          // derived. `reason` is null unless the crawl produced a
                          // business type, so a workspace nobody has crawled reads
                          // the plain sentence rather than a suggestion wearing
                          // evidence it does not have.
                          objectiveHint.recommended && objectiveHint.reason
                          ? `✨ ${objectiveHint.reason} Website traffic always works; Sales and Leads bid for conversions, so they are checked against this account's conversion tracking when you launch.`
                          : "Website traffic always works. Sales and Leads bid for conversions, so they are checked against this account's conversion tracking when you launch — AutoAds AI does not read your account just to render this form."
                        : "Website traffic launches with no extra setup. Anything a chosen objective still needs is shown below the form."
                    }
                  >
                    {objectives.map((option) => (
                      <s-option
                        key={option.objective}
                        value={option.objective}
                        disabled={!option.availability.available}
                      >
                        {/* A LABEL, NEVER A GATE. The recommended option is
                            named and every other one is still selectable and
                            still launchable — §1's rule is that this hint
                            decides wording and nothing else. `disabled` comes
                            from the platform's own availability, which cannot
                            see the hint at all. Only on an objective this
                            platform can take — a "recommended" option that
                            cannot be chosen reads as a contradiction. */}
                        {`${option.label}${
                          objectiveHint.recommended &&
                          option.objective === objectiveHint.objective &&
                          option.availability.available
                            ? " — recommended"
                            : ""
                        }${
                          !option.availability.available
                            ? platform === "meta"
                              ? " — not supported on Meta yet"
                              : " — not available in AutoAds AI yet"
                            : option.prerequisite
                              ? " — needs setup before launch"
                              : ""
                        }`}
                      </s-option>
                    ))}
                  </s-select>
                  {platform === "google" && UPCOMING_GOOGLE_OBJECTIVES.length > 0 ? (
                    <s-stack gap="small-100">
                      <s-box>
                        <s-button
                          variant="tertiary"
                          icon={whyOpen ? "chevron-up" : "chevron-down"}
                          onClick={() => setWhyOpen((value) => !value)}
                        >
                          Why are some objectives unavailable?
                        </s-button>
                      </s-box>
                      {whyOpen ? (
                        <s-unordered-list>
                          {UPCOMING_GOOGLE_OBJECTIVES.map((upcoming) => (
                            <s-list-item key={upcoming.key}>
                              <s-text type="strong">{upcoming.label}:</s-text> {upcoming.reason}
                            </s-list-item>
                          ))}
                        </s-unordered-list>
                      ) : null}
                    </s-stack>
                  ) : null}
                </s-stack>

                <s-stack gap="small-200">
                  <TipLabel term="daily_budget">Daily budget</TipLabel>
                  <s-text-field
                    label="Daily budget"
                    labelAccessibilityVisibility="exclusive"
                    required
                    details={
                      currency
                        ? `In ${currency}, the connected ad account's currency.`
                        : "In the connected ad account's currency."
                    }
                    error={fieldError.budget ?? undefined}
                    value={budget}
                    onInput={(e) => setBudget(e.currentTarget.value)}
                    placeholder="25"
                    prefix={currency ?? undefined}
                  />
                </s-stack>
              </s-grid>

              {isAppPromotion ? null : (
                <s-stack gap="small-200">
                  <TipLabel term="landing_page" optional>
                    Landing page
                  </TipLabel>
                  <s-url-field
                    label="Landing page"
                    labelAccessibilityVisibility="exclusive"
                    details="Where the ad sends people. Must be a public https address; it defaults to this business's website."
                    value={landingPageUrl}
                    onInput={(e) => setLandingPageUrl(e.currentTarget.value)}
                    placeholder="https://"
                  />
                </s-stack>
              )}

              <s-stack gap="small-200">
                <TipLabel term="target_market" optional>
                  Target market
                </TipLabel>
                {/* A SEARCHABLE list, not a native select. Fifty countries in
                    a native dropdown opens scrolled to the current choice and
                    gives no way to type toward one. The ISO code is both shown
                    and searched, so "GB" finds the United Kingdom — which does
                    not contain its own code in its name. */}
                <SearchableSelect
                  label="Country"
                  value={locationCode || null}
                  onChange={setLocationCode}
                  options={marketOptions}
                  placeholder="Choose later"
                  searchPlaceholder="Search countries…"
                  emptyText="No country matches"
                  details="Chosen per campaign and never guessed. You can leave it now, but a launch will not proceed without one."
                />
              </s-stack>

              {isYoutube ? (
                <>
                  <s-paragraph color="subdued">
                    Google&rsquo;s API cannot create a YouTube Video campaign, so AutoAds AI builds a{" "}
                    <s-text type="strong">Demand Gen campaign shown on YouTube only</s-text> (in-stream, in-feed and
                    Shorts). It <s-text type="strong">bids for clicks</s-text>, not for views or reach. You will write
                    the headlines next and add your logo; the picture is your video.
                  </s-paragraph>
                  <s-grid gridTemplateColumns="@container (inline-size > 560px) 1fr 1fr, 1fr" gap="base">
                    <s-text-field
                      label="Your video on YouTube"
                      required
                      details="Paste the link (youtube.com/watch?v=…, youtu.be/… or a Shorts link). It must be your own video."
                      error={fieldError.youtubeInput ?? undefined}
                      value={youtubeInput}
                      onInput={(e) => setYoutubeInput(e.currentTarget.value)}
                      placeholder="https://www.youtube.com/watch?v=…"
                    />
                    <s-text-field
                      label="Business name"
                      required
                      details="Shown on your ads. Up to 25 characters."
                      error={fieldError.businessName ?? undefined}
                      value={businessName}
                      onInput={(e) => setBusinessName(e.currentTarget.value)}
                      maxLength={25}
                    />
                  </s-grid>
                </>
              ) : null}
              {isLocalStore ? (
                <>
                  <s-paragraph color="subdued">
                    On Google, Local store visits runs as a <s-text type="strong">Performance Max</s-text> campaign
                    aimed at your stores. It uses no keywords. You will write the headlines next and add a landscape
                    image, a square image and your logo. Google takes your store locations from the{" "}
                    <s-text type="strong">Google Business Profile linked in Google Ads</s-text> — AutoAds AI checks that
                    before it launches.
                  </s-paragraph>
                  <s-text-field
                    label="Business name"
                    required
                    details="Shown on your ads. Up to 25 characters."
                    error={fieldError.businessName ?? undefined}
                    value={businessName}
                    onInput={(e) => setBusinessName(e.currentTarget.value)}
                    maxLength={25}
                  />
                </>
              ) : null}
              {isAppPromotion ? (
                <s-paragraph color="subdued">
                  On Google, App promotion runs as an <s-text type="strong">App campaign</s-text>: Google shows your
                  app across Search, Play, YouTube and other places, and it uses no keywords. After this you go
                  straight to writing the app ad.
                </s-paragraph>
              ) : null}
              {isAppPromotion ? (
                <s-grid gridTemplateColumns="@container (inline-size > 560px) 1fr 1fr, 1fr" gap="base">
                  <s-select
                    label="App store"
                    required
                    details="Where your app is published."
                    value={appStore}
                    onChange={(e) =>
                      setAppStore(e.currentTarget.value === "apple_app_store" ? "apple_app_store" : "google_play")
                    }
                  >
                    <s-option value="google_play">Google Play (Android)</s-option>
                    <s-option value="apple_app_store">Apple App Store (iOS)</s-option>
                  </s-select>
                  <s-text-field
                    label="App ID or store link"
                    required
                    details={
                      appStore === "google_play"
                        ? "The package name (com.yourcompany.yourapp), or paste the Play Store link. Google cannot change this after the campaign is created."
                        : "The number in your App Store link (…/id123456789), or paste the link. Google cannot change this after the campaign is created."
                    }
                    error={fieldError.appInput ?? undefined}
                    value={appInput}
                    onInput={(e) => setAppInput(e.currentTarget.value)}
                    placeholder={appStore === "google_play" ? "com.yourcompany.yourapp" : "https://apps.apple.com/app/id123456789"}
                  />
                </s-grid>
              ) : null}

              {platform === "google" && type === "shopping" ? (
                <s-stack gap="small-200">
                  <s-text-field
                    label="Product feed label"
                    required
                    details="Which products to show. Usually your country code (like IN), or the label set on your feed in Merchant Center. If you are not sure, use your country code."
                    error={fieldError.feedLabel ?? undefined}
                    value={feedLabel}
                    onInput={(e) => setFeedLabel(e.currentTarget.value)}
                    maxLength={20}
                    placeholder="IN"
                  />
                  {/* A SUGGESTION the user accepts with a tap, never a silent default:
                      a feed with a custom label would otherwise show no products. */}
                  {suggestedFeedLabel && feedLabel.trim() !== suggestedFeedLabel ? (
                    <s-box>
                      <s-button variant="tertiary" onClick={() => setFeedLabel(suggestedFeedLabel)}>
                        {`Use “${suggestedFeedLabel}” (your target market's country code)`}
                      </s-button>
                    </s-box>
                  ) : null}
                  <FeedLabelHelp />
                </s-stack>
              ) : null}

              {/* The chosen objective's own sentence: why it cannot be chosen
                  (Leads on Meta), or what its LAUNCH will still need (Sales on
                  Meta: a Pixel). Selection is never blocked by the latter. */}
              {(() => {
                const chosen = objectives.find((option) => option.objective === objective);
                if (!chosen) return null;
                if (!chosen.availability.available) {
                  return (
                    <s-banner
                      tone="warning"
                      heading={
                        platform === "meta"
                          ? `${chosen.label} is not supported on Meta yet`
                          : `${chosen.label} is unavailable`
                      }
                    >
                      <s-paragraph>{chosen.availability.reason}</s-paragraph>
                      <AskAssistantButton />
                    </s-banner>
                  );
                }
                if (chosen.prerequisite) {
                  return (
                    <s-banner tone="info" heading={`${chosen.label} needs a Meta Pixel before it can launch`}>
                      <s-paragraph>{chosen.prerequisite}</s-paragraph>
                    </s-banner>
                  );
                }
                return null;
              })()}

              <s-stack direction="inline" gap="small-300" alignItems="center">
                <s-button
                  type="submit"
                  variant="primary"
                  icon="rocket"
                  loading={pending}
                  disabled={!selectedCapability.available}
                  accessibilityLabel={pending ? "Creating the campaign…" : undefined}
                >
                  Create campaign
                </s-button>
                <s-button variant="tertiary" href="/app/campaigns">
                  Cancel
                </s-button>
                <s-text color="subdued">Next: review and launch. Campaigns are always created paused.</s-text>
              </s-stack>
            </s-stack>
          </form>
        </s-section>
      ) : null}
    </s-stack>
  );
}

function PlatformOption({
  icon,
  title,
  body,
  availableCount,
  totalCount,
  onSelect,
}: {
  icon: "search" | "social-ad";
  title: string;
  body: string;
  availableCount: number;
  totalCount: number;
  onSelect: () => void;
}) {
  return (
    <s-clickable onClick={onSelect} padding="base" border="base" borderRadius="base" background="subdued">
      <s-stack gap="small-300">
        <s-icon type={icon} />
        <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-200">
          <s-heading>{title}</s-heading>
          <s-badge tone={availableCount > 0 ? "success" : "neutral"}>
            {availableCount}/{totalCount} available
          </s-badge>
        </s-stack>
        <s-text color="subdued">{body}</s-text>
        <s-stack direction="inline" gap="small-100" alignItems="center">
          <s-text type="strong">Choose</s-text>
          <s-icon type="arrow-right" size="small" />
        </s-stack>
      </s-stack>
    </s-clickable>
  );
}

function TypeOption({
  capability,
  selected,
  onSelect,
}: {
  capability: CampaignCapability;
  selected: boolean;
  onSelect: () => void;
}) {
  const disabled = !capability.available;
  const glyph = capability.platform === "meta" ? "social-ad" : capability.type === "rsa" ? "search" : "product-list";

  const info: GlossaryId | null =
    capability.type === "rsa"
      ? "search_campaign"
      : capability.type === "shopping"
        ? "shopping_campaign"
        : capability.type === "pmax"
          ? "performance_max"
          : null;

  // CHANGED 2026-12-07 (user request): the WHOLE card is the click target, not only the
  // name. The card is a two-column grid: the `s-clickable` fills the first column (icon,
  // name, badge and the visible reason); the info tip sits in the second column, OUTSIDE
  // the clickable, so it stays its own control and is never a button nested in a button.
  return (
    <s-box border="base" borderRadius="base" background={selected ? "subdued" : "transparent"}>
      <s-grid gridTemplateColumns="1fr auto" alignItems="start">
        <s-clickable onClick={onSelect} disabled={disabled} accessibilityLabel={capability.label} padding="base" borderRadius="base">
          <s-stack gap="small-300">
            <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-300">
              <s-stack direction="inline" alignItems="center" gap="small-200">
                <s-icon type={glyph} tone={disabled ? undefined : "info"} color={disabled ? "subdued" : undefined} />
                <s-text type="strong" color={disabled ? "subdued" : "base"}>
                  {capability.label}
                </s-text>
              </s-stack>
              {selected ? (
                <s-badge tone="info" icon="check">
                  Selected
                </s-badge>
              ) : disabled ? (
                <s-badge tone="neutral">Unavailable</s-badge>
              ) : null}
            </s-stack>

            {/* THE REASON RENDERS VISIBLY, never in a tooltip — the rule every gated
                control in this project follows. */}
            <s-text color="subdued">
              {capability.available
                ? capability.platform === "google"
                  ? "Ready to build on the connected Google Ads account."
                  : "Ready to build on the connected Meta ad account and Page."
                : capability.reason}
            </s-text>
          </s-stack>
        </s-clickable>
        {info ? (
          <s-box padding="small">
            <GlossaryTip term={info} />
          </s-box>
        ) : null}
      </s-grid>
    </s-box>
  );
}
