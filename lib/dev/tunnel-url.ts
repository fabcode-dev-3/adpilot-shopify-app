// ─────────────────────────────────────────────────────────────────────────────
// THE STABLE DEVELOPMENT TUNNEL: parse and VALIDATE `DEV_TUNNEL_URL` / `DEV_TUNNEL_PORT` for
// `npm run dev:stable` (scripts/dev-stable.ts). Pure; no I/O.
//
// WHY (found live, 2026-12-11): `shopify app dev` opens a Cloudflare QUICK tunnel with a random
// address (`*.trycloudflare.com`). Quick tunnels are for short tests: when the computer sleeps or the
// network changes the address stops existing for good, the admin keeps pointing at it, and the app
// shows the browser's "server IP address could not be found" page until `shopify app dev` is restarted
// (which opens a NEW tunnel and re-points the app). A tunnel with a STABLE hostname, started on its
// own, survives all of that: it reconnects to the same address, so nothing needs re-pointing.
//
// This module REFUSES the very thing that caused the problem — a quick-tunnel address — so someone
// pasting the address they see in the terminal gets told why it will not work.
// ─────────────────────────────────────────────────────────────────────────────

export const DEFAULT_TUNNEL_PORT = 3456;
/** The Next.js dev server's own port (shopify.web.toml); the tunnel's local port must differ. */
const NEXT_DEV_PORT = 3000;

export interface DevTunnel {
  host: string;
  port: number;
  /** The exact value of `shopify app dev --tunnel-url`. */
  flagValue: string;
}

export type DevTunnelResult = { ok: true; tunnel: DevTunnel } | { ok: false; reason: string };

const EPHEMERAL_HOSTS = [/\.trycloudflare\.com$/i, /\.loca\.lt$/i, /\.lhr\.life$/i, /\.localhost\.run$/i, /\.serveo\.net$/i];

export function parseDevTunnel(rawUrl: string | undefined, rawPort: string | undefined): DevTunnelResult {
  const text = (rawUrl ?? "").trim();
  if (text === "") {
    return { ok: false, reason: "DEV_TUNNEL_URL is not set. Put the stable address of your tunnel in .env, for example https://dev-adpilot.example.com" };
  }

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: `DEV_TUNNEL_URL is not a valid address: ${text}` };
  }

  if (url.protocol !== "https:") {
    return { ok: false, reason: "DEV_TUNNEL_URL must start with https:// — Shopify only loads an embedded app over https." };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, reason: "DEV_TUNNEL_URL must not contain a username or password." };
  }
  if ((url.pathname !== "/" && url.pathname !== "") || url.search !== "" || url.hash !== "") {
    return { ok: false, reason: "DEV_TUNNEL_URL must be just the address (no path, query or #) — for example https://dev-adpilot.example.com" };
  }
  if (url.port !== "") {
    return { ok: false, reason: "Leave the port out of DEV_TUNNEL_URL; set the local port in DEV_TUNNEL_PORT." };
  }

  const host = url.hostname.toLowerCase();
  if (host === "localhost" || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) {
    return { ok: false, reason: "DEV_TUNNEL_URL must be a public hostname, not localhost or an IP address." };
  }
  if (EPHEMERAL_HOSTS.some((pattern) => pattern.test(host))) {
    return {
      ok: false,
      reason:
        `${host} is a temporary quick-tunnel address: it stops existing when the tunnel drops, which is exactly the problem ` +
        "this command avoids. Use a hostname you own (a Cloudflare named tunnel) or a reserved/static domain (for example ngrok's).",
    };
  }

  const portText = (rawPort ?? "").trim();
  const port = portText === "" ? DEFAULT_TUNNEL_PORT : Number(portText);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return { ok: false, reason: `DEV_TUNNEL_PORT must be a whole number between 1024 and 65535 (got "${portText}").` };
  }
  if (port === NEXT_DEV_PORT) {
    return { ok: false, reason: `DEV_TUNNEL_PORT must not be ${NEXT_DEV_PORT}: that is the Next.js dev server. Use a different local port (default ${DEFAULT_TUNNEL_PORT}).` };
  }

  return { ok: true, tunnel: { host, port, flagValue: `https://${host}:${port}` } };
}
