# This is NOT the Next.js you know

This project targets **Next.js 16** (pinned at 16.2.6). It has breaking changes: APIs,
conventions and file structure may all differ from your training data. Read the relevant
guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.

- Route protection lives in **`proxy.ts`**, not `middleware.ts`.
- `params` and `searchParams` in route handlers and pages are **Promises**.
- A path on the proxy's public list is not thereby unprotected. Webhook, cron and OAuth
  callback routes do their own verification (HMAC, `CRON_SECRET`, signed state + nonce).

# This is an embedded Shopify app

- UI is **Polaris web components (`<s-*>`) + App Bridge only**. No Tailwind, no CSS, no
  icon packs, no `className`/`style`, no raw `<svg>/<canvas>/<button>/<input>/<img>`. Lint
  enforces it, and `eslint-disable` comments are ignored in `app/**` and `components/**`.
- The tenant is the shop from a **verified** session token (URL `id_token` on a document
  load, `Authorization: Bearer` on fetches, client navigations and bounce re-requests).
  Never trust a shop, workspace or user id from a URL, body or header on its own.

# Project rules that override convenience

- `../adpilot-saas/` is **READ-ONLY reference material**. Never modify it, import from it,
  connect to its database (`adpilot_saas`) or copy its `.env` values.
- Before any database write, migration, index build, seed or cleanup: run
  `npm run db:verify` and **STOP** if the name is not `adpilot_shopify`.
- Never log a token, secret, webhook body or `.env` value.
- `CLAUDE.md` holds the rules and the record of what was actually verified. `PLAN.md` is the
  build plan. Every phase needs the user's approval before it starts.
