// ─────────────────────────────────────────────────────────────────────────────
// IS THIS PAGE STILL TALKING TO ITS SERVER? Pure and injectable — the React part is
// `components/polaris/ConnectionWatch.tsx`.
//
// WHY IT EXISTS (found live, 2026-12-11): after the computer slept or the network changed,
// the development tunnel's address (`*.trycloudflare.com`) stopped existing. The admin kept
// showing the already-open app, and the next click landed on the browser's own "server IP
// address could not be found" page — which no code in this app can replace, because the
// app is exactly what cannot be reached. What CAN be done is to notice while the page is
// still open and say, in words, what happened and what to do. The same check serves production
// (a lost connection or a short outage).
//
// A SINGLE dropped request is not an outage, so the verdict needs two failed probes a moment
// apart. A 5xx from a tunnel whose local server is down counts as unreachable too: the probe
// asks "did the app answer 2xx", not "did something answer".
// ─────────────────────────────────────────────────────────────────────────────

export const HEALTH_PATH = "/api/health";
export const PROBE_TIMEOUT_MS = 8_000;
export const RETRY_DELAY_MS = 2_000;
export const RECHECK_INTERVAL_MS = 60_000;

/** One probe: true only when the app itself answered 2xx within the timeout. */
export async function probeServer(
  fetchImpl: typeof fetch = fetch,
  path: string = HEALTH_PATH,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const response = await fetchImpl(path, {
      method: "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    // DNS failure, refused connection, timeout, offline: all the same verdict.
    return false;
  }
}

/**
 * True when the server is confirmed unreachable: a probe failed AND, after a short pause, a
 * second probe failed too. One success at either point means it is reachable.
 */
export async function confirmUnreachable(
  probe: () => Promise<boolean>,
  sleep: (ms: number) => Promise<void>,
  retryDelayMs: number = RETRY_DELAY_MS,
): Promise<boolean> {
  if (await probe()) return false;
  await sleep(retryDelayMs);
  return !(await probe());
}
