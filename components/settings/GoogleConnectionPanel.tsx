"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ConfirmModal } from "@/components/polaris/ConfirmModal";
import {
  ActionBar,
  ConnectionIdentity,
  ConnectionNote,
  ConnectionStatusBadge,
  InlineReason,
  PlatformIcon,
  PlatformTitle,
  TechnicalDetails,
} from "./ConnectionChrome";
import { formatAdsCustomerId, merchantTone, utcStamp } from "./connection-tone";
import type { PublicGoogleConnection } from "@/lib/workspace/serialize";
import type { GoogleConnectionView } from "@/lib/workspace/connection-state";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 6) from ../adpilot-saas/components/pages/Workspace/
// GoogleConnectionPanel.tsx. State, handlers and wording are the SaaS's. Changed only
// where the conversion forces it:
//   · S3: no `workspaceId` prop; the routes are /api/connections/google/* and the
//     workspace comes from the App Bridge session token on every fetch.
//   · S7: `start` returns `{ launchUrl }` (a 60-second single-use ticket) and the
//     consent screen opens in the TOP frame with `window.open(launchUrl, "_top")`;
//     the admin iframe can never show Google's consent page.
//   · Polaris markup: Card → s-section, Alert → s-banner, Modal → ConfirmModal,
//     the `title` hover hints → s-tooltip, the manual-entry `<details>` → an
//     s-button toggling an s-box (Polaris has no disclosure element).
// ─────────────────────────────────────────────────────────────────────────────

interface Props {
  connection: PublicGoogleConnection | null;
  view: GoogleConnectionView;
}

/**
 * Google Ads connection controls.
 *
 * THE COMPONENT RENDERS WHAT `describeGoogleConnection` RETURNED AND DECIDES
 * NOTHING. Every headline, every reason and every enable/disable comes from
 * that pure function, so the reason shown and the reason computed cannot drift
 * — the `available`/`reason` discipline both reference projects arrived at.
 *
 * "Last checked" renders fixed, unambiguous UTC text (`utcStamp`), which the
 * server and the browser produce identically — a locale-formatted timestamp
 * mismatches on hydration and leaves the panel's buttons dead.
 */
export function GoogleConnectionPanel({ connection, view }: Props) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  async function start(flow: "google_ads" | "google_merchant", chooseAccount = false) {
    setBusy(flow);
    setError(null);
    setNotice(null);

    const res = await fetch(`/api/connections/google/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(chooseAccount ? { flow, chooseAccount: true } : { flow }),
    });
    const body = (await res.json().catch(() => null)) as
      | { launchUrl?: string; error?: string }
      | null;

    if (!res.ok || !body?.launchUrl) {
      setBusy(null);
      setError(body?.error ?? "Could not start the connection.");
      return;
    }
    // A full TOP-LEVEL navigation, not a fetch: the consent screen is a page, and a
    // fetch that followed the redirect could not render it. `_top` (S7): Google
    // refuses to be framed, so it opens outside the admin iframe.
    window.open(body.launchUrl, "_top");
  }

  async function verify() {
    setBusy("verify");
    setError(null);
    setNotice(null);

    const res = await fetch(`/api/connections/google/verify`, {
      method: "POST",
    });
    const body = (await res.json().catch(() => null)) as
      | { verified?: boolean; reason?: string; error?: string }
      | null;

    setBusy(null);

    if (!res.ok) {
      setError(body?.error ?? "Could not check the connection.");
      return;
    }
    setNotice(
      body?.verified
        ? "Checked just now — this connection is working."
        : (body?.reason ?? "This connection could not be used."),
    );
    router.refresh();
  }

  async function disconnect(scope: "all" | "merchant") {
    setBusy(`disconnect:${scope}`);
    setError(null);
    setNotice(null);

    const res = await fetch(`/api/connections/google/disconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope }),
    });
    const body = (await res.json().catch(() => null)) as
      | { note?: string; error?: string }
      | null;

    setBusy(null);

    if (!res.ok) {
      setError(body?.error ?? "Could not disconnect.");
      return;
    }
    setNotice(body?.note ?? "Disconnected.");
    router.refresh();
  }

  const chosen = connection !== null && connection.customerId.length > 0;

  // Only ONE primary button, and only when something needs doing: a dead grant
  // makes Reconnect primary; a connection with no account makes the picker
  // primary. A healthy connection has no primary action at all.
  const reconnect = (
    <>
      <s-button
        // Visible even when healthy: a merchant who connected the wrong Google
        // account, or whose access was changed, needs to find this without first
        // breaking something. Primary only when the grant is actually dead.
        variant={view.needsReconnect ? "primary" : "secondary"}
        // Same Google account: consent again, no chooser. A reconnect is a FULL
        // RE-CONSENT and replaces the recorded permissions — it never merges the
        // old ones in. Switching to another account is its own button.
        onClick={() => void start("google_ads")}
        disabled={busy !== null}
        loading={busy === "google_ads"}
        interestFor="google-reauthenticate-hint"
      >
        Re-authenticate
      </s-button>
      <s-tooltip id="google-reauthenticate-hint">
        Approve access again with the Google account you are signed in to.
      </s-tooltip>
    </>
  );

  // `chooseAccount`: Google shows its account chooser first, so a DIFFERENT
  // Google account can be used. The Ads account is chosen again afterwards.
  const switchAccount = (
    <>
      <s-button
        variant="secondary"
        onClick={() => void start("google_ads", true)}
        disabled={busy !== null}
        interestFor="google-switch-account-hint"
      >
        Switch Google account
      </s-button>
      <s-tooltip id="google-switch-account-hint">
        Sign in with a different Google account, then choose its Ads account.
      </s-tooltip>
    </>
  );

  return (
    <s-section accessibilityLabel="Google Ads">
      <s-stack gap="base">
        <s-grid gridTemplateColumns="auto 1fr auto" gap="base" alignItems="start">
          <PlatformIcon platform="google" />
          <PlatformTitle name="Google Ads" role="Required for Google campaigns" />
          <ConnectionStatusBadge
            headline={view.headline}
            needsReconnect={view.needsReconnect}
            needsAttention={view.needsAttention}
            connected={chosen && !view.needsAttention}
          />
        </s-grid>
        <s-paragraph>{view.detail}</s-paragraph>

        {connection && chosen ? (
          <>
            <ConnectionIdentity
              items={[
                {
                  label: "Ads account",
                  value: connection.accountName ?? formatAdsCustomerId(connection.customerId),
                  sub: connection.accountName
                    ? formatAdsCustomerId(connection.customerId)
                    : null,
                },
                ...(connection.loginCustomerId
                  ? [
                      {
                        label: "Managed through",
                        value: formatAdsCustomerId(connection.loginCustomerId),
                        sub: "Manager account",
                      },
                    ]
                  : []),
              ]}
            />
            <TechnicalDetails
              rows={[
                { label: "Customer ID", value: connection.customerId },
                ...(connection.loginCustomerId
                  ? [{ label: "Manager ID", value: connection.loginCustomerId }]
                  : []),
                {
                  label: "Permissions granted",
                  // AS GRANTED by Google, not as requested — so a scope withdrawn
                  // in the Google account is visible here rather than at first use.
                  value:
                    connection.scopes.length > 0
                      ? connection.scopes.map((s) => s.replace(/^.*\/auth\//, "")).join(", ")
                      : "none reported",
                },
                {
                  label: "Last checked",
                  value: connection.lastVerifiedAt
                    ? utcStamp(connection.lastVerifiedAt)
                    : "not checked yet",
                },
              ]}
            />
          </>
        ) : null}

        {notice ? (
          <s-banner tone="info">
            <s-paragraph>{notice}</s-paragraph>
          </s-banner>
        ) : null}
        {error ? (
          <s-banner tone="critical">
            <s-paragraph>{error}</s-paragraph>
            <AskAssistantButton text={error} />
          </s-banner>
        ) : null}

        <ActionBar>
          {connection === null ? (
            // The account chooser is shown on the FIRST connect too, so the
            // merchant picks which Google account (Gmail) to use instead of
            // whichever one the browser happens to be signed in to.
            <s-button
              variant="primary"
              onClick={() => void start("google_ads", true)}
              disabled={busy !== null}
              loading={busy === "google_ads"}
            >
              Connect Google Ads
            </s-button>
          ) : (
            <>
              {view.needsReconnect ? reconnect : null}
              {view.accountPicker.available ? (
                <s-button
                  href="/app/connections/google"
                  variant={chosen ? "secondary" : "primary"}
                >
                  {chosen ? "Change Ads account" : "Choose Ads account"}
                </s-button>
              ) : (
                // The reason renders VISIBLY, never in a tooltip.
                <InlineReason>{view.accountPicker.reason}</InlineReason>
              )}
              <s-button
                variant="tertiary"
                onClick={() => void verify()}
                disabled={busy !== null}
                loading={busy === "verify"}
              >
                Check connection
              </s-button>
              {view.needsReconnect ? null : reconnect}
              {switchAccount}
              <s-button
                variant="tertiary"
                tone="critical"
                onClick={() => setConfirmRemove(true)}
                disabled={busy !== null || confirmRemove}
              >
                Remove account
              </s-button>
            </>
          )}
        </ActionBar>

        <ConfirmModal
          open={confirmRemove}
          onClose={() => setConfirmRemove(false)}
          heading="Are you sure you want to remove or disconnect this account?"
          cancelLabel="Keep it"
          confirmLabel="Yes, remove it"
          confirmTone="critical"
          busy={busy !== null}
          onConfirm={() => {
            setConfirmRemove(false);
            void disconnect("all");
          }}
        >
          <s-stack gap="base">
            <s-paragraph>This deletes the stored Google Ads access from AutoAds AI.</s-paragraph>
            <s-paragraph>
              Campaigns already running on this Google Ads account keep serving and keep spending. Once access is
              removed, AutoAds AI can no longer pause them, change their budget or read their performance. Pause anything
              you do not want running in Google Ads first.
            </s-paragraph>
          </s-stack>
        </ConfirmModal>

        {connection ? (
          <ConnectionNote>
            Connected with the wrong Google account? Use Switch Google account, then choose its Ads account. Access
            expired or withdrawn? Re-authenticate with the same account.
          </ConnectionNote>
        ) : null}

        {connection ? (
          <MerchantSection
            connection={connection}
            view={view}
            busy={busy}
            onConsent={() => void start("google_merchant")}
            onDisconnect={() => void disconnect("merchant")}
          />
        ) : null}
      </s-stack>
    </s-section>
  );
}

/**
 * Merchant Center, NESTED inside the Google card because it is an extension of
 * the Google connection — never a standalone one — and visibly OPTIONAL,
 * because Search needs none of it.
 */
function MerchantSection({
  connection,
  view,
  busy,
  onConsent,
  onDisconnect,
}: {
  connection: PublicGoogleConnection;
  view: GoogleConnectionView;
  busy: string | null;
  onConsent: () => void;
  onDisconnect: () => void;
}) {
  const router = useRouter();
  const [merchantId, setMerchantId] = useState(connection.merchantCenterId ?? "");
  const [saving, setSaving] = useState(false);
  const [idError, setIdError] = useState<string | null>(null);
  // Polaris has no disclosure element: this replaces the SaaS `<details>` open state.
  const [manualOpen, setManualOpen] = useState(false);

  async function saveId() {
    setSaving(true);
    setIdError(null);

    const res = await fetch(`/api/connections/google/merchant`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ merchantCenterId: merchantId }),
    });
    const body = (await res.json().catch(() => null)) as { error?: string } | null;

    setSaving(false);
    if (!res.ok) {
      setIdError(body?.error ?? "Could not save that ID.");
      return;
    }
    router.refresh();
  }

  // DETECTION lives on its own page because it spends Google reads, and this
  // settings page never does (§3.6.5). Offered only once an Ads account is
  // chosen — links are read FOR that account.
  const canDetect = connection.customerId.length > 0 && view.accountPicker.available;

  // MANUAL ENTRY is the fallback, so it is available but folded away — open
  // whenever the id error needs to be seen.
  const showManual = manualOpen || idError !== null;

  return (
    <s-box
      accessibilityLabel="Merchant Center"
      padding="base"
      border="base"
      borderRadius="base"
      background="subdued"
    >
      <s-stack gap="base">
        <s-grid gridTemplateColumns="auto 1fr auto" gap="base" alignItems="start">
          <PlatformIcon platform="merchant" />
          <s-stack gap="none">
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-text type="strong">Merchant Center</s-text>
              <s-badge tone="neutral">Optional</s-badge>
            </s-stack>
            <s-text color="subdued">Product feed for Shopping and Performance Max</s-text>
          </s-stack>
          <s-badge tone={merchantTone(view.merchant.state)}>{view.merchant.headline}</s-badge>
        </s-grid>

        <s-paragraph>{view.merchant.detail}</s-paragraph>

        <s-box padding="base" border="base" borderRadius="base" background="base">
          <ConnectionIdentity
            items={[
              connection.merchantCenterId
                ? {
                    label: "Merchant Center account",
                    value: connection.merchantCenterId,
                    sub: connection.merchantLinkVerifiedAt
                      ? `Confirmed linked to this Ads account on ${utcStamp(connection.merchantLinkVerifiedAt)}`
                      : "Entered manually — its link to this Ads account is not confirmed",
                  }
                : {
                    label: "Merchant Center account",
                    value: "None chosen for this Ads account",
                    muted: true,
                  },
            ]}
          />
        </s-box>

        <s-stack direction="inline" gap="small-200" alignItems="center">
          {canDetect ? (
            <s-button href="/app/connections/google/merchant" variant="secondary">
              {connection.merchantCenterId
                ? "Change Merchant Center account"
                : "Find linked Merchant Center accounts"}
            </s-button>
          ) : null}

          {view.merchant.consent.available ? (
            <s-button
              variant="secondary"
              onClick={onConsent}
              disabled={busy !== null}
              loading={busy === "google_merchant"}
            >
              {connection.hasMerchantCredential
                ? "Re-authorize feed access"
                : "Grant feed access"}
            </s-button>
          ) : (
            <InlineReason>{view.merchant.consent.reason}</InlineReason>
          )}

          {connection.hasMerchantCredential ? (
            <s-button
              variant="tertiary"
              tone="critical"
              onClick={onDisconnect}
              disabled={busy !== null}
              loading={busy === "disconnect:merchant"}
            >
              Remove feed access
            </s-button>
          ) : null}
        </s-stack>

        <s-divider />
        <s-box>
          <s-button
            variant="tertiary"
            icon={showManual ? "chevron-up" : "chevron-down"}
            onClick={() => setManualOpen((v) => !v)}
          >
            Enter a Merchant Center ID manually
          </s-button>
        </s-box>
        {showManual ? (
          <s-grid gridTemplateColumns="minmax(0, 24rem) auto" gap="base" alignItems="end">
            <s-text-field
              label="Merchant Center account ID"
              details="Numeric, from the top right of Merchant Center. Recorded as entered — the link to this Ads account is not confirmed."
              error={idError ?? undefined}
              value={merchantId}
              onInput={(e) => setMerchantId(e.currentTarget.value)}
              // A pattern, not a plausible-looking real id: a realistic number in
              // grey reads as "detected" — and nothing was.
              placeholder="e.g. 123456789"
            />
            <s-button
              variant="secondary"
              onClick={() => void saveId()}
              disabled={saving || merchantId.trim().length === 0}
              loading={saving}
            >
              Save ID
            </s-button>
          </s-grid>
        ) : null}

        {/* THE INCREMENTAL-CONSENT ARCHITECTURE, made visible: reading the feed is
            a SEPARATE permission from managing campaigns, asked for only when it
            is wanted, and removable on its own. */}
        <ConnectionNote>
          This is a separate permission from campaign management. Search campaigns do not
          need it — only Shopping and Performance Max do. Removing it leaves Google Ads
          working.
        </ConnectionNote>
      </s-stack>
    </s-box>
  );
}
