# Phase 0 report: architecture verification (2026-12-04)

Status: **Phase 0a (research and static verification) is done. Phase 0b (the live proof in a
development store) is blocked** until you log in to the Shopify CLI (§9).

Nothing in this phase wrote application code, installed a dependency, connected to a
database, Redis, Shopify, Google, Meta or an AI provider, or modified `adpilot-saas`.

## Sources

- Shopify developer documentation, read through Shopify's docs search on 2026-12-04:
  - access tokens and token exchange;
  - migrating to expiring offline tokens;
  - ID tokens;
  - the App Bridge Resource Fetching API;
  - privacy-law compliance webhooks;
  - webhook verification;
  - API versioning;
  - App Store requirements and best practices;
  - App Bridge web components.
- The Next.js **16.2.6** package source, downloaded to a scratch folder and read only. This
  is the version `adpilot-saas` uses.
- `adpilot-saas` configuration. Only key **names**, hosts and versions were read. No secret
  value was printed.

---

## 1. Findings that change the earlier plan

| # | Finding (Shopify docs) | Effect |
|---|---|---|
| F1 | **Expiring offline access tokens are mandatory for public apps** (since 2026-04-01). Public apps still on non-expiring tokens are **delisted on 2027-01-01**. Token exchange must send `expiring=1`. The access token lasts **1 hour**; the refresh token lasts **90 days** and can be shortened by refreshing. Every refresh returns a **new** refresh token, which must replace the old one. A new token exchange **retires** older tokens for the store. Terminal refresh failure is `401 {"error":"invalid_request"}`, which means "stop, and run token exchange the next time the merchant opens the app". Shopify says to **refresh one store at a time**, because two concurrent refreshes leave one worker holding a dead token | **S4 revised.** The SaaS model (`accessTokenEnc` only, never expires) is wrong for this app. See §4 |
| F2 | When the ID token has expired at exchange time, Shopify answers **400**. The app must translate that into **401 + `X-Shopify-Retry-Invalid-Session-Request: 1`** so App Bridge gets a new token and retries once. 5xx is reserved for failures a fresh token cannot fix | Built into `requireShopSession` |
| F3 | **App Bridge intercepts `fetch()`.** Any request to the app's own domain gets `Authorization: Bearer <ID token>` (plus `Accept-Language`), unless the request already sets `Authorization`. ID tokens live about 1 minute; App Bridge may return a cached token with less than a minute left | Client code uses plain `fetch`. Never set `Authorization` by hand |
| F4 | **Latest stable Admin API is `2026-10`** (supported until 2027-10-16). `2027-01` is the release candidate. `adpilot-saas` pins `2026-07`; the SaaS code default is `2025-01`, which is no longer supported. Shopify recommends upgrading every quarter. Apps that use an API deprecated within 90 days **cannot be submitted** | Pin `2026-10` and review quarterly |
| F5 | **Compliance webhooks** (`customers/data_request`, `customers/redact`, `shop/redact`) must be declared in the **app TOML**; they cannot be created by API. They must accept POST + JSON and **return 401 on an invalid HMAC**. If they are missing or don't respond, the app is rejected at review | Phase 2 deliverable |
| F6 | **`shop/redact` arrives 48 h after uninstall.** All Merchant Data must be deleted **within 30 days of uninstall** (unless law requires otherwise). `customers/redact` arrives 5 days after the request and only matters if the app holds customer or order data | **S5 revised.** See §5. The SaaS rule "audit log survives deletion for 24 months" cannot carry over unchanged |
| F7 | Since 2025, **pre-submission checks verify that embedded apps use session tokens.** Ad blockers can block ID tokens during review | Already the design |
| F8 | New public apps must use the **GraphQL Admin API only**. REST is legacy | The SaaS already uses GraphQL only |
| F9 | Review requires: a screencast in English, **valid test credentials with full access for third-party integrations** (so a Google Ads test account and a Meta test ad account), a privacy policy, support contact, and listing rules (no stats, testimonials or URLs in the listing or screenshots) | Phase 10 checklist |

## 2. Next.js compatibility (S1 and S12)

**Static verification result: no technical blocker found.**

- **Client-side navigation is covered.** In Next.js 16.2.6,
  `dist/client/components/router-reducer/fetch-server-response.js` (`createFetch`, lines
  284–316) loads every page navigation and prefetch with the **global `fetch()`**, looked up
  when the call is made, with `credentials: 'same-origin'` and **no `Authorization`
  header**. App Bridge's interception (F3) should therefore attach the ID token to every
  page navigation, so server components can verify it.
- **The first page load is still unproven.** A full page load is not a `fetch()`. The server
  can read the shop's ID token only if the admin passes it in the iframe URL (`id_token`
  query parameter). The plan is:
  - verify `id_token` when it is present;
  - otherwise return a minimal "bounce" page that loads App Bridge and reloads with a
    fresh token.

  The docs searched did not describe the URL parameter explicitly, so **this is the main
  item Phase 0b must prove live.**
- **The fallback does not change the architecture.** If either point fails live, pages
  become thin client components that read from the authenticated `GET` API routes. Repos
  and routes stay the same.
- **Nothing found requires React Router.** The React Router template is Shopify's
  convenience layer over the same token exchange, which can also be implemented directly
  (Shopify documents "Authenticate an embedded app without a template").

## 3. Architecture

```
Merchant browser (Shopify admin)
 └─ iframe: Next.js app on Vercel  ── App Bridge (CDN) + Polaris web components (CDN)
      │  every fetch / RSC navigation carries  Authorization: Bearer <ID token>
      ▼
 Vercel (Next.js 16 App Router, Node runtime)
  ├─ proxy.ts ............ per-shop CSP frame-ancestors; public paths for webhooks/cron/oauth
  ├─ requireShopSession .. verify ID token (HS256, aud=client_id, iss/dest match, exp/nbf)
  │                        → shop → Workspace (one per installation) → staff sub
  ├─ ensureInstalled ..... token exchange (expiring=1) when no usable token; single-flight
  ├─ /api/webhooks/* ..... HMAC over raw body → 401 if invalid → enqueue → 200 fast
  ├─ /api/oauth/{google,meta}/* top-level OAuth (see §6)
  ├─ /api/cron/retention . Vercel Cron, Bearer CRON_SECRET
  └─ /api/** ............. ported AdPilot routes (workspace from session only)
      │
      ├── MongoDB Atlas  database `adpilot_shopify`
      ├── Redis (prod)   BullMQ prefix `adpilot_shopify`, rate limits, locks
      └── Cloudinary     folder `adpilot-shopify/workspaces/{workspaceId}/`
 Render Background Worker  `npm run worker` (BullMQ) → same Mongo / Redis / Cloudinary
 External: Shopify Admin GraphQL 2026-10 · Google Ads API v25 · Merchant API · Meta Graph v23.0
           Anthropic · Replicate · Firecrawl · DataForSEO
```

## 4. Authentication and token lifecycle

| Step | What happens |
|---|---|
| **Install** | Shopify managed installation using the scopes in `shopify.app.toml`. There is no install route of our own |
| **First open** | The first request carrying a valid ID token runs `ensureInstalled(shop)`. It upserts the `Workspace` (unique `shopDomain`), runs **token exchange with `expiring=1`**, stores the access token and refresh token **encrypted** with their expiry times, reads `shop { name primaryDomain currencyCode ianaTimezone }`, and enqueues the first product sync |
| **Every API request** | Verify the ID token (F2/F3) and resolve the Workspace from `dest`. **Never** run a token exchange per request; that would retire the token the worker is using (F1) |
| **Shopify API call** (route or worker) | `withShopifyAccessToken(workspaceId, fn)`: if the access token expires within 5 minutes, refresh **under a per-shop lock**, store the **new** refresh token, then call `fn`. Transient errors (network, 5xx, 429) retry with the same refresh token. On the terminal 401, mark the connection `needs_reauth` and fail the job with "open AdPilot to reconnect". The next app open runs token exchange again |
| **Refresh token near 90 days** | A daily cron refreshes any installation whose refresh token expires within 14 days, so inactive merchants' background work keeps running |
| **Reinstall** | Same shop: `uninstalledAt` is cleared and a fresh token exchange runs. Google and Meta must be reconnected, because uninstall destroyed those credentials |
| **Attribution** | The ID token `sub` (Shopify staff user id) is stored in `*ByUserId` fields. Online tokens are not needed |

## 5. Uninstall, data deletion, privacy

| Event | Action |
|---|---|
| `app/uninstalled` | Verify HMAC. Set `uninstalledAt`. **Destroy all credentials now**: delete the Shopify tokens; best-effort revoke at Google and Meta, then delete. Cancel queued jobs (the job guard refuses uninstalled workspaces). Live ad campaigns **keep running** on the merchant's ad accounts. Settings warns about this permanently, because no UI is shown at uninstall time. The payload (shop owner name, email, address) is **not stored** |
| `shop/redact` (+48 h) | Run the full cascade: every workspace collection, Cloudinary objects, Redis keys **and the workspace's audit rows**. What remains is one **non-identifying deletion receipt** (a hash of the workspace id + timestamp), so we can prove the deletion happened. **Supersedes the SaaS 24-month audit retention** for uninstalled shops (F6) |
| Backstop | A daily cron cascades any workspace uninstalled more than **25 days** ago, in case `shop/redact` never arrives. That keeps us inside the 30-day limit |
| `customers/data_request`, `customers/redact` | AdPilot holds **no Shopify customer or order data** (scope is `read_products` only). Verify HMAC, write an audit row with no personal data, answer 200. Document this in the privacy policy |
| Database backups | Atlas backups keep deleted data until they expire. The privacy policy must say so, and backup retention must be shorter than or equal to 30 days |

## 6. Google and Meta OAuth from an embedded app (S7)

Consent screens refuse to load in iframes, so the flow goes top-level. **This design closes
the "attacker sends their auth link to a victim" hole.** The SaaS closed it with its session
cookie; here it is closed with a first-party cookie set at the top level, which is not a
third-party cookie.

1. In the iframe: `POST /api/connections/google/start` (session token). The server creates
   the signed `state` (workspaceId, shop, staff sub, flow, nonce, 10-minute TTL), a PKCE
   pair (Google), and a **single-use launch ticket** (60 s). It returns `/oauth/launch?ticket=…`.
2. `window.open(launchUrl, "_top")`. This is **our** domain at the top level. The server
   consumes the ticket, sets an `HttpOnly; Secure; SameSite=Lax` cookie holding a hash of
   the nonce, and redirects to Google or Meta.
3. The callback (top-level, our domain) checks, in order: the provider `error`; the state
   signature and expiry; the **cookie nonce = state nonce**; the atomic single-use nonce
   claim; the exact redirect URI; the PKCE verifier. It then exchanges the code, encrypts
   the token and audits.
4. It redirects to `https://{shop}/admin/apps/{client_id}/app/settings?google=connected`,
   which returns the merchant to the embedded app. **The exact return URL is verified live
   in 0b.**

Meta keeps the SaaS design: `appsecret_proof`, `auth_type=rerequest`, and no PKCE (Meta's
web login is not set up for it in the SaaS).

## 7. Shopify scopes

| Scope | Why | Status |
|---|---|---|
| `read_products` | Product sync (title, description, price, images, `onlineStoreUrl`, status, inventory); `products/*` webhooks | **Requested** |
| none extra | `shop { name primaryDomain currencyCode }` needs no extra scope | — |
| Not requested | Orders, customers, content, themes, marketing events. **Each one needs a stated feature reason and your approval (S9)** | — |

Direct API access from the browser (`shopify:admin/` fetch) is **not enabled**. All Admin
calls go through the server.

## 8. Credentials and accounts: what exists, what is missing

**Read from `adpilot-saas/.env` (names and hosts only):**

| Item | State | Use in the Shopify app |
|---|---|---|
| `ANTHROPIC_API_KEY`, `REPLICATE_API_TOKEN`, `FIRECRAWL_API_KEY`, `DATAFORSEO_LOGIN/PASSWORD` + codes, `CLOUDINARY_*` | Set | **Reusable** (service credentials). Cloudinary gets a new prefix `adpilot-shopify` (the SaaS uses `ads-pilot-saas`) |
| `GOOGLE_OAUTH_CLIENT_ID/SECRET`, `GOOGLE_ADS_DEVELOPER_TOKEN` | Set | **Reusable**, but you must **add this app's redirect URIs** to the OAuth client. Today only `http://localhost:3000/api/oauth/google/callback` is registered |
| `META_APP_ID/SECRET`, `META_API_VERSION` (v23.0) | Set | **Reusable**: add this app's domain and redirect URI in the Meta app settings |
| `SHOPIFY_API_KEY/SECRET`, `SHOPIFY_API_VERSION` (2026-07) | Set | Belongs to the SaaS's Shopify app (legacy code-grant flow). **Recommendation: create a new app "AdPilot"** in your Partner/Dev Dashboard for the embedded public app, so the SaaS keeps working and this app gets its own settings, webhooks and TOML |
| `MONGO_URI` | Set (`cluster0.e1oxcle.mongodb.net`) | Same cluster is fine for development, using a **new database `adpilot_shopify`**. Production tier: see §10 |
| `REDIS_URL` | `redis://localhost:6379` | Local is fine for development. **Production Redis is missing** |
| `TOKEN_ENCRYPTION_KEYS`, `CRON_SECRET`, `NEXTAUTH_SECRET` | Set | **Not reused.** These are SaaS secrets; the new app generates its own (`TOKEN_ENCRYPTION_KEYS`, `CRON_SECRET`, `OAUTH_STATE_SECRET`) |
| `OAUTH_STATE_SECRET` | **Empty** in the SaaS (it fell back to `NEXTAUTH_SECRET`) | **New value required** |
| `GOOGLE_ADS_API_VERSION`, `AI_COST_CEILING_*`, `DATAFORSEO_BID_CURRENCY_MULTIPLIER` | Empty | Code defaults apply (v25, $5/day, $60/month). Optional |
| `RESEND_*`, `NEXTAUTH_*`, `AUTH_*` | Set | **Not used** (S13) |

**Missing, needed from you:**

1. A new Shopify app in your Partner/Dev Dashboard, linked with `shopify app config link`
   (interactive login, so you run it).
2. Your development store name.
3. A **stable dev tunnel URL**: an ngrok static domain or a Cloudflare named tunnel. Google
   and Meta need fixed redirect URIs, and the default `shopify app dev` tunnel URL changes
   on every run.
4. **Production (later):**
   - a Vercel project + domain;
   - a Render account;
   - production Redis;
   - a MongoDB production tier;
   - a privacy policy URL and support email;
   - Google Ads and Meta **test** accounts for the reviewers.

**Long lead time, separate from Shopify.** These are SaaS register items V1, V2 and V8, and
they now block the public launch:

- **Google OAuth app verification** for the `adwords` scope (V2).
- **Google Ads API access level** for the Cloud project (V1).
- **Meta App Review + Business Verification** for `ads_management`, `pages_show_list`,
  `business_management`, `pages_manage_ads` and `pages_read_engagement` (V8).

Until they clear, only test users can connect ads accounts. **Start these applications
early.**

## 9. Phase 0b: the live proof (needs you)

You run:

```bash
cd "d:/New Projects/ADPILOT MAIN/adpilot-shopify-app"
shopify app config link     # choose/create the new "AdPilot" app → writes shopify.app.toml
```

Then I build a **throw-away** spike in `adpilot-shopify-app/_spike/`, deleted after the
phase. `shopify app dev` (which you start, because it may ask you to log in) serves it in
the development store. It must prove:

1. The app loads embedded; App Bridge and Polaris render.
2. The first document load has a verifiable `id_token`, or the bounce page works.
3. RSC navigation requests carry `Authorization: Bearer`, and server components verify it
   (S12).
4. Token exchange with `expiring=1` returns access + refresh tokens. A refresh works and
   returns a new refresh token. A `shop` query succeeds.
5. `app/uninstalled` and a compliance webhook arrive. A tampered HMAC gets 401.
6. A top-level window opened from the iframe returns to the embedded app (the §6 return URL).

The results go into the CLAUDE.md changelog, and S12 becomes confirmed or changed.

## 10. Hosting and expected costs (to confirm before deployment)

These are **approximate list prices from my knowledge, not quotes. Check them at deployment
time.**

| Component | Requirement | Suggested tier | Approx. / month |
|---|---|---|---|
| Vercel | Commercial use, function duration up to 300 s (store crawl route), cron | **Pro** (Hobby is non-commercial with short limits) | ~$20 per member + usage |
| Render Background Worker | Always on; handles image bytes (Replicate → Cloudinary → Meta); concurrency 4 | **Standard (2 GB)**. Starter (512 MB) is likely too small | ~$25 |
| Redis | TCP (not REST), **persistence on, `maxmemory-policy noeviction`** (BullMQ requirement) | Render Key Value paid tier, or Upstash fixed plan | ~$10–20 |
| MongoDB Atlas | Backups (≤30-day retention, §5), dedicated resources | **M10**. Flex is possible for a small beta | ~$57 (M10) |
| Cloudinary | Existing account | Existing plan; watch credits | $0–89 |
| **Fixed total** | | | **≈ $110–130 + usage** |
| Usage-based | Anthropic, Replicate, Firecrawl, DataForSEO | Capped per shop by cost ceilings ($5/day, $60/month default) | Grows with merchants |

**Worker production readiness (Phase 4):**

- Graceful SIGTERM drain (already in the SaaS).
- BullMQ stalled-job detection.
- Heartbeat to Redis plus the "worker not running" banner (already in the SaaS).
- Render auto-restart.
- Classified retries (already in the SaaS).
- `JobRun` records.
- An operator `npm run jobs:status` script.
- Render log alerts.

The worker runs no HTTP server, so there is no HTTP health check.

## 11. Polaris-only consequences (exceptions not approved)

| SaaS feature | Polaris-only approach | Behaviour change? |
|---|---|---|
| Performance charts | "Metrics card" composition (`s-grid` of `s-box` with totals and period change) plus a daily `s-table`. A missing day shows "—", never 0 | Visual only; same data |
| Ad previews (Google search ad, Meta feed/story/carousel) | Polaris layout: `s-box` + `s-image` + `s-text` + `s-badge` showing the same fields and truncation warnings | Looks less like the real ad; same content checks |
| Assistant chat drawer | A full `/app/assistant` page from `s-section`, `s-text-area`, `s-button`, `s-badge`; streaming text into `s-paragraph` | Page instead of drawer |
| **Image crop** (Google Local / YouTube need exact 1.91:1 and 1:1) | **Needs your decision before Phase 7:** **(A)** Cloudinary crops on its side (no `sharp`); the merchant chooses the focus (Center / Top / Bottom / Left / Right / Auto) with `s-select` and approves an `s-image` preview. **(B)** Accept only images already at the exact ratio, and refuse others with the required size. **(C)** Omit Local/YouTube images (this would remove those objectives) | A = closest to the SaaS. B is stricter. C removes features |
| QuickJump (⌘K) | Kept: `s-modal` + `s-search-field` for pages and campaigns (business switching removed) | Smaller |
| Theme toggle, marketing site, login, teams, workspace switching | Removed (the admin owns them) | Documented removals |

## 12. Unresolved items

1. The first-load `id_token` and RSC header behaviour, which needs the live test (0b).
2. Whether the installed `@shopify/shopify-api` version supports `expiring=1` and refresh.
   If not, implement the two POSTs directly (about 60 lines). Checked at Phase 1 install.
3. Image-crop option A, B or C (§11).
4. The exact return URL into the embedded app after Google or Meta OAuth (0b).
5. Google V1/V2 and Meta V8 approvals. These are external and long-lead.
6. Inherited SaaS gaps, carried and not fixed:
   - retail PMax asset group;
   - nothing writes `seedPool`;
   - the conversion gate is not built;
   - `connection.verify` is never enqueued.
