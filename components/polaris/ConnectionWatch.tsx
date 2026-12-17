"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { confirmUnreachable, probeServer, RECHECK_INTERVAL_MS } from "@/lib/ui/reachability";

// ─────────────────────────────────────────────────────────────────────────────
// "AutoAds AI can't reach its server" — shown on an OPEN page the moment its server stops answering.
//
// THE PROBLEM IT ANSWERS (found live, 2026-12-11): leave the app open, let the computer sleep or
// change network, come back — the development tunnel (`*.trycloudflare.com`) no longer exists, and
// the next click lands on the browser's own "server IP address could not be found" screen. A hard
// refresh cannot fix that, and no code in this app can draw over it: the app IS the thing that
// cannot be reached. So the warning has to appear BEFORE that click, while the page is still alive.
//
// WHEN IT CHECKS: when the tab becomes visible or focused again (the moment the user comes back),
// when the browser goes online or offline, and once a minute while the tab is visible. Each check
// is one tiny request to `/api/health` (no session, no database). A failure is confirmed by a
// second probe a moment later before anything is shown — one dropped request is not an outage.
//
// WHAT IT SAYS DIFFERS BY WHERE IT RUNS. In development the cause is almost always the tunnel
// `shopify app dev` opened, and the fix is NOT a reload (the address changes on each start): restart
// `shopify app dev`, then open the app again from the admin. In production it is the user's
// connection or a short outage, where Check again / Reload page is the right advice.
// ─────────────────────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function ConnectionWatch() {
  const [unreachable, setUnreachable] = useState(false);
  const [checking, setChecking] = useState(false);
  const wasUnreachable = useRef(false);
  const inFlight = useRef(false);

  // Only refs and state setters inside, so it is stable and safe in the effect below AND in the button
  // (an effect event could not be called from a click).
  const check = useCallback(async (manual: boolean) => {
    if (inFlight.current) return;
    inFlight.current = true;
    if (manual) setChecking(true);
    try {
      const offline = typeof navigator !== "undefined" && navigator.onLine === false;
      const down = offline || (await confirmUnreachable(() => probeServer(), sleep));
      if (down) {
        wasUnreachable.current = true;
        setUnreachable(true);
      } else {
        if (wasUnreachable.current && typeof shopify !== "undefined" && shopify.toast) {
          shopify.toast.show("Connection restored");
        }
        wasUnreachable.current = false;
        setUnreachable(false);
      }
    } finally {
      inFlight.current = false;
      if (manual) setChecking(false);
    }
  }, []);

  useEffect(() => {
    const whenVisible = () => {
      if (document.visibilityState === "visible") void check(false);
    };
    const now = () => void check(false);

    document.addEventListener("visibilitychange", whenVisible);
    window.addEventListener("focus", now);
    window.addEventListener("online", now);
    window.addEventListener("offline", now);
    const timer = setInterval(whenVisible, RECHECK_INTERVAL_MS);

    return () => {
      document.removeEventListener("visibilitychange", whenVisible);
      window.removeEventListener("focus", now);
      window.removeEventListener("online", now);
      window.removeEventListener("offline", now);
      clearInterval(timer);
    };
  }, [check]);

  if (!unreachable) return null;

  const development = process.env.NODE_ENV !== "production";

  return (
    <s-box padding="base">
      <s-banner tone="critical" heading="AutoAds AI can't reach its server">
        <s-stack gap="small-200">
          <s-paragraph>
            This page lost its connection to the server, so anything that loads or saves data will not work
            right now. Nothing you already launched or saved is affected.
          </s-paragraph>
          {development ? (
            <>
              <s-paragraph>
                You are running the development server. This almost always means the tunnel opened by
                &quot;shopify app dev&quot; has stopped (it happens after the computer sleeps or the network
                changes), or the dev server is restarting.
              </s-paragraph>
              <s-paragraph>
                Fix: restart &quot;shopify app dev&quot;, then open AutoAds AI again from the Shopify admin. Reloading
                will not help, because the tunnel&apos;s address changes every time it starts. If the server was only
                restarting, press Check again. A stable tunnel avoids all this — see the README.
              </s-paragraph>
            </>
          ) : (
            <s-paragraph>
              This is usually your internet connection or a short outage on our side. Press Check again, or Reload
              page. If it keeps happening for more than a few minutes, contact support.
            </s-paragraph>
          )}
          {/* Both buttons together, after the text. (The banner's own action slots put the primary button
              ABOVE the text and the secondary one below it, which read as two unrelated controls.) */}
          <s-stack direction="inline" gap="small-200">
            <s-button variant="primary" loading={checking} onClick={() => void check(true)}>
              Check again
            </s-button>
            <s-button onClick={() => window.location.reload()}>Reload page</s-button>
          </s-stack>
        </s-stack>
      </s-banner>
    </s-box>
  );
}
