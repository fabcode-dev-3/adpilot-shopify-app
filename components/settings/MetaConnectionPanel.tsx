"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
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
import { utcDay, utcStamp } from "./connection-tone";
import { ConfirmModal } from "@/components/polaris/ConfirmModal";
import type { PublicMetaConnection } from "@/lib/workspace/serialize";
import type { MetaConnectionView } from "@/lib/workspace/meta-connection-state";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Phase 6: rebuilt in Polaris web components from the SaaS
// `components/pages/Workspace/MetaConnectionPanel.tsx`. The props (minus `workspaceId`),
// state and handlers are the SaaS code unchanged; only the markup is redrawn (CLAUDE.md §1).
// Forced changes:
//   · no `workspaceId` prop; the routes are `/api/connections/meta/...` (S3) and App
//     Bridge adds the session token to each fetch;
//   · OAuth runs top-level (S7): the start route returns `{ launchUrl }`, which is opened
//     with `window.open(launchUrl, "_top")` — the top frame is never navigated with
//     `window.location` from inside the admin iframe;
//   · the asset picker link is `/app/connections/meta`;
//   · the Reconnect `title` tooltip is an `s-tooltip`; the SaaS `Modal` is `ConfirmModal`.
// ─────────────────────────────────────────────────────────────────────────────

interface Props {
  connection: PublicMetaConnection | null;
  view: MetaConnectionView;
}

// The UTC timestamp helpers live in ./connection-tone so the Google panel shares them:
// two copies of a hydration-mismatch fix is one copy that gets missed.

/**
 * Meta Ads connection controls.
 *
 * THE COMPONENT RENDERS WHAT `describeMetaConnection` RETURNED AND DECIDES
 * NOTHING — the same contract as `GoogleConnectionPanel`. Every headline, every
 * reason and every enable/disable comes from that pure function (computed on
 * the server and passed in), so the sentence a merchant reads and the sentence
 * the routes enforce are the same string. A disabled control here always has
 * its reason rendered VISIBLY beside it, never in a tooltip.
 *
 * ── META IS INDEPENDENT OF GOOGLE, AND THE UI SAYS SO ──
 *
 * Nothing in this panel reads, needs or affects the Google connection or
 * Merchant Center, and every refusal it can show says Google is unaffected
 * (those sentences come from the state machine, which is tested for it). A
 * Search-only workspace never sees a Meta requirement.
 *
 * ── NO CREDENTIAL EVER REACHES THIS COMPONENT ──
 *
 * `PublicMetaConnection` is an allow-list projection (D7): ids, cached display
 * context, granted scopes and timestamps. `hasCredential` is a boolean. There
 * is no token, no ciphertext and no app secret in this bundle.
 *
 * ── AND THE DISCONNECT WARNING IS SHOWN BEFORE THE ACTION ──
 *
 * Deleting the credential does NOT stop the campaigns. That is stated, with the
 * app's own admission that it cannot yet count how many are live, and it takes
 * a second, deliberate click.
 */
export function MetaConnectionPanel({ connection, view }: Props) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);

  async function start() {
    setBusy("connect");
    setError(null);
    setNotice(null);

    const res = await fetch("/api/connections/meta/start", {
      method: "POST",
    });
    const body = (await res.json().catch(() => null)) as
      | { launchUrl?: string; error?: string }
      | null;

    if (!res.ok || !body?.launchUrl) {
      setBusy(null);
      setError(body?.error ?? "Could not start the Meta connection.");
      return;
    }
    // A full top-level navigation, not a fetch: Facebook's consent screen is a page,
    // and it refuses to load inside the admin iframe (S7).
    window.open(body.launchUrl, "_top");
  }

  async function verify() {
    setBusy("verify");
    setError(null);
    setNotice(null);

    const res = await fetch("/api/connections/meta/verify", {
      method: "POST",
    });
    const body = (await res.json().catch(() => null)) as
      | {
          verified?: boolean;
          sufficient?: boolean;
          missingScopes?: string[];
          reason?: string;
          requiresReconnect?: boolean;
          error?: string;
        }
      | null;

    setBusy(null);

    if (!res.ok) {
      setError(body?.error ?? "Could not check the Meta connection.");
      return;
    }

    if (body?.verified) {
      setNotice(
        body.sufficient === false
          ? // CHECKING RE-READS THE TOKEN YOU ALREADY HAVE — it cannot add a
            // permission. Said outright, because "Check connection" pressed twice
            // after a scope change reads the same old grant twice.
            `Checked just now. This connection was made without these permissions: ` +
            `${(body.missingScopes ?? []).join(", ") || "unknown"}. Checking cannot add them — ` +
            `press Reconnect and approve every permission on Facebook's screen.`
          : "Checked just now — this connection is working.",
      );
    } else {
      // OUR classified sentence, from the route. Never Meta's own text.
      setError(body?.reason ?? "This connection could not be used.");
    }
    router.refresh();
  }

  async function disconnect() {
    setBusy("disconnect");
    setError(null);
    setNotice(null);

    const res = await fetch("/api/connections/meta/disconnect", {
      method: "POST",
    });
    const body = (await res.json().catch(() => null)) as
      | { disconnected?: boolean; warning?: string; error?: string }
      | null;

    setBusy(null);
    setConfirmingDisconnect(false);

    if (!res.ok) {
      setError(body?.error ?? "Could not disconnect Meta.");
      return;
    }
    setNotice(body?.warning ?? "Meta disconnected.");
    router.refresh();
  }

  const hasAccount = Boolean(connection?.adAccountId);
  const hasPage = Boolean(connection?.pageId);
  const complete = hasAccount && hasPage;

  // The same hierarchy as the Google card: primary only when something needs
  // doing — a dead grant (Reconnect) or an unfinished setup (the picker).
  const reconnect = (
    <>
      <s-button
        variant={view.needsReconnect ? "primary" : "tertiary"}
        onClick={() => void start()}
        disabled={busy !== null}
        loading={busy === "connect"}
        interestFor="meta-reconnect-tip"
      >
        {busy === "connect" ? "Opening Meta…" : "Reconnect"}
      </s-button>
      {/* A reconnect is a FULL re-consent and replaces the recorded
          permissions; it never merges the old ones in. Meta re-presents
          any permission that was declined. */}
      <s-tooltip id="meta-reconnect-tip">
        Re-authorize this connection. Meta will ask you to approve access again.
      </s-tooltip>
    </>
  );

  return (
    <s-section>
      <s-stack gap="base">
        <s-grid gridTemplateColumns="auto 1fr auto" gap="base" alignItems="start">
          <PlatformIcon platform="meta" />
          <s-stack gap="small-200">
            <PlatformTitle name="Meta Ads" role="Optional · independent of Google" />
            <s-paragraph>{view.detail}</s-paragraph>
          </s-stack>
          <ConnectionStatusBadge
            headline={view.headline}
            needsReconnect={view.needsReconnect}
            needsAttention={view.needsAttention}
            connected={complete && !view.needsAttention}
          />
        </s-grid>

        {connection ? (
          <>
            <ConnectionIdentity
              items={[
                connection.adAccountId
                  ? {
                      label: "Ad account",
                      value: connection.accountName ?? connection.adAccountId,
                      sub: connection.accountName ? connection.adAccountId : null,
                    }
                  : { label: "Ad account", value: "Not chosen yet", muted: true },
                connection.pageId
                  ? { label: "Facebook Page", value: connection.pageId, sub: "Page ID" }
                  : { label: "Facebook Page", value: "Not chosen yet", muted: true },
                // OPTIONAL, and only for Sales — never shown as missing setup.
                ...(connection.adAccountId
                  ? [
                      connection.pixelId
                        ? {
                            label: "Meta Pixel",
                            value: connection.pixelName ?? connection.pixelId,
                            sub: connection.pixelName ? connection.pixelId : "Used for Sales",
                          }
                        : {
                            label: "Meta Pixel",
                            value: "None — needed only for Sales",
                            muted: true,
                          },
                    ]
                  : []),
                ...(connection.tokenExpiresAt
                  ? [
                      {
                        label: "Access expires",
                        // Meta tokens last about 60 days. "Unknown" is its own
                        // answer — never rendered as 0 days.
                        value: utcDay(connection.tokenExpiresAt),
                        sub:
                          view.daysUntilExpiry !== null
                            ? `${view.daysUntilExpiry} days left`
                            : null,
                      },
                    ]
                  : []),
              ]}
            />
            <TechnicalDetails
              rows={[
                {
                  label: "Ad account ID",
                  value: connection.adAccountId ?? <s-text color="subdued">not chosen yet</s-text>,
                },
                {
                  label: "Facebook Page ID",
                  value: connection.pageId ?? <s-text color="subdued">not chosen yet</s-text>,
                },
                ...(connection.currencyCode || connection.timeZone
                  ? [
                      {
                        label: "Account settings",
                        value: [connection.currencyCode, connection.timeZone]
                          .filter(Boolean)
                          .join(" · "),
                      },
                    ]
                  : []),
                {
                  label: "Permissions granted",
                  // AS GRANTED by Meta, read from `debug_token` — not as
                  // requested. Meta's consent screen has per-permission toggles,
                  // so a merchant can decline one and still connect.
                  value:
                    connection.scopes.length > 0 ? connection.scopes.join(", ") : "none reported",
                },
                {
                  label: "Last checked",
                  value: connection.lastVerifiedAt
                    ? utcStamp(connection.lastVerifiedAt)
                    : "not checked yet",
                },
                {
                  label: "Access expires",
                  value: connection.tokenExpiresAt
                    ? `${utcDay(connection.tokenExpiresAt)}${
                        view.daysUntilExpiry !== null
                          ? ` · ${view.daysUntilExpiry} days left`
                          : ""
                      }`
                    : "not reported by Meta",
                },
                ...(connection.lastErrorCode
                  ? [
                      {
                        label: "Last error",
                        value: (
                          <s-text tone="critical">
                            {connection.lastErrorCode}
                            {connection.lastErrorAt ? ` · ${utcStamp(connection.lastErrorAt)}` : ""}
                          </s-text>
                        ),
                      },
                    ]
                  : []),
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

        {/* WHAT IS STILL NEEDED, as a step rather than an error. A Meta ad needs
            both an ad account and a Page, and they are separate pickers — so a
            half-finished setup is told exactly which half is missing instead of
            being sent back through a consent screen that would fix neither. */}
        {connection && !complete ? (
          <s-banner tone="info" heading="One more step">
            <s-paragraph>
              {!hasAccount && !hasPage
                ? "Choose the ad account and the Facebook Page this business advertises from."
                : !hasAccount
                  ? "Choose the ad account this business uses."
                  : "Choose the Facebook Page this business advertises from."}
            </s-paragraph>
          </s-banner>
        ) : null}

        <ActionBar>
          {connection === null ? (
            <s-button
              variant="primary"
              onClick={() => void start()}
              disabled={busy !== null}
              loading={busy === "connect"}
            >
              {busy === "connect" ? "Opening Meta…" : "Connect Meta Ads"}
            </s-button>
          ) : (
            <>
              {view.needsReconnect ? reconnect : null}

              {view.accountPicker.available || view.pagePicker.available ? (
                <s-button
                  href="/app/connections/meta"
                  variant={complete || view.needsReconnect ? "secondary" : "primary"}
                >
                  {complete ? "Change Meta assets" : "Choose Meta assets"}
                </s-button>
              ) : (
                <InlineReason>{view.accountPicker.reason ?? view.pagePicker.reason}</InlineReason>
              )}

              <s-button
                variant="tertiary"
                onClick={() => void verify()}
                disabled={busy !== null}
                loading={busy === "verify"}
              >
                {busy === "verify" ? "Checking…" : "Check connection"}
              </s-button>

              {view.needsReconnect ? null : reconnect}

              <s-button
                variant="tertiary"
                tone="critical"
                onClick={() => {
                  setConfirmingDisconnect(true);
                  setError(null);
                  setNotice(null);
                }}
                disabled={busy !== null}
              >
                Remove account
              </s-button>
            </>
          )}
        </ActionBar>

        {/* THE WARNING IS SHOWN BEFORE THE ACTION, not after it. Deleting the
            credential does not stop a campaign — and this app cannot yet count
            how many are live, so it says that rather than reporting zero. */}
        <ConfirmModal
          open={confirmingDisconnect}
          onClose={() => setConfirmingDisconnect(false)}
          heading="Are you sure you want to remove or disconnect this account?"
          confirmLabel={busy === "disconnect" ? "Disconnecting…" : "Yes, disconnect Meta"}
          confirmTone="critical"
          cancelLabel="Keep it"
          busy={busy !== null}
          onConfirm={() => void disconnect()}
        >
          <s-stack gap="base">
            <s-paragraph>This deletes the stored Meta access from AutoAds AI.</s-paragraph>
            <s-paragraph>
              Any campaign that is already running <s-text type="strong">keeps running and keeps spending</s-text> — this does not
              pause anything, and afterwards this app can no longer pause it, change its budget or read its
              performance. To stop spend, pause the campaigns in Meta Ads Manager first.
              This app cannot yet count live Meta campaigns, so it is not showing you a number rather than showing
              you a wrong one. Your Google Ads connection is not affected.
            </s-paragraph>
          </s-stack>
        </ConfirmModal>

        <ConnectionNote>
          Meta is independent of Google Ads here: connecting or disconnecting one never
          changes the other, and Search campaigns never require Meta. Connecting asks only
          for permission to manage your ads and to list your Pages — no profile, email or
          personal information is requested or stored.
        </ConnectionNote>
      </s-stack>
    </s-section>
  );
}
