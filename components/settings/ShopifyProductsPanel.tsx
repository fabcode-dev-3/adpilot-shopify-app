"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { ShopifySyncResponse } from "@/lib/ui/shopify-sync-view";
import { toShopifySyncView, type ShopifySyncView } from "@/lib/ui/shopify-sync-client-view";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// PRODUCTS (S10, Phase 5). Rebuilt in Polaris from the SaaS
// `components/pages/Workspace/ShopifyConnectionPanel.tsx`. Behaviour kept:
//   · it renders the SERVER's sync verdict (`describeSyncStatus`, via the route) and
//     never re-derives one;
//   · a sync in flight disables the Sync button;
//   · it polls the free GET while the server says `polling`, and stops when told.
// Removed, forced by S4: the shop-domain input and Connect button (installing the app
// IS the connection) and Disconnect (uninstalling the app is the disconnect).
// ─────────────────────────────────────────────────────────────────────────────

const POLL_INTERVAL_MS = 3_000;
const MAX_POLLS = 80;

type BadgeTone = "success" | "warning" | "critical" | "info" | "neutral";

const SYNC_TONE: Record<string, BadgeTone> = {
  success: "success",
  partial: "warning",
  failed: "critical",
  running: "info",
  queued: "info",
  not_started: "warning",
  never_synced: "neutral",
};

/** FIXED UTC: identical on the server and in the browser, so it never mismatches on hydration. */
function utc(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "—";
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`
  );
}

export function ShopifyProductsPanel({ initial }: { initial: ShopifySyncView }) {
  const router = useRouter();
  const base = `/api/shopify`;

  const [view, setView] = useState<ShopifySyncView>(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);

  const batchRef = useRef<{ batchId: string; enqueuedAt: string } | null>(null);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollsRef = useRef(0);

  async function refresh(): Promise<ShopifySyncView | null> {
    const tracked = batchRef.current;
    const query = tracked
      ? `?batchId=${encodeURIComponent(tracked.batchId)}&enqueuedAt=${encodeURIComponent(tracked.enqueuedAt)}`
      : "";

    // App Bridge adds the session token to this request.
    const res = await fetch(`${base}/sync${query}`);
    const body = (await res.json().catch(() => null)) as
      | (ShopifySyncResponse & { error?: string; message?: string })
      | null;

    if (!res.ok || !body) {
      setError(body?.message ?? body?.error ?? "The sync status could not be read.");
      return null;
    }
    const next = toShopifySyncView(body);
    setView(next);
    return next;
  }

  function schedulePoll() {
    if (pollRef.current) clearTimeout(pollRef.current);
    pollRef.current = setTimeout(async () => {
      pollsRef.current += 1;
      const next = await refresh();

      if (next?.syncStatus?.polling && pollsRef.current < MAX_POLLS) {
        schedulePoll();
        return;
      }
      batchRef.current = null;
      // The "queued" notice described a run that has now ended; the status card shows the result.
      setNotice(null);
      router.refresh();
    }, POLL_INTERVAL_MS);
  }

  // The automatic first import (S10) may still be running when the page opens: the
  // server says so with `polling`, and the panel follows it. The timer is cleared on
  // unmount.
  const followInitialRun = useEffectEvent(() => {
    if (initial.syncStatus?.polling) schedulePoll();
  });
  useEffect(() => {
    followInitialRun();
    return () => {
      if (pollRef.current) clearTimeout(pollRef.current);
    };
  }, []);

  async function sync() {
    setBusy("sync");
    setError(null);
    setNotice(null);
    pollsRef.current = 0;

    try {
      const res = await fetch(`${base}/sync`, { method: "POST" });
      const body = (await res.json().catch(() => null)) as
        | {
            queued?: boolean;
            completed?: boolean;
            syncBatchId?: string;
            note?: string;
            error?: string;
            message?: string;
          }
        | null;

      // The server read the catalogue itself (no worker was running): it is already done, so
      // there is no run to follow. Show the stored outcome now, whether it succeeded or not.
      if (body?.completed) {
        if (!res.ok) setError(body.error ?? "The sync did not finish.");
        else setNotice(body.note ?? null);
        batchRef.current = null;
        await refresh();
        router.refresh();
        return;
      }

      if (!res.ok || !body?.queued || !body.syncBatchId) {
        setError(body?.error ?? body?.message ?? "The sync could not be started.");
        return;
      }

      batchRef.current = { batchId: body.syncBatchId, enqueuedAt: new Date().toISOString() };
      setNotice(body.note ?? null);
      await refresh();
      schedulePoll();
    } catch {
      setError("Network error — nothing about your products has changed.");
    } finally {
      setBusy(null);
    }
  }

  // The Refresh button used to re-read silently: with nothing new to show, the press looked dead.
  // Now it shows a loading state and says when the check finished.
  async function checkNow() {
    setBusy("refresh");
    setError(null);
    try {
      const next = await refresh();
      if (next) setCheckedAt(new Date().toISOString());
    } catch {
      setError("Network error — the sync status could not be read.");
    } finally {
      setBusy(null);
    }
  }

  const status = view.syncStatus;
  const syncing = busy === "sync" || Boolean(status?.busy);

  return (
    <s-section heading="Products">
      <s-stack gap="base">
        <s-paragraph>
          AutoAds AI reads your store&apos;s products so ads can feature them. It reads products only —
          never orders, customers or anything else. Changes you make in Shopify are picked up
          automatically.
        </s-paragraph>

        {error ? (
          <s-banner tone="critical" heading="That did not finish">
            <s-paragraph>{error}</s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : null}
        {view.connected && view.refreshProblem ? (
          <s-banner tone="warning" heading="A recent product change was not picked up">
            <s-paragraph>{view.refreshProblem.message}</s-paragraph>
            <s-paragraph color="subdued">
              Press Sync products to read the whole catalogue again. This notice clears when a
              product update or a sync works.
            </s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : null}
        {notice ? (
          <s-banner tone="info">
            <s-paragraph>{notice}</s-paragraph>
          </s-banner>
        ) : null}

        {!view.connected ? (
          <s-banner tone="warning" heading="Products are not available">
            <s-paragraph>
              AutoAds AI has no access to this store&apos;s products. Reopen the app from your Shopify
              admin to restore it.
            </s-paragraph>
          </s-banner>
        ) : (
          <>
            <s-grid gridTemplateColumns="repeat(auto-fit, minmax(10rem, 1fr))" gap="base">
              <s-stack gap="small-200">
                <s-text color="subdued">Store</s-text>
                <s-text>{view.shopDomain ?? "—"}</s-text>
              </s-stack>
              <s-stack gap="small-200">
                <s-text color="subdued">Products</s-text>
                <s-text>{view.products ? `${view.products.available} available` : "—"}</s-text>
                {view.products ? (
                  <s-text color="subdued">of {view.products.total} synced</s-text>
                ) : null}
              </s-stack>
              <s-stack gap="small-200">
                <s-text color="subdued">Last synced</s-text>
                <s-text>{view.lastSyncedAt ? utc(view.lastSyncedAt) : "Never"}</s-text>
              </s-stack>
              <s-stack gap="small-200">
                <s-text color="subdued">Access</s-text>
                <s-text>{view.hasCredential ? "Granted" : "Not available — reopen the app"}</s-text>
              </s-stack>
            </s-grid>

            {status ? (
              <s-box padding="base" background="subdued" borderRadius="base">
                <s-stack gap="small-200">
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    <s-text type="strong">Product sync</s-text>
                    <s-badge tone={SYNC_TONE[status.state] ?? "neutral"}>{status.label}</s-badge>
                    {status.polling ? <s-spinner accessibilityLabel="Checking" size="base" /> : null}
                  </s-stack>
                  <s-paragraph>{status.detail}</s-paragraph>
                </s-stack>
              </s-box>
            ) : null}

            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-button
                variant="secondary"
                onClick={() => void sync()}
                loading={busy === "sync"}
                disabled={syncing || !view.hasCredential}
              >
                {syncing ? "Syncing…" : "Sync products"}
              </s-button>
              <s-button
                variant="tertiary"
                onClick={() => void checkNow()}
                loading={busy === "refresh"}
                disabled={syncing || busy === "refresh"}
              >
                Refresh
              </s-button>
              {checkedAt ? <s-text color="subdued">Checked {utc(checkedAt)}</s-text> : null}
            </s-stack>
          </>
        )}
      </s-stack>
    </s-section>
  );
}
