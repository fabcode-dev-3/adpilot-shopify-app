# AdPilot for Shopify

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
- **In-app signal.** `/app` shows a warning banner when no worker heartbeat is fresh (60 s TTL).
- **Log alerts.** Set these up on Render's log stream or your log drain. Lines carry ids and
  codes only, never tokens or payloads.

  | Pattern | Meaning |
  |---|---|
  | `[worker] stalled job re-queued` | A job's lock expired (worker crash or a stalled event loop). It is retried |
  | `[worker] in-flight jobs did not finish in time` | Shutdown hit the 280 s limit. The jobs will be recovered |
  | `redis connection error` | The app or the worker cannot reach Redis. Queued work waits |
  | `[db-guard] STOPPED` | The worker refused to start against the wrong database |
  | `[worker] REDIS_URL is not set` | The worker refused to start |
