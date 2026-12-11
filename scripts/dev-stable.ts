import { spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { bootstrapScript } from "./_bootstrap";

// ─────────────────────────────────────────────────────────────────────────────
//   npm run dev:stable
//
// `shopify app dev` on a STABLE tunnel address, so the embedded app does not die when the computer
// sleeps or the network changes (see lib/dev/tunnel-url.ts for why the default quick tunnel does).
//
// Prerequisite — YOU run the tunnel, and keep it running: a tunnel with a fixed hostname that forwards
// `https://<DEV_TUNNEL_URL>` to `http://localhost:<DEV_TUNNEL_PORT>`. The Shopify CLI listens on that
// port and proxies to Next (port 3000). Setup is in the README ("A stable development tunnel").
//
// This script only: validates the settings, checks the hostname exists in DNS (so a tunnel that is not
// up yet fails here, with a sentence, instead of inside the admin), and starts
// `shopify app dev --tunnel-url https://<host>:<port>`. It starts no tunnel and writes nothing.
// ─────────────────────────────────────────────────────────────────────────────

bootstrapScript("dev:stable");

const { parseDevTunnel } = await import("../lib/dev/tunnel-url");

const parsed = parseDevTunnel(process.env.DEV_TUNNEL_URL, process.env.DEV_TUNNEL_PORT);
if (!parsed.ok) {
  console.error(`\n[dev:stable] ${parsed.reason}\n`);
  console.error("Setup: see README → \"A stable development tunnel\".");
  process.exit(1);
}
const { tunnel } = parsed;

try {
  await lookup(tunnel.host);
} catch {
  console.error(
    `\n[dev:stable] ${tunnel.host} does not resolve in DNS. Start your tunnel first (it must already be running), ` +
      "and check DEV_TUNNEL_URL for typos.\n",
  );
  process.exit(1);
}

console.info(`[dev:stable] using ${tunnel.flagValue}`);
console.info(
  `[dev:stable] your tunnel must forward https://${tunnel.host} to http://localhost:${tunnel.port} — the CLI listens there.\n`,
);

// `shell: true` so Windows finds `shopify.cmd`. Extra arguments pass through (for example `--reset`).
const child = spawn("shopify", ["app", "dev", "--tunnel-url", tunnel.flagValue, ...process.argv.slice(2)], {
  stdio: "inherit",
  shell: true,
});
child.on("exit", (code) => process.exit(code ?? 0));
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => child.kill(signal));
}
