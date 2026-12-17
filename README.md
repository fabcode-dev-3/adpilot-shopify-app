# AutoAds AI for Shopify

A public, embedded Shopify app for Google Ads and Meta Ads, converted from `../adpilot-saas`.
Each installation serves only the store that installed it.

- Rules and verified status: [`CLAUDE.md`](CLAUDE.md)
- Build plan: [`PLAN.md`](PLAN.md)
- Architecture research: [`PHASE0_REPORT.md`](PHASE0_REPORT.md)

## Status

Phases 0–6 done; Phases 7 (Google Ads), 8 (Meta Ads) and 9 (AI assistant) built, live checks pending:
Shopify auth and the tenant core, the domain layer, the queue and the
worker, the store catalogue (product sync + `products/*` webhooks) with store knowledge, and
the app shell with Settings and Google/Meta OAuth (top-level consent, return into the admin).
Release preparation is Phase 10. See `CLAUDE.md` §12 for
what was verified.

Connecting Google in development: the Google account must be a test user on the OAuth
consent screen (Google Cloud project "Ads SaaS" → Google Auth Platform → Audience → Test
users). Connect from a Chromium browser on the machine running `shopify app dev`, because the
dev redirect URIs are `http://localhost:3000/...`.

## Requirements

- Node.js 20.9 or later
- Shopify CLI (`npm i -g @shopify/cli`)
- A Shopify Partner account and a development store

## Setup

```bash
npm install
cp .env.example .env   # fill in values; never copy secrets from ../adpilot-saas
npm run env:check      # reports presence only, prints no secret
npm run db:verify      # must print "adpilot_shopify"; opens no connection
```

## Development

```bash
shopify app dev --skip-dependencies-installation
```

The CLI opens a tunnel, injects `SHOPIFY_API_KEY` / `SHOPIFY_API_SECRET`, and gives you a
preview URL in your development store's admin.

### A stable development tunnel (recommended)

`shopify app dev` opens a Cloudflare **quick tunnel** with a random address (`*.trycloudflare.com`). Quick tunnels
are for short tests: after the computer sleeps or the network changes, that address stops existing for good. The admin
keeps pointing at it, and the app shows the browser's "server IP address could not be found" page. A hard refresh
cannot fix it; only restarting `shopify app dev` (which opens a new tunnel and re-points the app) does.

The permanent fix is a tunnel with a **fixed hostname**, started on its own:

1. Run a tunnel that forwards `https://<your-hostname>` to `http://localhost:3456` and keep it running. Either:
   - **Cloudflare named tunnel** (needs a domain managed in your Cloudflare account): `cloudflared tunnel login`,
     `cloudflared tunnel create adpilot-dev`, `cloudflared tunnel route dns adpilot-dev dev-adpilot.<your-domain>`, a
     config whose ingress sends that hostname to `http://localhost:3456`, then `cloudflared tunnel run adpilot-dev`.
     It reconnects on its own and keeps the same address.
   - **ngrok** with a reserved/static domain (a free account includes one): `ngrok http 3456 --url=<your-static-domain>`
     (older versions use `--domain`).
2. Put the address in `.env`: `DEV_TUNNEL_URL=https://dev-adpilot.<your-domain>` (and `DEV_TUNNEL_PORT=3456`).
3. Start the app with `npm run dev:stable` instead of `shopify app dev`. It checks the settings and that the hostname
   resolves, then runs `shopify app dev --tunnel-url https://<host>:3456`. It refuses a quick-tunnel address.

The first run points the app's URLs at your fixed address (`automatically_update_urls_on_dev`); later runs reuse it, so a
sleep or a network change no longer breaks the open app. These commands are provider guidance, not tested in this repo:
check the provider's current docs. Without a stable tunnel, an open page now warns "AutoAds AI can't reach its server" and says
what to do (`components/polaris/ConnectionWatch.tsx`). `shopify app dev --use-localhost` avoids a tunnel entirely, but
webhooks (uninstall, product changes) cannot reach it.

## Checks

```bash
npm run typecheck
npm run lint          # includes the tenancy rule and the Polaris-only rule
npm test              # node:test via jiti (lib/**, components/**, eslint-rules/**)
npm run build
```

## Operations (queue worker)

```bash
npm run worker        # the BullMQ worker: a separate long-lived process; needs REDIS_URL
npm run jobs:status   # read-only: job counts per queue + worker heartbeat age
                      # exit 0 = running, 2 = no fresh heartbeat, 1 = Redis unreachable or unset
```

- **Production.** The app, the API and the daily cron (`/api/cron/retention`, 03:15 UTC) run
  on Vercel (`vercel.json`). The worker runs on Render as a Background Worker (`render.yaml`,
  Standard plan, `maxShutdownDelaySeconds: 300`). Values are entered in Render, never in git.
- **Redis** must be a TCP Redis with persistence and `maxmemory-policy noeviction`.
- **Graceful shutdown.** On SIGTERM the worker stops taking jobs, gives in-flight jobs up to
  280 s to settle, clears its heartbeat and exits. A job cut off after that is recovered by
  BullMQ's stalled check and the 15-minute stale-claim window.
- **In-app signal.** `/app` shows a warning banner when no worker heartbeat is fresh (3 min TTL; the worker beats once a minute).
- **Log alerts.** Set these up on Render's log stream or your log drain. Lines carry ids and
  codes only, never tokens or payloads.

  | Pattern | Meaning |
  |---|---|
  | `[worker] stalled job re-queued` | A job's lock expired (worker crash or a stalled event loop). It is retried |
  | `[worker] in-flight jobs did not finish in time` | Shutdown hit the 280 s limit. The jobs will be recovered |
  | `redis connection error` | The app or the worker cannot reach Redis. Queued work waits |
  | `[db-guard] STOPPED` | The worker refused to start against the wrong database |
  | `[worker] REDIS_URL is not set` | The worker refused to start |
