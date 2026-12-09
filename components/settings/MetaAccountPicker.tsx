"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { SelectableRow } from "./SelectableRow";
import { utcDay } from "./connection-tone";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Phase 6: rebuilt in Polaris web components from the SaaS
// `components/pages/Workspace/MetaAccountPicker.tsx`. The types, helpers, state and
// handlers are the SaaS code unchanged; only the markup is redrawn (CLAUDE.md §1).
// Forced changes: no `workspaceId` prop; the routes are `/api/connections/meta/...` (S3,
// App Bridge adds the session token); after a clean save it returns to `/app/settings`.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The Meta asset picker: ad account, Facebook Page and (optional) Pixel.
 *
 * ── ONE CLICK LOADS ALL THREE ──
 *
 * "Load Meta assets" reads the ad accounts and Pages in parallel. Pixels are
 * listed PER AD ACCOUNT, so once an account is known (the stored one, or the
 * one the merchant picks) its Pixels are read automatically beside the Page
 * compatibility check — there is no second load button. All three are saved by
 * ONE Save: the ad account and Page first (the route verifies the pair), then
 * the Pixel, which the Pixels route re-verifies against the now-saved account.
 *
 * The Pixel is optional: Traffic needs none, Sales needs one. That rule lives
 * in the launch gate (`metaObjectiveAvailability`), not here.
 *
 * ── WHY THE LISTS ARE FETCHED ON A CLICK, NOT ON PAGE LOAD ──
 *
 * Both lists are live Graph reads, metered per workspace (§3.6.5). Two rules
 * meet here and they point the same way:
 *
 *   · **"GET never spends money; no API call on page load."** Rendering this
 *     page must not consume a workspace's Graph allowance — a merchant who
 *     opens it to check what is connected has not asked for two reads.
 *   · **No data fetching inside a React effect** (D24). The Google picker's
 *     first version did exactly that and lint refused it, correctly.
 *
 * So the fetch is an explicit, user-initiated action, and the page it lives on
 * is a server component that reads only the stored connection. That is the one
 * place this picker differs from `GoogleAccountPicker`, where the list is
 * loaded on the server and passed in as a prop.
 *
 * ── NO CREDENTIAL, AND NO TRANSPORT MODULE, IN THIS BUNDLE ──
 *
 * The row shapes below are declared locally rather than imported from
 * `lib/meta-ads/api` — deliberately, and asserted by a boundary test: a client
 * component must not import the Graph transport at all. What is typed here is
 * the ROUTE'S JSON contract, which is what this component actually consumes.
 *
 * ── BOTH IDS ARE SAVED IN ONE CALL ──
 *
 * A Meta ad needs an ad account AND a Page, and the route verifies both against
 * the credential before storing either. So this form submits them together and
 * refuses to submit half of one.
 *
 * A FAILED READ IS NOT A FINDING: when `readable` is false the panel says we
 * could not ask, and why, rather than rendering an empty list — "Meta did not
 * answer" and "you have no ad accounts" are different facts with different
 * fixes. An empty list that WAS readable says so in its own words.
 */

interface PickerBusiness {
  id: string;
  name: string | null;
}

interface PickerStatus {
  label: string;
  blocking: boolean;
  message: string;
}

interface PickerAccount {
  id: string;
  accountId: string;
  name: string | null;
  currencyCode: string | null;
  timeZone: string | null;
  status: number | null;
  /** The Business Meta says owns the account; null for a personal ad account. */
  business: PickerBusiness | null;
  /** Meta's status, named by the SERVER — this component never interprets the number. */
  statusVerdict: PickerStatus | null;
}

interface PickerPage {
  id: string;
  name: string | null;
  business: PickerBusiness | null;
}

/** The server's verdict for one Page against the chosen ad account. */
interface PageVerdict {
  pageId: string;
  verdict: "compatible" | "incompatible" | "unconfirmed";
  relationship: string;
  message: string;
}

interface CompatibilityResponse {
  readable?: boolean;
  reason?: string | null;
  error?: string;
  compatibility?: { adAccountId: string; status: PickerStatus | null; pages: PageVerdict[] };
}

/** `Pixelfex Art · 2076877153266896` — the id is shown because two businesses can share a name. */
function businessLabel(business: PickerBusiness | null): string {
  return business ? `${business.name ?? "Unnamed business"} · ${business.id}` : "Personal ad account (no Meta business)";
}

interface AccountsResponse {
  accounts?: PickerAccount[];
  readable?: boolean;
  reason?: string | null;
  selectedAdAccountId?: string | null;
  error?: string;
}

interface PagesResponse {
  pages?: PickerPage[];
  readable?: boolean;
  reason?: string | null;
  selectedPageId?: string | null;
  error?: string;
}

interface PickerPixel {
  id: string;
  name: string | null;
  lastFiredTime: string | null;
  unavailable: boolean;
}

interface PixelsResponse {
  pixels?: PickerPixel[];
  readable?: boolean;
  reason?: string | null;
  selectedPixelId?: string | null;
  error?: string;
}

/** The Pixel list for ONE ad account, so a stale answer for another is never shown. */
interface LoadedPixels {
  adAccountId: string;
  readable: boolean;
  reason: string | null;
  pixels: PickerPixel[];
}

interface Loaded {
  accounts: PickerAccount[];
  accountsReadable: boolean;
  accountsReason: string | null;
  pages: PickerPage[];
  pagesReadable: boolean;
  pagesReason: string | null;
}

export function MetaAccountPicker({
  selectedAdAccountId,
  selectedPageId,
  selectedPixelId,
}: {
  selectedAdAccountId: string | null;
  selectedPageId: string | null;
  /** The stored Pixel — already null unless it was verified for the stored ad account. */
  selectedPixelId: string | null;
}) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // The stored id has no `act_` prefix; the rows use Meta's `act_<id>` form.
  // Normalised so the saved account shows as selected.
  const [adAccountId, setAdAccountId] = useState(
    selectedAdAccountId ? `act_${selectedAdAccountId.replace(/^act_/, "")}` : "",
  );
  const [pageId, setPageId] = useState(selectedPageId ?? "");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saveWarnings, setSaveWarnings] = useState<string[]>([]);
  // The chosen ad account's verdict for every Page, read from the server on
  // the merchant's click (never on mount).
  const [compat, setCompat] = useState<{ adAccountId: string; pages: Map<string, PageVerdict>; status: PickerStatus | null } | null>(null);
  const [compatLoading, setCompatLoading] = useState(false);
  const [compatReason, setCompatReason] = useState<string | null>(null);
  // The chosen ad account's Pixels, read automatically when the account is known.
  const [pixelId, setPixelId] = useState(selectedPixelId ?? "");
  const [pixels, setPixels] = useState<LoadedPixels | null>(null);
  const [pixelsLoading, setPixelsLoading] = useState(false);
  // The account whose Pixels were asked for LAST: an older answer is ignored.
  const pixelsFor = useRef<string | null>(null);

  const savedAccount = selectedAdAccountId ? `act_${selectedAdAccountId.replace(/^act_/, "")}` : null;

  async function loadPixels(accountId: string) {
    pixelsFor.current = accountId;
    setPixelsLoading(true);
    const res = await fetch(
      `/api/connections/meta/pixels?adAccountId=${encodeURIComponent(accountId)}`,
    ).catch(() => null);
    const body = (await res?.json().catch(() => null)) as PixelsResponse | null;
    if (pixelsFor.current !== accountId) return;
    setPixelsLoading(false);
    const list = body?.readable ? (body.pixels ?? []) : [];
    setPixels({
      adAccountId: accountId,
      readable: body?.readable === true,
      reason: body?.error ?? body?.reason ?? (body ? null : "Meta could not be asked for this ad account's Pixels."),
      pixels: list,
    });
    // Keep a choice that is still on this account's list; otherwise fall back
    // to the stored Pixel (only ever set for the stored account), else none.
    setPixelId((current) =>
      list.some((pixel) => pixel.id === current && !pixel.unavailable) ? current : (body?.selectedPixelId ?? ""),
    );
  }

  async function checkCompatibility(accountId: string, currentPageId: string) {
    setCompatLoading(true);
    setCompatReason(null);
    const res = await fetch(
      `/api/connections/meta/compatibility?adAccountId=${encodeURIComponent(accountId)}`,
    ).catch(() => null);
    const body = (await res?.json().catch(() => null)) as CompatibilityResponse | null;
    setCompatLoading(false);
    if (!body?.compatibility) {
      setCompat(null);
      setCompatReason(body?.error ?? body?.reason ?? "Meta could not be asked which Pages work with this ad account.");
      return;
    }
    const pages = new Map(body.compatibility.pages.map((page) => [page.pageId, page]));
    setCompat({ adAccountId: accountId, pages, status: body.compatibility.status });
    // A Page Meta says cannot work with the new account is un-chosen, not kept.
    if (pages.get(currentPageId)?.verdict === "incompatible") setPageId("");
  }

  function chooseAccount(accountId: string) {
    setAdAccountId(accountId);
    setSaved(false);
    // A Pixel belongs to one ad account, so a new account starts with none chosen.
    if (accountId !== adAccountId) setPixelId("");
    void checkCompatibility(accountId, pageId);
    void loadPixels(accountId);
  }

  async function load() {
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    setSaved(false);

    // Both lists in parallel — they are independent reads, and a merchant
    // needs both to finish the step.
    const [accountsRes, pagesRes] = await Promise.all([
      fetch("/api/connections/meta/accounts"),
      fetch("/api/connections/meta/pages"),
    ]);

    const accountsBody = (await accountsRes.json().catch(() => null)) as AccountsResponse | null;
    const pagesBody = (await pagesRes.json().catch(() => null)) as PagesResponse | null;

    setLoading(false);

    // An auth or access failure has no list to render at all — that is a hard
    // error, distinct from "Meta would not answer".
    if (accountsBody?.error || pagesBody?.error) {
      setLoadError(accountsBody?.error ?? pagesBody?.error ?? "Could not read from Meta.");
      return;
    }

    setLoaded({
      accounts: accountsBody?.accounts ?? [],
      accountsReadable: accountsBody?.readable === true,
      accountsReason: accountsBody?.reason ?? null,
      pages: pagesBody?.pages ?? [],
      pagesReadable: pagesBody?.readable === true,
      pagesReason: pagesBody?.reason ?? null,
    });

    // Pre-select whatever is already stored, so re-picking one does not clear
    // the other.
    const storedAccount = accountsBody?.selectedAdAccountId
      ? `act_${String(accountsBody.selectedAdAccountId).replace(/^act_/, "")}`
      : null;
    if (storedAccount) setAdAccountId(storedAccount);
    if (pagesBody?.selectedPageId) setPageId(pagesBody.selectedPageId);
    // The stored pair is re-checked too, so an existing selection shows whether it still works.
    const accountToCheck = storedAccount ?? (adAccountId || null);
    if (accountToCheck && accountsBody?.readable) {
      void checkCompatibility(accountToCheck, pagesBody?.selectedPageId ?? pageId);
      // …and its Pixels, in the same click.
      void loadPixels(accountToCheck);
    }
  }

  async function save() {
    setSaving(true);
    setSaveError(null);
    setSaved(false);

    const res = await fetch("/api/connections/meta/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ adAccountId, pageId }),
    });
    const body = (await res.json().catch(() => null)) as { error?: string; warnings?: string[] } | null;

    if (!res.ok) {
      setSaving(false);
      setSaveError(body?.error ?? "Could not save that ad account and Page.");
      return;
    }

    // THE PIXEL, now that its ad account is the saved one — the Pixels route
    // re-reads that account's list before storing, so nothing is trusted here.
    const pixelUnchanged = adAccountId === savedAccount && pixelId === (selectedPixelId ?? "");
    if (!pixelUnchanged && (pixelId || selectedPixelId)) {
      const pixelRes = await fetch("/api/connections/meta/pixels", {
        method: pixelId ? "POST" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: pixelId ? JSON.stringify({ pixelId }) : undefined,
      }).catch(() => null);
      const pixelBody = (await pixelRes?.json().catch(() => null)) as { error?: string } | null;
      if (!pixelRes?.ok) {
        setSaving(false);
        setSaved(true);
        setSaveError(
          `Your ad account and Page were saved, but the Pixel was not: ${pixelBody?.error ?? "Meta could not be reached."}`,
        );
        router.refresh();
        return;
      }
    }

    setSaving(false);
    setSaved(true);
    // Saved, but Meta reports something that will block a launch (an unpaid
    // balance, say): stay here and say so rather than moving on silently.
    if (body?.warnings?.length) {
      setSaveWarnings(body.warnings);
      router.refresh();
      return;
    }
    router.push("/app/settings");
    router.refresh();
  }

  const chosenVerdict = compat && compat.adAccountId === adAccountId ? compat.pages.get(pageId) ?? null : null;
  // Both ids, and never a pair Meta says cannot work together.
  const canSave =
    adAccountId.trim().length > 0 && pageId.trim().length > 0 && !saving && !compatLoading && !pixelsLoading && chosenVerdict?.verdict !== "incompatible";

  const accountPixels = pixels && pixels.adAccountId === adAccountId ? pixels : null;
  const chosenAccount = loaded?.accounts.find((account) => account.id === adAccountId) ?? null;
  const chosenPage = loaded?.pages.find((page) => page.id === pageId) ?? null;
  const chosenPixel = accountPixels?.pixels.find((pixel) => pixel.id === pixelId) ?? null;

  // Ad accounts grouped by the Business that owns them, so a merchant who
  // manages several businesses sees which context each account belongs to.
  const accountGroups = (loaded?.accounts ?? []).reduce<{ key: string; label: string; accounts: PickerAccount[] }[]>((groups, account) => {
    const key = account.business?.id ?? "personal";
    const group = groups.find((g) => g.key === key);
    if (group) group.accounts.push(account);
    else groups.push({ key, label: businessLabel(account.business), accounts: [account] });
    return groups;
  }, []);

  return (
    <s-stack gap="large">
      {loaded === null ? (
        <s-section heading="Load your Meta assets">
          <s-stack gap="base">
            <s-paragraph>
              <s-text color="subdued">
                Your ad accounts, Facebook Pages and Meta Pixels are read from Meta when you ask — opening this page does not use any of this workspace&apos;s Meta allowance.
              </s-text>
            </s-paragraph>
            <s-box>
              <s-button
                variant="primary"
                onClick={() => void load()}
                disabled={loading}
                loading={loading}
              >
                Load Meta assets
              </s-button>
            </s-box>
            {loadError ? (
              <s-banner tone="critical">
                <s-paragraph>{loadError}</s-paragraph>
                <AskAssistantButton text={loadError} />
              </s-banner>
            ) : null}
          </s-stack>
        </s-section>
      ) : (
        <>
          <s-section>
            <s-stack gap="base">
              <s-stack gap="small-200">
                <s-heading>Ad account</s-heading>
                <s-text color="subdued">
                  This is where Meta bills your ad spend. Choose the account you pay from — usually the one under your business name. If you are not sure, ask whoever manages billing.
                </s-text>
              </s-stack>
              {loaded.accountsReadable ? (
                loaded.accounts.length > 0 ? (
                  <s-stack gap="base">
                    {accountGroups.map((group) => (
                      <s-stack key={group.key} gap="small-200">
                        <s-text color="subdued" type="strong">
                          {group.key === "personal" ? group.label : `Business: ${group.label}`}
                        </s-text>
                        <s-stack gap="small-200">
                          {group.accounts.map((account) => (
                            <s-stack key={account.id} gap="small-300">
                              <SelectableRow
                                title={account.name ?? account.id}
                                subtitle={[
                                  account.id,
                                  account.currencyCode,
                                  account.timeZone,
                                  account.statusVerdict && account.status !== 1 ? account.statusVerdict.label : null,
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                                selected={adAccountId === account.id}
                                onSelect={() => chooseAccount(account.id)}
                              />
                              {account.statusVerdict?.message ? (
                                <s-text tone={account.statusVerdict.blocking ? "critical" : "warning"}>
                                  {account.statusVerdict.blocking ? "Launch blocked: " : ""}
                                  {account.statusVerdict.message}
                                </s-text>
                              ) : null}
                            </s-stack>
                          ))}
                        </s-stack>
                      </s-stack>
                    ))}
                  </s-stack>
                ) : (
                  <s-banner tone="warning" heading="Meta returned no ad accounts">
                    <s-paragraph>
                      Meta returned no ad accounts for this connection. If you do have one,
                      reconnect and make sure the ads permission stays enabled.
                    </s-paragraph>
                    <AskAssistantButton />
                  </s-banner>
                )
              ) : (
                <s-banner tone="warning" heading="Your ad accounts could not be read">
                  <s-paragraph>
                    {loaded.accountsReason ??
                      "This app could not read your ad accounts from Meta. Nothing has been concluded about your account — try again shortly."}
                  </s-paragraph>
                  <AskAssistantButton />
                </s-banner>
              )}
            </s-stack>
          </s-section>

          <s-section>
            <s-stack gap="base">
              <s-stack gap="small-200">
                <s-heading>Facebook Page</s-heading>
                <s-text color="subdued">
                  Your ad is shown as coming from this Facebook Page (people see its name and picture). Choose your business&apos;s own Page. It has to be one this ad account is allowed to advertise for — pages that are not are greyed out with the reason.
                </s-text>
              </s-stack>
              {loaded.pagesReadable ? (
                loaded.pages.length > 0 ? (
                  <>
                    {!adAccountId ? (
                      <s-text color="subdued">
                        Choose an ad account first — Meta then says which of these Pages it can run ads from.
                      </s-text>
                    ) : compatLoading ? (
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        <s-spinner accessibilityLabel="Checking" size="base" />
                        <s-text color="subdued">Asking Meta which Pages work with this ad account…</s-text>
                      </s-stack>
                    ) : compatReason ? (
                      <s-banner tone="warning" heading="Compatibility could not be checked">
                        <s-paragraph>
                          {compatReason} You can still save; Meta checks the pair again before anything is launched.
                        </s-paragraph>
                        <AskAssistantButton />
                      </s-banner>
                    ) : null}
                    <s-stack gap="small-200">
                      {loaded.pages.map((page) => {
                        const verdict = compat && compat.adAccountId === adAccountId ? compat.pages.get(page.id) ?? null : null;
                        const incompatible = verdict?.verdict === "incompatible";
                        return (
                          <s-stack key={page.id} gap="small-300">
                            <SelectableRow
                              title={page.name ?? page.id}
                              subtitle={`${page.id} · ${page.business ? `owned by ${businessLabel(page.business)}` : "not in a Meta business"}`}
                              selected={pageId === page.id}
                              disabled={incompatible || compatLoading}
                              actionLabel={incompatible ? "Not compatible" : "Use this"}
                              onSelect={() => setPageId(page.id)}
                            />
                            {verdict ? (
                              <s-text
                                tone={
                                  verdict.verdict === "compatible"
                                    ? "success"
                                    : verdict.verdict === "incompatible"
                                      ? "critical"
                                      : "warning"
                                }
                              >
                                {verdict.verdict === "compatible" ? "Works with this ad account. " : verdict.verdict === "incompatible" ? "Cannot be used with this ad account. " : "Not confirmed. "}
                                {verdict.message}
                              </s-text>
                            ) : null}
                          </s-stack>
                        );
                      })}
                    </s-stack>
                  </>
                ) : (
                  <s-banner tone="warning" heading="Meta returned no Pages">
                    <s-paragraph>
                      {loaded.pagesReason ??
                        "Meta returned no Pages for this connection. If you do administer a Page, reconnect and make sure the Pages permission stays enabled."}
                    </s-paragraph>
                    <AskAssistantButton />
                  </s-banner>
                )
              ) : (
                <s-banner tone="warning" heading="Your Pages could not be read">
                  <s-paragraph>
                    {loaded.pagesReason ??
                      "This app could not read your Pages from Meta. Nothing has been concluded about your account — try again shortly."}
                  </s-paragraph>
                  <AskAssistantButton />
                </s-banner>
              )}
            </s-stack>
          </s-section>

          <s-section>
            <s-stack gap="base">
              <s-stack gap="small-200">
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-heading>Meta Pixel</s-heading>
                  <s-badge tone="neutral">Optional for Traffic · required for Sales</s-badge>
                </s-stack>
                <s-text color="subdued">
                  A Pixel is a small tracking code on your website that tells Meta when someone buys. You only need it for Sales campaigns. Skip it for Website traffic — you can add it later.
                </s-text>
              </s-stack>
              {!adAccountId ? (
                <s-text color="subdued">
                  Choose an ad account — its Pixels load automatically.
                </s-text>
              ) : pixelsLoading || !accountPixels ? (
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-spinner accessibilityLabel="Reading Pixels" size="base" />
                  <s-text color="subdued">Reading this ad account&apos;s Pixels from Meta…</s-text>
                </s-stack>
              ) : accountPixels.readable && accountPixels.pixels.length > 0 ? (
                <s-stack gap="small-200">
                  <SelectableRow
                    title="No Pixel"
                    subtitle="Website traffic campaigns only"
                    selected={pixelId === ""}
                    onSelect={() => setPixelId("")}
                  />
                  {accountPixels.pixels.map((pixel) => (
                    <s-stack key={pixel.id} gap="small-300">
                      <SelectableRow
                        title={pixel.name ?? `Pixel ${pixel.id}`}
                        subtitle={[
                          pixel.id,
                          // TRANSIENT, shown and discarded: never stored.
                          pixel.lastFiredTime ? `last event ${utcDay(pixel.lastFiredTime)}` : "no event recorded yet",
                        ].join(" · ")}
                        selected={pixelId === pixel.id}
                        disabled={pixel.unavailable}
                        onSelect={() => setPixelId(pixel.id)}
                      />
                      {pixel.unavailable ? (
                        <s-text color="subdued">
                          Meta reports this Pixel as unavailable, so it cannot be used.
                        </s-text>
                      ) : !pixel.lastFiredTime ? (
                        <s-text color="subdued">
                          Meta has not recorded an event from this Pixel. Sales cannot optimise until it is
                          installed on your site and firing.
                        </s-text>
                      ) : null}
                    </s-stack>
                  ))}
                </s-stack>
              ) : (
                <s-banner
                  tone="warning"
                  heading={accountPixels.readable ? "No Pixels for this ad account" : "Pixels could not be read"}
                >
                  <s-paragraph>
                    {accountPixels.reason ?? "Meta did not return a Pixel list."} You can still save the ad account
                    and Page — only Sales needs a Pixel.
                  </s-paragraph>
                  <s-button slot="secondary-actions" onClick={() => void loadPixels(adAccountId)}>
                    Try again
                  </s-button>
                  <AskAssistantButton />
                </s-banner>
              )}
            </s-stack>
          </s-section>

          <s-section>
            <s-stack gap="base">
              <s-box padding="base" background="subdued" borderRadius="base">
                <s-grid gridTemplateColumns="repeat(auto-fit, minmax(12rem, 1fr))" gap="base">
                  {[
                    ["Ad account", chosenAccount?.name ?? (adAccountId || "Not chosen")],
                    ["Facebook Page", chosenPage?.name ?? (pageId || "Not chosen")],
                    ["Meta Pixel", chosenPixel ? (chosenPixel.name ?? `Pixel ${chosenPixel.id}`) : pixelId || "None — Traffic only"],
                  ].map(([label, value]) => (
                    <s-stack key={label} gap="none">
                      <s-text color="subdued">{label}</s-text>
                      <s-text type="strong">{value}</s-text>
                    </s-stack>
                  ))}
                </s-grid>
              </s-box>

              {saveError ? (
                <s-banner tone="critical">
                  <s-paragraph>{saveError}</s-paragraph>
                  <AskAssistantButton text={saveError} />
                </s-banner>
              ) : null}
              {saved && saveWarnings.length === 0 && !saveError ? (
                <s-banner tone="success" heading="Saved">
                  <s-paragraph>
                    Meta confirmed this connection can manage that ad account and use that Page
                    {pixelId ? ", and the Pixel is one that ad account can use" : ""}.
                  </s-paragraph>
                </s-banner>
              ) : null}
              {saved && saveWarnings.length > 0 ? (
                <s-banner tone="warning" heading="Saved — but Meta reports a problem that will block launching">
                  <s-unordered-list>
                    {saveWarnings.map((warning) => (
                      <s-list-item key={warning}>{warning}</s-list-item>
                    ))}
                  </s-unordered-list>
                  <AskAssistantButton />
                </s-banner>
              ) : null}

              <s-divider />
              <s-stack direction="inline" gap="base" alignItems="center">
                <s-button
                  variant="primary"
                  onClick={() => void save()}
                  disabled={!canSave}
                  loading={saving}
                >
                  {saving ? "Saving…" : "Save selection"}
                </s-button>
                <s-button
                  variant="tertiary"
                  onClick={() => void load()}
                  disabled={loading || saving}
                  loading={loading}
                >
                  {loading ? "Reloading…" : "Reload from Meta"}
                </s-button>
                {/* The reason the button is disabled, rendered visibly — a Meta ad
                    needs both, and the route refuses half of one anyway. */}
                {!canSave && !saving ? (
                  <s-text color="subdued">
                    {chosenVerdict?.verdict === "incompatible"
                      ? "Meta says that Page cannot be used with this ad account — choose another."
                      : compatLoading || pixelsLoading
                        ? "Checking with Meta…"
                        : "Choose both an ad account and a Page to save."}
                  </s-text>
                ) : null}
              </s-stack>
            </s-stack>
          </s-section>
        </>
      )}
    </s-stack>
  );
}
