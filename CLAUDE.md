# CLAUDE.md — AdPilot for Shopify (public, embedded Google Ads + Meta Ads app; each installation serves only its own store)

> **What this project is.** A conversion of `../adpilot-saas/` (a working, multi-tenant
> Next.js SaaS) into an **embedded Shopify admin app**. The features, business rules and
> safety disciplines stay **the same**. What changes is who the tenant is, how a request is
> authenticated, and how the UI is drawn.
>
> **`PLAN.md` is the build plan; `PHASE0_REPORT.md` holds the verified architecture research.** This file holds the rules and the living record of what
> has been built and checked. **Every phase needs the user's explicit approval before it
> starts.** A finished phase does not mean the next one is approved.
>
> **Append to the Changelog at the end of every phase. Never claim more than was checked.**
> Say plainly what was *not* verified. That discipline is the most valuable thing
> `../adpilot-saas/CLAUDE.md` contains, and it applies here unchanged.

---

## 1. The three rules that override everything else

### Rule 1: Polaris only, for every piece of UI

- **All UI is built with Shopify Polaris web components** (`<s-page>`, `<s-section>`,
  `<s-button>`, `<s-text-field>`, `<s-table>`, `<s-modal>`, `<s-banner>`, `<s-badge>`, …),
  plus **App Bridge** for the admin chrome (nav menu, title bar, toast, save bar, modal,
  resource picker, loading bar).
- Polaris web components are loaded from Shopify's CDN (`polaris.js`) and need **no import**.
  Types come from `@shopify/polaris-types` and `@shopify/app-bridge-types`. The React hook
  comes from `@shopify/app-bridge-react` (`useAppBridge`).
- **Forbidden:**
  - Tailwind and any CSS framework.
  - Custom design tokens, `globals.css` themes, and dark/light theme code.
  - `lucide-react` and other icon packs. Use `<s-icon type="…">`.
  - `framer-motion` and other animation libraries.
  - Polaris React (`@shopify/polaris`, which is deprecated). Never import `@shopify/polaris`,
    `@shopify/polaris-react` or `@shopify/polaris-web-components`.
  - Any third-party component library.
  - Hand-built buttons, inputs, cards, modals, toasts, badges or tooltips made from raw HTML
    and CSS.
- **Prop syntax:** camelCase (`alignItems`, `gridTemplateColumns`). String keyword props
  (`padding`, `gap`, `tone`, `variant`) always take a string value, never boolean shorthand.
- **Columns:** use `s-grid` when form fields and actions must line up in columns. Use an
  inline `s-stack` only for content that sizes itself (badges, buttons, text).
- **There is ONE UI exception, and only one (user decision, 2026-12-10): the PUBLIC LANDING PAGE, `components/landing/**`,
  shown at `/` outside the Shopify admin.** It may use its own CSS module and plain HTML (`className`, `<svg>`, `<img>`,
  `<button>`, `<input>`) so it can be a modern marketing page. The exception is built into the lint config
  (`eslint-rules/polaris-only.mjs` → `LANDING_FILES`), scoped to that one folder by glob, and proven narrow by tests: inside
  it Tailwind, icon/animation/UI libraries, inline `style`, `dangerouslySetInnerHTML`, `<style>`, `<iframe>`, `<video>`
  and `<canvas>` stay banned, inline `eslint-disable` still does nothing, and it does **not** reach `app/**`, the admin pages
  or any other component. **Everything inside the Shopify admin remains Polaris-only with no exceptions.**
- On 2026-12-04 (before that) the user declined custom UI for charts,
  image cropping, ad previews and the assistant chat.
  - **Charts** become Polaris metrics cards plus daily `s-table`s.
  - **Ad previews** become Polaris layouts.
  - **The assistant** becomes a Polaris page.
  - **Image cropping** uses option A (user decision, 2026-12-04): Cloudinary crops on its
    side; the merchant picks the focus with `s-select` and approves an `s-image` preview.
  - **Never draw UI with SVG, `<canvas>`, raw HTML elements styled by hand, or inline
    styles.**
- **Enforcement:**
  - A lint rule refuses `lucide-react`, `framer-motion`, `tailwind*`, `@shopify/polaris`,
    `clsx` and `tailwind-merge` imports.
  - It also refuses `className=` and `style=` props, and `<svg>` and `<canvas>` elements, in
    `components/**` and `app/**`.
  - The only allow-list is the public landing folder (above). Do not silence the rule with a disable comment; use Polaris.

### Rule 2: The app serves only the store it is installed on

- **The tenant is the Shopify shop.**
  - The shop comes **only** from a verified App Bridge session token: the `dest` claim of a
    JWT signed with `SHOPIFY_API_SECRET`, with `aud` equal to `SHOPIFY_API_KEY`.
  - Webhooks are the exception: there, the shop comes from an HMAC-verified webhook header.
  - **A shop domain, workspace id or user id taken from a URL, query string, body or header
    is never trusted on its own.**
- **One installation means one internal `Workspace`.**
  - The `workspaceId` (a string UUID) is kept as the internal tenant key, because every
    ported repo function, encryption AAD, queue payload, rate-limit key and Cloudinary prefix
    is built on it.
  - It is **resolved from the verified shop on the server**. The browser never names it.
- **The following do not exist:**
  - a list of businesses, workspace switching, or a "create" or "add a business" action;
  - email/password login, sign-up, password reset, or NextAuth;
  - teams or invites (Shopify staff permissions decide who can open the app);
  - a marketing homepage;
  - a "connect your Shopify store" step (installing the app *is* the connection).
- **No cross-shop data, ever.** No aggregate, benchmark, shared cache, shared prompt input or
  fallback credential crosses from one shop to another. The SaaS tenancy invariants (§4) still
  apply, with "Workspace" read as "this installation".
- **Distribution: a PUBLIC Shopify App Store app** (user decision, 2026-12-04). Every
  merchant who installs AdPilot automatically gets their own isolated Workspace tied to their
  shop.
  - Many independent installations run side by side.
  - Each installation sees only its own store.
  - Isolation covers MongoDB, Redis keys and queue jobs, AI prompts, caches, fingerprints and
    Cloudinary files.

### Rule 3: Same features, same behaviour

- The goal is **feature parity with `../adpilot-saas/`**. That means the Google Ads flows
  (Search, Shopping, PMax, App promotion, Local store visits, YouTube), the Meta flows,
  keywords, ad copy, policy review and fix, images, launch, relaunch, stats, optimizer,
  recommendations, reports, existing-campaign management, store knowledge and the AI
  assistant.
- **Logic is ported, not redesigned.** Copy domain modules (`lib/**`) across with their
  tests. Change only what the tenant/auth/UI conversion forces. Record every such change in
  the changelog.
- **Known gaps in the SaaS are carried across as gaps, not silently fixed:**
  - retail PMax sends ad groups rather than an asset group (D67);
  - nothing writes `StoreCrawl.seedPool`;
  - the conversion-tracking gate for Sales/Leads is described but not built;
  - `connection.verify` is registered but never enqueued.

  Fixing any of these is a separate, approved task.
- **The parity checklist in `PLAN.md` §6 is the definition of done.**

---

## 2. The reference project is READ-ONLY

- `../adpilot-saas/` is **reference material**.
  - **Never modify it.** No writes, refactors, "cleanup" or convenience edits.
  - **Never import from it.** No relative import, path alias, symlink or shared
    `node_modules`. Code is **copied and adapted** into this project.
  - **Never connect to its database** (`adpilot_saas`), its Redis prefix (`adpilot_saas`) or
    its Cloudinary folder (`adpilot-saas/`). Not to read, and certainly not to write.
  - **Never copy its `.env` values.** This project has its own `.env` and `.env.example`.
- **Before porting a module, read it, together with the matching section of
  `../adpilot-saas/CLAUDE.md`.** Most rules there were learned from a real defect. Its
  "Confirmed decisions" D1–D67 apply here unless §5 below says otherwise.

---

## 3. Architecture

| Layer | Choice | Note |
|---|---|---|
| Framework | **Next.js 16 App Router** (kept from the SaaS) | Shopify's official Node templates use React Router. Keeping Next.js is decision **S1**, made to reuse about 950 files. Route protection lives in `proxy.ts`, not `middleware.ts`. `params` is a Promise. Read `node_modules/next/dist/docs/` before writing Next-specific code |
| Shopify auth | **Own code over direct HTTPS** in `lib/shopify-auth/` (S1 allows this) | Session-token verify, **token exchange** (`expiring=1`), refresh, webhook HMAC. `@shopify/shopify-api` was **removed in Phase 2**: its `decodeSessionToken` error message embeds the raw token, and it does not check `iss`/`dest`. Admin GraphQL goes through `lib/shopify/api.ts` |
| Install | **Shopify managed installation** | Scopes are declared in `shopify.app.toml`. There is no OAuth authorization-code flow for Shopify |
| Embedded UI | **App Bridge** (CDN `app-bridge.js`, `<meta name="shopify-api-key">`) + **Polaris web components** (CDN `polaris.js`) | App Bridge must be the first script in `<head>` and loaded synchronously |
| Client → server auth | App Bridge session token. App Bridge adds `Authorization: Bearer <id token>` to `fetch` automatically; `shopify.idToken()` gets one explicitly | Tokens live about 1 minute. They are verified on **every** API request |
| Language | TypeScript strict, **no `any`** | |
| Database | MongoDB via Mongoose, **own database `adpilot_shopify`** | The SaaS's name guard is ported with the new name (see §7) |
| Encryption | Node `crypto` AES-256-GCM, versioned keys + AAD `collection:workspaceId:field` | Ported unchanged. It encrypts the Shopify offline token, the Google refresh tokens and the Meta long-lived token |
| Queue | BullMQ 6 + ioredis 6 over `REDIS_URL`; worker is a separate process (`npm run worker`) | Prefix `adpilot_shopify` |
| AI | Anthropic Messages API over REST (no SDK) | Model resolver ported unchanged (`lib/ai/model.ts`) |
| Images | Replicate (REST), **Cloudinary** (REST) under `adpilot-shopify/workspaces/{workspaceId}/` | No `sharp` (D55) |
| Crawl | Firecrawl (REST) | The store URL is the shop's primary domain and cannot be edited |
| Keywords | Keyword Planner CSV + DataForSEO + Claude | Unchanged |
| Ad platforms | Google Ads REST API (v25), Google Merchant API, Meta Graph API (v23.0) | Unchanged. They are reached through their own OAuth, which opens top-level, outside the iframe (§6) |
| Shopify Admin API | GraphQL only (REST is legacy for new public apps), one entry point `lib/shopify/api.ts` | **`2026-10`** (latest stable as of 2026-12-04; supported until 2027-10-16). Review every quarter; submission is refused for an API deprecated within 90 days |
| Shopify tokens | **Expiring offline tokens** (`expiring=1`): access token 1 h, refresh token 90 days | Mandatory for public apps. Non-expiring public apps are delisted on 2027-01-01. See §6 |
| Hosting | **Vercel** (Next.js app + API + cron) · **Render Background Worker** (BullMQ) · production **Redis** (TCP, persistence, `noeviction`) · **MongoDB Atlas** · **Cloudinary** | User decision, 2026-12-04. Costs are reported before deployment (`PHASE0_REPORT.md` §10) |
| Scheduling | Vercel Cron (retention). **No `node-cron`** | |
| Dev | Shopify CLI `shopify app dev` (tunnel + dev store) | |

### Request authentication: the one door

```
Document load (admin iframe)  → ?shop=&host=&id_token=…
   proxy.ts: per-shop CSP header  frame-ancestors https://{shop} https://admin.shopify.com
   server: verify id_token → shop → ensureInstalled(shop) (token exchange if no offline token)
API request (fetch from the app) → Authorization: Bearer <session token>
   requireShopSession(request) → { shop, workspaceId, staffUserId(sub) }  or 401
     + the X-Shopify-Retry-Invalid-Session-Request header, so App Bridge retries
Webhook → verify X-Shopify-Hmac-Sha256 over the RAW body → shop from header
Cron   → checkCronAuth (Bearer CRON_SECRET, 503 if unset)
Google/Meta OAuth callback (top-level, no session token) → signed state + single-use nonce
                                                         bound to workspaceId + shop
```

- **Where the token comes from** (proved live in Phase 0b):
  - A document load from the admin: `?id_token=` in the URL.
  - A `fetch()` and a Next.js client navigation: the `Authorization: Bearer` header, added
    by App Bridge.
  - **A page load with no token** (expired or missing): redirect to `/bounce` with every
    query param except `id_token`, plus `shopify-reload=<same path and params>`. App Bridge
    then **re-requests the page with `fetch()`** (header `X-Shopify-Bounce: 1`), so the token
    arrives in **`Authorization`, not in the URL**. Pages must therefore accept the token
    from either place.
- **`lib/shopify-auth/session.ts` is the only place a session token is verified.**
- **`lib/workspace/access.ts` is the only place a shop is mapped to a Workspace.** It keeps
  the SaaS helper names (`assertWorkspaceAccess`, `loadWorkspaceView`) so the ported routes
  change as little as possible. Its input is the verified session, not a user id plus a URL id.
- Every API route authenticates **first**, before parsing the body. This is defence in
  depth, even if `proxy.ts` grows checks.

### URL shape

- Pages: `/app/...` (for example `/app/campaigns`, `/app/pipelines/[pipelineId]/keywords`).
- APIs: `/api/...` (for example `/api/pipelines/[pipelineId]/launch`).
- **There is no `[id]` workspace segment anywhere.** The workspace always comes from the
  session (decision **S3**).
- Child resource ids (`pipelineId`, `campaignId`, …) are still always queried as
  `{ _id, workspaceId }` (tenancy invariant 3).

---

## 4. Tenancy invariants (ported from the SaaS; "Workspace" = this installation)

1. No workspace-owned collection is ever queried without a `workspaceId` filter. This covers
   reads, writes, aggregations, counts and deletes.
2. Authorization goes through exactly one helper chain: `requireShopSession`, then the
   Workspace. Never write an inline `{ shopDomain: … }` predicate in a route.
3. A document id is never an authorization check. Always query `{ _id, workspaceId }`.
4. Credentials resolve from the Workspace on every platform call. There is no `.env`
   merchant credential, no fallback and no silent substitution. If nothing is connected, the
   feature is unavailable **and the reason is stated**.
5. No data from one shop informs, enriches, aggregates, trains, benchmarks or decides
   anything for another shop.
6. Every cache key, prompt input, fingerprint, queue job, storage prefix and generated
   artifact carries the `workspaceId`.

**How this is enforced:** the repository layer `lib/db/repo/*` is the only code that may
call the models, and `workspaceId` is always the first argument. A lint rule forbids value
imports of `lib/db/models` from outside `lib/db/`. Both are ported from the SaaS (D9, D16).

---

## 5. Decisions

Decisions D1–D67 in `../adpilot-saas/CLAUDE.md` **carry over**, except where an S-decision
below supersedes them.

**S1–S14 were approved by the user on 2026-12-04**, with the clarifications folded into each
row. **S12 was confirmed by the Phase 0b live run.** The revisions that came out of
Phase 0 research are marked "rev.".

| # | Decision | Supersedes | Status |
|---|---|---|---|
| **S1** | Keep **Next.js 16 App Router** and use Shopify's auth APIs directly (`@shopify/shopify-api`, or direct HTTPS calls where the library lacks a feature). Move to React Router **only** if a genuine Shopify or technical requirement makes Next.js unsuitable. Phase 0a found none (`PHASE0_REPORT.md` §2) | — | ✅ approved 2026-12-04 |
| **S2** | **Strict Polaris web components + App Bridge only.** No exceptions (§1 Rule 1). Tailwind, the custom UI kit, `globals.css`, the theme toggle, lucide and framer-motion are removed | SaaS UI stack | ✅ approved 2026-12-04 |
| **S3** | **The Workspace comes from the verified Shopify session only.** URLs have no `[id]` segment, and the browser never names a workspace | D22 (adapted) | ✅ approved 2026-12-04 |
| **S4** rev. | **Installation = connection.** Shopify managed install plus **token exchange with `expiring=1`**. Store `accessTokenEnc`, `refreshTokenEnc`, `accessTokenExpiresAt` and `refreshTokenExpiresAt`, all **encrypted** where they are tokens. Refresh before expiry under a **per-shop lock**, and **always store the new refresh token** that comes back. Transient refresh errors are retried. The terminal `401 invalid_request` sets `needs_reauth`, and the next app open runs token exchange again. Never run token exchange per request (it retires the worker's token). A daily cron refreshes tokens within 14 days of refresh-token expiry. Replaces the SaaS Shopify code-grant flow, `connections/shopify/{start,disconnect}`, `oauth/shopify/callback` and the domain input in `ShopifyConnectionPanel` | Shopify Phase 1 in the SaaS | ✅ approved 2026-12-04, revised per Phase 0 F1 |
| **S5** rev. | **Uninstall and deletion follow Shopify's privacy rules.** `app/uninstalled`: set `uninstalledAt`, destroy all credentials immediately (Shopify; Google and Meta are revoked best-effort, then deleted), and refuse queued jobs. Its payload is not stored. `shop/redact` (+48 h): full cascade, including Cloudinary, Redis keys **and the workspace's audit rows**, leaving only a non-identifying deletion receipt. A **backstop cron cascades any shop uninstalled more than 25 days ago**, which keeps us inside the 30-day limit. Reinstalling before redaction keeps the data but requires Google and Meta to be reconnected. Settings warns permanently that live ad campaigns keep running after uninstall | D11 and the SaaS 24-month audit survival, for uninstalled shops | ✅ approved 2026-12-04, revised per Phase 0 F6 |
| **S6** | Shopify staff user id (the ID token `sub`) replaces the SaaS `User._id` in every `*ByUserId` field (now optional strings). `User`, `PasswordResetToken`, `WorkspaceMember` and `WorkspaceInvite` are not ported | D4/D18 provenance | ✅ approved 2026-12-04 |
| **S7** rev. | **Google/Meta OAuth runs top-level.** The embedded app calls `start` with its session token and gets a 60-second single-use **launch ticket**, then opens `/oauth/launch?ticket=` with `_top`. The server sets an `HttpOnly; Secure; SameSite=Lax` **first-party** cookie holding the nonce hash, then redirects to the provider. The callback checks the state signature and expiry (workspaceId + shop + staff sub + flow), **cookie nonce = state nonce**, the atomic single-use nonce claim, the exact redirect URI, and **PKCE (Google)**. It then returns to `https://{shop}/admin/apps/{client_id}/app/settings`. **Phase 0b proved the mechanics live:** a top-level `_top` page set and read back the `HttpOnly; Secure; SameSite=Lax` cookie, and a redirect to `https://{shop}/admin/apps/{client_id}/<path>` reopened the app embedded at that path with a valid `id_token`. (The real Google/Meta consent screens are tested in Phase 6) | The SaaS callback's next-auth session check | ✅ approved 2026-12-04; return path verified live |
| **S8** | The store URL is the shop's primary domain (Admin API), and it cannot be edited. The Firecrawl store-knowledge flow is unchanged | `Workspace.websiteUrl` PATCH | ✅ approved 2026-12-04 |
| **S9** | Minimum scopes: **`read_products` only**. Every additional scope needs a genuine feature reason and the user's approval. Direct API access from the browser is not enabled | — | ✅ approved 2026-12-04 |
| **S10** | The product sync job (first import is automatic on install; a manual re-sync is available) plus `products/create`, `products/update` and `products/delete` webhooks | SaaS manual-only sync | ✅ approved 2026-12-04 |
| **S11** | Own MongoDB database `adpilot_shopify`, own Redis prefix `adpilot_shopify`, own Cloudinary prefix `adpilot-shopify`. The guard refuses `adpilot_saas` and its variants | D12 (renamed) | ✅ approved 2026-12-04 |
| **S12** | **Keep server-component data loading.** Phase 0b proved it live: the first load carries `?id_token`; a client navigation (`router.push`) reached the server component with a valid `Authorization: Bearer` token added by App Bridge; a load with no token recovers through the bounce page, whose re-request also carries `Authorization`. Every page still verifies the session itself before loading data | D24 | ✅ confirmed live 2026-12-04 (Phase 0b) |
| **S13** | Resend and all authentication emails are removed | — | ✅ approved 2026-12-04 |
| **S14** | No paid subscription at the initial launch. The cost ceilings stay. The design keeps room for Shopify-native billing later (a per-workspace plan field is reserved but unused) | — | ✅ approved 2026-12-04 |

---

## 6. Shopify-specific rules

- **Webhooks.** Each is verified with HMAC-SHA256 (base64) over the **raw** body, using the
  app secret. Read the body with `await request.text()` before any JSON parse, and compare
  in constant time.
  - **An invalid HMAC returns 401.** Shopify's review checks this for the compliance topics.
  - A valid one answers 200 quickly; the slow work happens on the queue.
  - **Never store a webhook payload.**
  - **The compliance topics are declared in `shopify.app.toml`;** they cannot be registered
    through the API.
  - Topics:
    - `app/uninstalled` → S5.
    - `customers/data_request`, `customers/redact` → AdPilot holds no Shopify customer or
      order data. Answer 200 and write an audit row with no personal data.
    - `shop/redact` → the full cascade (S5).
    - `app/scopes_update` → refresh the recorded granted scopes.
    - `products/create|update|delete` → S10.
- **Tokens** (S4):
  - Only `lib/shopify/credentials.ts` decrypts or refreshes a Shopify token.
  - Refreshes for one shop are serialised by a per-shop lock.
  - The newest refresh token always replaces the stored one.
  - Read `expires_in` from the response; never hard-code a lifetime.
- **`shopify.app.toml`** is the source of truth for `client_id`, `application_url`,
  `embedded = true`, `access_scopes`, the webhook `api_version` and webhook subscriptions.
  Keep it in git. **Never put a secret in it.**
- **Iframe rules:**
  - Never set `X-Frame-Options`. Set `Content-Security-Policy: frame-ancestors
    https://{shop} https://admin.shopify.com` per shop.
  - Never navigate the top frame with `window.location`. Use App Bridge navigation, or
    `open(url, "_top")` for external OAuth.
  - Google and Meta consent screens refuse to load inside iframes.
- **No cookie authenticates a request inside the iframe.** Third-party cookies are not
  relied on anywhere.
  - The only cookie is the **first-party, top-level** OAuth nonce cookie from S7. It lives
    10 minutes and binds the browser that started a Google or Meta connect to the one that
    finishes it.
- **Session token failure:** answer 401 with header `X-Shopify-Retry-Invalid-Session-Request: 1`
  so App Bridge fetches a new token and retries. Never redirect an API call to a login page;
  there is no login page.
- **Admin GraphQL:** one module, `lib/shopify/api.ts`. It is rate-limited and metered, and
  a `200` response with `errors[]` is an error, never "no data". The token is decrypted only
  inside `lib/shopify/credentials.ts` (`withShopifyAccessToken`), as in the SaaS.
- **Products:** ads reference our `ShopifyProduct._id` (it survives a re-sync), as in the
  SaaS. Product selection may use the App Bridge **Resource Picker**, but the server always
  re-resolves the choice against `{ workspaceId, shopifyProductId }`.
- **Admin links:** use the App Bridge / `shopify:admin/...` navigation scheme. Never build
  `https://{shop}/admin/...` by string concatenation outside `lib/shopify/shop-domain.ts`.

---

## 7. Environment & database safety

- Database name: **`adpilot_shopify`** (`MONGO_DB_NAME`). The guard (`lib/db/db-name.ts`,
  ported) hard-fails in all of these cases:
  - the URI and env names disagree;
  - the URI has no database;
  - the name is on the denylist, which is normalised and includes **`adpilot_saas`**.
- `autoIndex: false`. Indexes are created only by `npm run db:sync-indexes`, which prints the
  resolved name first.
- Before **any** database write, migration, index build, seed or cleanup: verify and report
  the resolved database name, and **STOP** if it is not `adpilot_shopify`.
- A cleanup that deletes by id must first resolve what it is about to touch, and must never
  run against a record that someone may be using.
- **No per-merchant credential in `.env`.** Never add `SHOPIFY_ACCESS_TOKEN`,
  `SHOPIFY_SHOP_DOMAIN`, `GOOGLE_ADS_REFRESH_TOKEN`, `GOOGLE_ADS_CUSTOMER_ID`,
  `META_ACCESS_TOKEN` or any sandbox flag.
- App-level keys that belong in `.env`:
  - Shopify: `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_APP_URL`, `SCOPES`,
    `SHOPIFY_API_VERSION`.
  - Google: `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`,
    `GOOGLE_OAUTH_REDIRECT_URI`, `GOOGLE_ADS_DEVELOPER_TOKEN`, `GOOGLE_ADS_API_VERSION`.
  - Meta: `META_APP_ID`, `META_APP_SECRET`, `META_OAUTH_REDIRECT_URI`, `META_API_VERSION`.
  - Security: `OAUTH_STATE_SECRET`, `TOKEN_ENCRYPTION_KEYS`, `CRON_SECRET`.
  - Storage, data and AI: `MONGO_URI`, `MONGO_DB_NAME`, `REDIS_URL`, `ANTHROPIC_API_KEY`,
    `ASSISTANT_USE_HAIKU`, `REPLICATE_API_TOKEN`, `FIRECRAWL_API_KEY`, `DATAFORSEO_*`,
    `CLOUDINARY_*`, `STORAGE_PROJECT_PREFIX`.
  - Cost ceilings: `AI_COST_CEILING_*`.
- **Removed compared with the SaaS:** `NEXTAUTH_*`, `AUTH_*`, `RESEND_API_KEY`,
  `EMAIL_FROM_ADDRESS`, `SHOPIFY_OAUTH_REDIRECT_URI`.
- **Never log:**
  - a token, authorization code, session token, PKCE verifier or OAuth `state`;
  - a client or app secret, an encryption key, or an `Authorization` header;
  - a raw Google, Meta or Shopify API payload;
  - a webhook body;
  - a raw search term.

---

## 8. Ported disciplines (read the SaaS CLAUDE.md sections before touching these areas)

These rules apply exactly as written in `../adpilot-saas/CLAUDE.md`:

- **"Google & Meta data policy"**, including its NEVER list, the data classification table
  and the retention table. Apply the same reasoning to Shopify data: products are life of
  the installation; no customer or order data is stored unless the user approves a scope
  and a classification for it.
- **"Business logic rules":**
  - Derive from real data or return null.
  - Two voices, *derived* and *assumed*, never mixed.
  - Unset is never zero.
  - A failed read is never a finding.
  - Sample-size gates come before the optimizer acts.
  - **No automatic pausing on either platform (D1).**
  - One implementation per rule.
  - Gating returns `available` / `reason`, and the UI never re-decides it.
  - Capability is checked live.
  - Groundedness.
  - Never advance a pipeline backwards.
- **"Constraints & gotchas":**
  - `connectMongo()` everywhere.
  - `toSetUnset` to clear a field.
  - `serializeDoc` before every JSON response.
  - Explicit cascades only.
  - Verify-and-repair for new optional paths.
  - Value imports in test-adjacent pure modules use relative paths.
  - No SDK instantiated at module scope.
  - Job payloads carry ids only, never a token.
  - Atomic claims.
  - One workspace's failure never aborts a fan-out.
  - SSRF guard (`assertPublicHttpUrl`) before every fetch of a user-supplied URL.
- **Launch safety:**
  - Google launches are one atomic mutate after a `validateOnly` pass (D36).
  - Meta launches are ordered checkpoints with reconcile-by-name (D45).
  - Everything is created **PAUSED**.
  - A manual pause or budget change calls the platform **first**, then writes the local
    status.

---

## 9. Polaris replacements for SaaS UI that Polaris cannot draw directly

The user declined all UI exceptions (2026-12-04). Every item below is built with Polaris
only.

| SaaS | Polaris-only replacement | Status |
|---|---|---|
| `PerformanceCharts` (SVG bars and lines) | Metrics-card composition (totals and period change) plus a daily `s-table`. A missing day shows "—", never 0 | ✅ decided |
| Ad mockups (Google search ad, Meta feed/story/carousel) | `s-box` + `s-image` + `s-text` + `s-badge` showing the same fields and warnings | ✅ decided |
| Assistant drawer | A full `/app/assistant` Polaris page | ✅ decided |
| `ImageCropper` (canvas) | **Option A:** Cloudinary crops on its side (`c_fill` with the target ratio and a gravity); the merchant picks the focus with `s-select` and approves an `s-image` preview. The cropped file is stored under the workspace prefix | ✅ decided by the user 2026-12-04 |

---

## 10. Checks

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # eslint incl. tenancy rule + Polaris-only rule
npm test            # node --import jiti/register --test over lib/** and components/**
npm run build
npm run db:verify   # resolves and prints the DB name; opens no connection
shopify app dev     # local embedded run against a development store
```

- A phase is reported as "verified" only for what was **actually run**.
  - Typecheck and tests prove construction.
  - Only a run inside a development store's admin proves embedding, session tokens and
    webhooks.
  - Only a live call proves a provider integration.

---

## 11. File structure (target)

```
adpilot-shopify-app/
├── CLAUDE.md  PLAN.md  AGENTS.md  README.md
├── shopify.app.toml               app config, scopes, webhooks (no secrets)
├── .env.example                   key names only
├── proxy.ts                       per-shop CSP only; authenticates, redirects and blocks nothing
├── vercel.json  render.yaml       Vercel cron (daily retention) · Render background worker (no values)
├── app/
│   ├── layout.tsx                 App Bridge + Polaris CDN scripts, shopify-api-key meta
│   ├── page.tsx                   entry: forwards the admin query string to /app (which verifies and installs)
│   ├── bounce/page.tsx            empty page; App Bridge re-requests the original path with a fresh token
│   ├── app/                       all embedded pages (no workspace segment)
│   │   ├── layout.tsx             s-app-nav (Dashboard, Campaigns, Optimization, Reports, Getting started, Settings)
│   │   ├── page.tsx               dashboard
│   │   ├── campaigns/ pipelines/ meta-pipelines/ meta-campaigns/
│   │   ├── recommendations/ reports/ setup/ settings/ connections/ assistant/
│   └── api/
│       ├── webhooks/route.ts      ONE route for every topic (the TOML points all topics at /api/webhooks)
│       ├── oauth/{google,meta}/callback/route.ts
│       ├── cron/retention/route.ts
│       └── …                      ported workspace APIs, minus the /workspaces/[id] prefix
├── components/                    Polaris-only React components (ported)
├── lib/
│   ├── shopify-auth/              session-token verify, token exchange, webhook HMAC, ensureInstalled
│   ├── workspace/access.ts        shop → Workspace (the one mapping)
│   └── …                          ported domain modules (google-ads, meta-ads, keywords, copy,
│                                  creative, crawl, store, ai, assistant, queue, storage, images,
│                                  db, crypto, oauth, security, domain, ui, shopify)
├── scripts/                       _bootstrap, verify-db-name, sync-indexes, check-env, worker, jobs-status
└── types/
```

---

## 12. Changelog

### Phase −1: planning (2026-12-03)

- Read the whole `../adpilot-saas` tree: about 950 files.
  - App routes, API routes, components and `lib/**` were inventoried by area: auth and
    tenancy, Google Ads, Meta Ads, Shopify/store/assistant/queue, and UI.
  - The SaaS `CLAUDE.md` was read: decisions, invariants, data policy, schema, business
    rules, gotchas and the changelog index.
- Wrote this file and `PLAN.md`.
- **No code was written. No dependency was installed. No database, Redis, Shopify, Google,
  Meta or AI service was contacted. `../adpilot-saas` was not modified.**
- **Not verified:**
  - that Next.js 16 + App Bridge session tokens reach server components (S12, the Phase 0
    spike);
  - the currently supported Shopify Admin API version;
  - the app's distribution type (custom vs public). It is an open question in `PLAN.md` §1.

### Phase 0a: decisions confirmed and the architecture researched (2026-12-04)

- **The user's answers** (`claude2.md`):
  - a public App Store app;
  - S1–S14 approved with clarifications (S12 conditional);
  - **no UI exceptions**;
  - Vercel + Render worker + Redis + MongoDB + the existing storage;
  - reuse service credentials and never copy SaaS data or secrets.
- **Research** (Shopify docs on 2026-12-04, plus the Next.js 16.2.6 source). The full
  findings are in `PHASE0_REPORT.md`.
  - **S4 revised: expiring offline tokens are mandatory** (F1).
  - **S5 revised: 30-day deletion; audit rows are deleted at redaction** (F6).
  - **S7 strengthened** with the launch ticket and first-party nonce cookie.
  - **The Admin API is pinned to `2026-10`** (F4).
  - **The Polaris lint is tightened:** `style`, `<svg>` and `<canvas>` are banned too.
- **Verified statically:** Next 16.2.6's client router fetches RSC payloads with the global
  `fetch()` and no `Authorization` header, so App Bridge interception should apply.
- **Credential inventory:** names and hosts only; no value was printed or copied.
- **Not verified:** everything that needs a live store. This is Phase 0b, blocked on the
  user's `shopify app config link`:
  - the first-load `id_token`;
  - RSC requests carrying the session token in the running admin;
  - expiring token exchange and refresh;
  - webhook delivery;
  - the OAuth return URL.
- **No code written, no dependency installed, no service contacted** apart from Shopify's
  public docs search and the npm registry (the Next.js tarball, read only). **`adpilot-saas`
  was not modified.**

### Phase 0b: live spike on the development store (2026-12-04)

- **Setup:**
  - The user created the app "Adpilot App" (`client_id` in `shopify.app.toml`) on the dev
    store `plus-test-exzt8fri`.
  - A throw-away Next.js 16.2.6 app in `_spike/` was run with `shopify app dev` and opened
    in the store admin by the user.
  - `_spike/` has been **deleted**.
- **Verified live** (results from the spike's own log; no token, secret or webhook body was
  logged):
  1. **First document load** carries `id_token`, along with `shop`, `host`, `embedded`,
     `hmac`, `session`, `timestamp`, `locale` and `admin_theme`. Its HS256 signature, `aud`,
     `iss`/`dest` and `exp` all verified, and a staff `sub` was present.
  2. **App Bridge and Polaris** loaded from the CDN. Next.js places its own `async` chunk
     scripts ahead of App Bridge in `<head>`. App Bridge is still the first *synchronous*
     script, and everything worked, so this is accepted.
  3. **App Bridge adds `Authorization: Bearer`** to a plain `fetch()` to the app.
  4. **Expiring token exchange** (`expiring=1`) returned 200: access token `expires_in`
     about 3600 s, refresh token about 7,776,000 s (90 days), scope `read_products`.
     **Refresh** returned 200 with a **new** refresh token, which confirms the
     always-store-the-new-one rule. A **GraphQL Admin `2026-10`** shop query with the
     refreshed token returned 200.
  5. **401 + `X-Shopify-Retry-Invalid-Session-Request: 1`**: App Bridge fetched a new token
     and retried once; the retry got 200.
  6. **Client navigation** (`router.push`) reached the **server component** with a valid
     `Authorization` token. **S12 is confirmed.**
  7. **Bounce page.** A page load without a token was redirected to `/bounce` with
     `shopify-reload`. App Bridge re-requested the page **with `fetch()` and an
     `Authorization` header (`X-Shopify-Bounce: 1`), not with `?id_token`**.
     - Found by reading `app-bridge.js` after two failed attempts.
     - It has to be same-origin; a relative path is fine.
     - `SHOPIFY_APP_URL` is **not** injected by the CLI into the web process, so it must
       not be relied on in dev.
  8. **Top-level round trip (S7).** `window.open(url, "_top")` from a button worked; a
     `HttpOnly; Secure; SameSite=Lax` cookie was set and read back with the matching
     nonce; a redirect to `https://{shop}/admin/apps/{client_id}/returned` reopened the app
     **embedded at `/returned`** with a valid `id_token`.
  9. **Webhooks.**
     - `shopify app webhook trigger` (API version `2026-10`) delivered `app/uninstalled`,
       `customers/data_request`, `customers/redact` and `shop/redact`. Each passed
       raw-body HMAC verification and got 200.
     - A forged HMAC and a missing HMAC each got **401**.
     - These were CLI-triggered test deliveries. Shopify's own delivery of the
       subscriptions declared in the TOML was not exercised.
  10. **CSP**: `frame-ancestors https://{shop} https://admin.shopify.com` was set per shop,
      with no `X-Frame-Options`.
- **Tooling notes for Phase 1:**
  - `shopify app dev` needs a root `package.json` with a lockfile, or
    `--skip-dependencies-installation`.
  - Run from a background shell, it needs stdin held open.
  - The CLI auto-granted `read_products` on the dev store.
- **Decisions changed:**
  - S12 → ✅ confirmed.
  - S7 return path verified.
  - Image crop **option A (Cloudinary)** chosen by the user (§1, §9, `PLAN.md`).
- **Not verified:**
  - real Google/Meta consent screens (Phase 6);
  - the refresh-token terminal `invalid_request` path;
  - Shopify-originated webhook delivery (as opposed to CLI-triggered);
  - production hosting.
- **Leftovers:** `.env`, `.shopify/` and `extensions/` exist at the root and were created
  by the user/CLI.
  - `.env` was not opened.
  - `.shopify/` must be git-ignored in Phase 1.
- **`adpilot-saas` was not modified. No database, Redis or Cloudinary was touched.**

### Phase 1: scaffold (2026-12-04)

- **Created:**
  - `package.json`: Next 16.2.6, React 19.2.4, mongoose 8, bullmq 6, ioredis 6, zod 4,
    `@shopify/shopify-api` 15, `@shopify/app-bridge-react`, the App Bridge and Polaris
    types, ESLint 9, TypeScript 5, jiti. These are the SaaS's major versions on purpose
    (newer majors exist: Next 16.5, mongoose 9, ESLint 10, TS 7), so ported code behaves
    the same.
  - `tsconfig.json` (Polaris and App Bridge types).
  - `next.config.ts` (`turbopack.root` pinned, plus `allowedDevOrigins` for the Cloudflare
    tunnel).
  - `shopify.web.toml`.
  - `.env.example` (key names only).
  - `.gitignore` (also `.shopify/`, `*.key`, `*.pem`, `keys/`).
  - `AGENTS.md`, `README.md`.
  - `app/layout.tsx` (`shopify-api-key` meta, App Bridge then Polaris from the CDN).
  - A placeholder `app/page.tsx` that reads no session and shows no data.
- **Lint** (`eslint.config.mjs` + `eslint-rules/polaris-only.mjs`):
  - **Tenancy rule:** ported from the SaaS.
  - **Polaris-only rule:**
    - Banned imports everywhere: UI kits, Tailwind, clsx, icon packs, animation and
      chart libraries, Polaris React, stylesheets.
    - In `app/**` and `components/**`: no `className`, `style` or
      `dangerouslySetInnerHTML`, and no raw `<svg>`, `<canvas>`, `<img>`, `<button>`,
      `<input>`, `<select>`, `<textarea>`, `<table>`, `<style>`, `<video>` or `<iframe>`.
    - **Inline ESLint config is disabled in those folders**, so an `eslint-disable`
      comment cannot switch the rule off.
  - **The one config-level exception:** Next's `no-sync-scripts` is off for
    `app/layout.tsx` only, because Shopify requires App Bridge to load synchronously. It
    is not a Polaris exception.
- **Database guard:** `lib/db/db-name.ts` was ported with `EXPECTED_DB_NAME =
  "adpilot_shopify"` and `adpilotsaas` added to the denylist. Its tests were ported, plus
  new cases: every spelling of `adpilot_saas` is refused, and a copied SaaS URI beside
  `MONGO_DB_NAME=adpilot_shopify` is refused as a mismatch. `scripts/_bootstrap.ts` and
  `verify-db-name.ts` were copied unchanged. `scripts/check-env.ts` was adapted: Shopify
  keys added, NextAuth/Resend/Shopify-code-grant keys now forbidden. Its keyring and
  redirect-URI checks return when their modules are ported (Phase 2/3).
- **Verified (actually run):**
  - `typecheck` ✔, `lint` ✔, `build` ✔.
  - `npm test`: **48/48** pass. That includes `eslint-rules/polaris-only.test.ts`, which
    lints probe code against the real config and shows every ban firing, the
    `eslint-disable` bypass failing, and the tenancy rule allowing type-only imports.
    ESLint runs in a plain-node child process because its ESM config loading fails under
    jiti (`ERR_REQUIRE_ASYNC_MODULE`).
  - `db:verify` with the real (empty) `.env` → STOPPED `uri_missing`. With a placeholder
    URI on `adpilot_shopify` → OK. With `adpilot_saas` → STOPPED `forbidden_name`. No
    connection was opened in any case.
  - **`@shopify/shopify-api` 15.1.3 supports expiring tokens:** `tokenExchange({ expiring })`
    sends `expiring=1`, and `refreshToken()` exists. This closes the Phase 0 open question.
- **Not verified / notes:**
  - The scaffold has not been run under `shopify app dev`.
  - `/` is currently prerendered statically, so the `shopify-api-key` meta takes its value
    at build time. Phase 2's entry page reads the session, which makes it dynamic.
  - `.env` is still empty. `MONGO_URI` and the other values are needed for Phase 2.
- **`adpilot-saas` was not modified (files were only read and copied). No database, Redis,
  Shopify, Google, Meta or AI service was contacted.**
- **`.env` filled (after Phase 1, user decision "option A", 2026-12-04):**
  - The Shopify key/secret are **this app's own**, read from `shopify app env show`
    through a pipe. The key matched the toml `client_id`.
  - `TOKEN_ENCRYPTION_KEYS`, `OAUTH_STATE_SECRET` and `CRON_SECRET` were **newly
    generated**.
  - `MONGO_URI` is the SaaS cluster login with the database switched to
    **`adpilot_shopify`**. `db:verify` ✔, `env:check` ✔.
  - The stateless service keys (Anthropic, Replicate, Firecrawl, DataForSEO, Cloudinary,
    Google/Meta app keys) were reused for development.
  - Not copied: NextAuth/Auth, Resend, the SaaS Shopify keys, the SaaS secrets, Upstash and
    the SaaS redirect URIs (this app's are set in Phase 6).
  - No value was printed, and the SaaS `.env` was only read.
  - **Recommended before production:**
    - a dedicated Atlas user with `readWrite` on `adpilot_shopify` only;
    - separate service keys;
    - a separate Cloudinary environment.

### Phase 2: Shopify auth and the tenant core (2026-12-04)

- **Ported unchanged from the SaaS:** `lib/crypto/envelope.ts`; `lib/db/{serialize,update,verify-write}.ts`;
  models `JobRun`, `WorkspaceUsage`, `shared-types`, `enums`; `lib/queue/{job-types,cost,claims,keys}.ts`;
  repos `job-runs`, `usage`; `lib/shopify/{error-details,shop-domain}.ts`; `lib/domain/vocabulary.ts`.
  Their tests came with them.
- **Adapted:**
  - `lib/db/mongo.ts`: global renamed `__adpilotShopifyMongo`.
  - `AuditLog` + `repo/audit.ts`: `deleteAuditForWorkspace`, because audit rows are erased at redaction (S5). `userId` holds the staff `sub` (S6).
  - `vocabulary.ts`: new audit actions `app.installed`, `app.reinstalled`, `app.uninstalled`,
    `app.scopes_updated`, `compliance.customers_data_request`, `compliance.customers_redact`,
    `compliance.shop_redact_skipped`, `shopify.reauth_required`.
  - `shop-domain.test.ts`: trimmed to the domain guard. The SaaS OAuth/HMAC/scope tests belonged to the
    removed code-grant flow.
- **New:**
  - **Models and repos:**
    - `Workspace`: `shopDomain` unique, `uninstalledAt`, shop details; no owner.
    - `ShopifyConnection`: two envelopes, two expiries, refresh lock, `needsReauthAt`.
    - `DeletionReceipt`: keyed by an HMAC of the shop, with no domain, id or name.
    - Repos `workspaces`, `shopify-connections` and `deletion-receipts`.
  - **`lib/db/cascade.ts`:** `eraseShop` runs credentials first and the workspace last, then writes a receipt. It refuses a shop that
    has reinstalled, and audits the refusal.
  - **`lib/shopify-auth/`:**
    - `session-token` (our own HS256 verifier);
    - `token-exchange` (exchange + refresh);
    - `webhook-hmac`, `session`, `page` (bounce), `install` (`ensureInstalled`), `webhooks`.
  - **`lib/shopify/credentials.ts`:** expiring tokens, a Mongo per-shop refresh lock, wait-for-peer, and the terminal path
    (destroy, needs-reauth, audit).
  - **`lib/shopify/api.ts`:** the transport, plus the once-per-install shop query.
  - **`lib/workspace/access.ts`** and **`lib/ui/workspace-view.ts`**.
  - **Routes:** `app/api/webhooks/route.ts` (one route for every topic); `proxy.ts` (per-shop CSP only);
    pages `/` (forwards to `/app`), `/app` (verify → `ensureInstalled` → shop name, domain, storefront, currency;
    "—" when absent) and `/bounce`; `app/app/layout.tsx` (`s-app-nav`).
  - **`scripts/sync-indexes.ts`:** current models only.
  - **`types/app-bridge-jsx.d.ts`:** App Bridge 0.7.5 types `s-app-nav` on the global `JSX`, which React 19 does
    not read; this re-declares it on `React.JSX` (types only). The Polaris `s-link` type has no
    `rel`, so the nav "Home" link carries no `rel="home"`.
- **Decisions and changes recorded:**
  - **`@shopify/shopify-api` removed.** Its `decodeSessionToken` error message embeds the raw token, and it
    does not check `iss`/`dest`. Auth uses our own verifier plus direct HTTPS (S1 allows this). §3 is updated.
  - **One webhook route** (`/api/webhooks`), matching the TOML; §11 is updated.
  - **`OAuthFlowState` and `lib/oauth/state.ts` are deferred to Phase 6.** S7 rewrites them around
    shop + staff `sub` + a launch ticket, and nothing in Phase 2 uses them.
  - **Not yet ported in `lib/shopify/api.ts`:** the SaaS per-workspace rate limit and cost metering.
    They arrive with Redis and the queue (Phases 3–4), before the product sync. Phase 2's only caller is one
    shop query per install.
  - **`shop/redact` runs inline in the webhook** for now. It moves to the queue in Phase 4, when the cascade grows
    to cover Redis and Cloudinary.
  - **Accepted narrow race:** two tabs opening a brand-new install together may both exchange tokens. This
    self-heals through needs-reauth on the next open (documented in `install.ts`).
- **Dependencies:** added `mongodb-memory-server` ^11 (dev). Its postinstall was skipped by npm's
  install-script policy, so the binary downloads on first use.
- **Verified (actually run):**
  - `typecheck` ✔, `lint` ✔, `build` ✔ (routes `/`, `/app`, `/bounce`, `/api/webhooks`, all dynamic, plus the proxy).
  - `npm test`: **201/201** pass. New tests:
    - session token: signature, alg, exp/nbf tolerance, aud, iss = dest, non-shop dest, no token in results.
    - token endpoint: `expiring=1` body; classification of 400/401/429/5xx, network and malformed responses; a bad shop
      never fetched.
    - webhook HMAC: forged, missing and re-serialised bodies.
    - `bounceUrl` (never carries `id_token`; rooted paths only).
    - `frameAncestors` (hostile `shop` values).
    - **`lib/db/tenant-core.test.ts`** (21 tests, real in-memory mongod, fake Shopify fetch):
      - install, a cheap re-open, concurrent first opens creating one workspace, and tokens never stored in plaintext;
      - refresh presenting the newest refresh token;
      - **4 concurrent callers → 1 refresh**;
      - terminal refresh → envelopes destroyed + needs-reauth + audit → the next open re-exchanges;
      - a transient refresh keeps the credential;
      - cross-workspace ciphertext fails AAD;
      - forged HMAC → 401 with no change; uninstall destroys the token; reinstall keeps the workspace;
      - scopes update; the customers topics audit without personal data; redact refused on a reinstalled shop;
      - redact erases every row of that shop only and leaves a receipt naming neither shop nor id, and a repeat
        delivery is a no-op;
      - **cascade coverage**: every model with `workspaceId` is in `CASCADE_COLLECTIONS`.
  - **First database write:** `db:verify` → `adpilot_shopify` OK, then `db:sync-indexes`. The live
    connection was confirmed on `adpilot_shopify`, and indexes were built on `workspaces`, `shopify_connections`,
    `audit_logs`, `job_runs`, `workspace_usage` and `deletion_receipts`. No document was written.
- **Incident: `.env` was found empty (0 bytes, modified 11:57:17)**, after it had been filled and verified at
  11:56:55–11:57:04. No command of mine wrote to it then. The likely cause is an editor tab holding the old empty
  file, or the Shopify CLI dev process running at the time. It was **refilled with the same approved
  script**, which refuses to overwrite a non-empty file. The encryption key, OAuth state secret and cron
  secret were **regenerated**; nothing had been encrypted with the old ones, since no DB write had happened yet.
  `db:verify` ✔, `env:check` ✔. No value was printed. **Watch for this recurring.**
- **Live check in the dev store `plus-test-exzt8fri` (verified; read-only DB inspection printed no token):**
  - **Install and open:** `/app` loaded embedded and showed the real shop name, domain, storefront and currency.
    The database held one workspace and one connection with **both tokens as encrypted envelopes** (no
    plaintext token pattern in the row), access expiring in about 60 min and refresh in 90 days, the staff
    `sub` recorded, and an `app.installed` audit row.
  - **Forged webhook** through the tunnel → **401**.
  - **CLI-triggered** `customers/data_request` and `customers/redact` wrote audit rows with no customer data.
    `shop/redact` and `app/scopes_update` for the CLI sample shop changed nothing (no receipt; our workspace
    untouched).
  - **Real uninstall from the admin.** This was **Shopify's own delivery** of the TOML-declared
    `app/uninstalled`, not a CLI test. It set `uninstalledAt`, deleted both envelopes, set status `revoked`
    and wrote an `app.uninstalled` audit row.
  - **Reinstall** (managed install, then the dev preview): the same workspace was reactivated, a fresh
    exchange stored new encrypted tokens, and an `app.reinstalled` audit row was written. There is still
    one workspace and no receipt.
  - **Dev note:** after an uninstall, the admin showed "Find this app in the pages where you work" until
    `shopify app dev` was restarted. The toml `application_url` is still Shopify's placeholder, and the
    dev preview (which supplies the tunnel URL) had ended. The production URL is set at deploy.
- **Still not verified:**
  - Shopify's own delivery of `shop/redact` (48 h after uninstall) and of the customers topics (only CLI
    tests so far);
  - the refresh-token terminal path against real Shopify (tested with a fake);
  - production hosting.
- **Cleanup:** a temporary read-only inspection script (`scripts/_inspect-shop.tmp.ts`) was used for the
  live check and then deleted.
- **`adpilot-saas` was not modified** (it was only read). No Redis, Cloudinary, Google, Meta or AI service was contacted.

### Phase 3: the domain layer (2026-12-04)

- **Ported** (copied from `../adpilot-saas`, which was only read): 495 files of `lib/**` with their tests,
  covering domain, security, oauth, google-ads, google-merchant, meta-ads, keywords, copy, creative, images,
  storage, crawl, store, campaigns, ai, assistant and the ui helpers, plus every remaining model and repo.
  - The models barrel was rebuilt without `User`, `PasswordResetToken`, `WorkspaceMember`/`Invite` (S6) and
    `OAuthFlowState` (Phase 6, S7). **42 models.**
  - **Queue library modules ported early,** because the domain layer imports them: `rate-limit(-redis)`,
    `payload`, `retention`, `worker-health` and `redis`. The worker, handlers, enqueue, queues, guard, execute,
    fan-out, retry and cron-auth wait for Phase 4.
  - `components/ui/format.ts` (pure formatting helpers, no JSX) was ported because a lib test imports it.
- **Adaptations** (each forced by S3/S4/S6/S8/S13; no business rule changed):
  - **Phase 2 miss, fixed:** `lib/queue/keys.ts` had been copied with the SaaS namespaces.
    - It is now Redis `adpilot_shopify`, storage prefix `adpilot-shopify`, and fingerprint salt
      `adpilot_shopify.fingerprint.v1`.
    - The Redis connection name and global (`__adpilotShopifyRedis`) were renamed too, and the test DBs use
      `adpilot_shopify`.
    - **Never used for a write** (nothing reached Redis or storage before the fix).
  - **App URLs** `/workspaces/{id}/…` → `/app/…` in `setup-progress`, `recommendations`,
    `connection-problems`, `quick-jump`, `next-step`, `meta-ads/launch-review`, `assistant/context`,
    `assistant/guide/pages` and `assistant/page/snapshot`.
    - `friendly-errors.workspaceIdFromPath` → `isAppPath`.
    - The assistant's page-path check now accepts only `/app` and `/app/…`; a path cannot name another
      workspace.
  - **Removed (not ported):**
    - `quick-jump.businessItems`, the workspace switcher;
    - `PublicWorkspace.role` (owner/member); `shopDomain` was added in its place;
    - the team role and `auth.password_reset_*` / `team.*` audit actions in `vocabulary.ts`. Nothing can
      write them, and no stored row carries them.
  - **Store identity:** new `lib/workspace/store-identity.ts`.
    - Name = the shop name, else the `*.myshopify.com` domain.
    - Website = the primary domain, else the shop's own URL, built through `shopAdminUrl`.
    - Used by `toPublicWorkspace`, the assistant authorizer and setup-progress wording ("taken from your
      Shopify store", "your store's primary domain"). The business and website steps are always done,
      because the install is the Shopify connection.
  - **Guards take the Request:**
    - `authorizeAssistant(request)`;
    - `guardCopyRoute` / `guardAdGroupCopyRoute(request, params)`;
    - `authorizeLocalImages(request, pipelineId, …)`.

    Each goes session → `assertWorkspaceAccess`. `userId` is the staff `sub` or null (S6).
  - **`lib/db/cascade.ts`:**
    - The team step is gone.
    - Shopify credentials are destroyed through `destroyShopifyCredentials`.
    - Audit rows are deleted before the workspace (S5).
    - `CASCADE_COLLECTIONS` (41) and `eraseShop` now cover every collection.
    - Pending: the Redis queued-jobs guard (Phase 4).
  - **`lib/shopify/api.ts` is now metered**, as Phase 2 promised: rate limit `shopify_admin_read` → reserve
    `shopify_admin` → credential → request; the reservation is released if the call never left. The SaaS
    product page query was added (`fetchProductPage(options, deps)`). `ensureInstalled` passes injectable
    `rateLimitStore`/`costLedger`; tenant-core tests use `MemoryRateLimitStore`.
  - **`lib/oauth/app-origin.ts`** reads `SHOPIFY_APP_URL` instead of `NEXTAUTH_URL`/`AUTH_URL`, which
    check-env forbids. Unset falls back to the request origin, as before.
  - **`lib/ui/steps.ts`** holds the checklist types, so `setup-progress` no longer imports a UI component.
  - **`.env.example`** now has the SaaS's `ASSISTANT_USE_HAIKU=false` block. It was missing since Phase 1.
- **Shopify API version:** `2026-10` everywhere (`app-config` default, `.env.example`, `shopify.app.toml`).
  - It was verified as the latest stable on 2026-12-04 (Phase 0a research) and used live in Phases 0b/2.
  - No bump was needed. It was not re-checked against the docs today beyond that.
- **`scripts/sync-indexes.ts`:** targets all 42 models, checked against `mongoose.modelNames()` (no
  missing, no extra). **Not run.** Building the new collections' indexes is a DB write that awaits approval.
- **Verified (actually run):**
  - `typecheck` ✔, `lint` ✔ (0 warnings), `build` ✔.
  - `.env` intact (1,903 bytes).
  - **Tests: 3,311 run, 3,110 pass, 201 fail. Every failure is accounted for in `PHASE3_TESTS.md`:**
    - **23 fail in the SaaS too.** The same tests fail when the SaaS's own suite runs on a scratchpad copy of
      its source on this machine (4,056 run / 42 fail). Their source-scanning boundary tests assume `/`
      paths and LF line endings, which fails on Windows with CRLF files. This is not caused by the port.
    - **178 read source a later phase ports:** Phase 5 routes, pages and components (166), Phase 4 worker
      handlers (7), Phase 6 OAuth routes (4), and one that reads `ADPILOT_SAAS_BUILD_SPEC.md` (needs a
      decision).
    - **0 other failures.**
  - Dropped and changed tests, with reasons, are in `PHASE3_TESTS.md` §C:
    - password-reset ×2, team-access, invite-token and create-once are dropped;
    - oauth/state goes to Phase 6, queue ×7 to Phase 4, components ×20 to Phase 5;
    - 14 code-grant/disconnect scans in `lib/shopify/boundary.test.ts` are dropped and the rest re-pointed;
    - the shopify-connection tests were adapted, and "shopDomain NOT unique" was inverted.
- **Found by the adapted scans and fixed:** `store-identity.ts` had built a shop URL by string
  concatenation. It now goes through `shopAdminUrl`.
- **Not verified:**
  - **No live run in the dev store in this phase.** Phase 3 has no new UI or route; `/app` was not reopened.
  - On Windows, the SaaS's Windows-sensitive boundary scans (the 23) check nothing. They would on Linux CI.
    Making them path- and CRLF-agnostic is a proposed follow-up, not done.
- **`adpilot-saas` was not modified** (read only; the baseline ran on a copy in the session scratchpad, without
  its `.env`). No database, Redis, Cloudinary, Shopify, Google, Meta or AI service was contacted.

### Phase 4: queue, worker, cron (2026-12-04)

- **Ported** (copied from `../adpilot-saas`, which was only read): `lib/queue/{enqueue,queues,guard,execute,
  fan-out,retry,cron-auth,worker}.ts`, `lib/queue/handlers/*`, `scripts/worker.ts`,
  `app/api/cron/retention/route.ts`, `vercel.json` (same schedule, 03:15 UTC, `maxDuration` 60) and the queue
  tests. BullMQ prefix and Redis namespace: `adpilot_shopify`.
- **Job types.** The six SaaS job types are kept unchanged. Changes:
  - `workspace.hard_delete` → **`shop.redact`** (S5). Payload `{ trigger: "shop_redact" | "backstop",
    uninstalledAt }`, 5 attempts, 5-minute timeout. The handler drains this shop's queued jobs from every queue,
    then runs `eraseShop(…, { queuesDrained: true })`, so the receipt no longer lists a pending
    `redis_queued_jobs` step. It writes no success audit row, because the erasure deletes the workspace's audit
    rows (S5).
  - **New `shopify.token_refresh`** (S4 refresh-token keeper): one forced refresh under the per-shop lock.
    A retryable failure is retried (`platform`); a terminal one is not (`not_authorized`). The credential
    boundary still records needs-reauth, as in Phase 2.
- **Guard (`lib/queue/guard.ts`), adapted as PLAN.md says: the store must be installed, instead of the user
  owning the workspace.**
  - Ordinary jobs need a live installation. They are refused with `workspace_uninstalled` after
    `app/uninstalled`, and with `workspace_gone` once the shop has been erased.
  - `shop.redact` needs the store to be **still uninstalled**; a reinstall gives `workspace_reinstalled`, so
    nothing is erased. For the backstop trigger, 25 days must also have passed since the uninstall time stored
    on the Workspace row (not the payload's value).
  - **Removed:** the SaaS ownership/member branch (`owner_changed`). A worker cannot ask Shopify about staff
    permissions; the enqueuer's staff `sub` stays in the payload as provenance only. `execute.ts` no longer
    loads members; a refusal for an erased workspace is audited with a null workspace id.
- **`shop/redact` webhook** now **enqueues** `shop.redact` with a fixed job key per uninstall
  (`redact-<uninstalledAt ms>`), so a re-delivery is one job. If Redis is not configured or not reachable, it
  falls back to the Phase 2 inline erasure, so the webhook never fails for lack of a queue.
- **Daily cron (`/api/cron/retention`).**
  - Inline: `audit_logs` older than 24 months, and the application usage row.
  - Fan-outs (one workspace's failure never stops the run):
    - `retention.sweep` for every installed shop;
    - **deletion backstop:** `shop.redact` (trigger `backstop`) for every shop uninstalled more than 25 days
      ago (`listUninstalledBefore`);
    - **refresh-token keeper:** `shopify.token_refresh` for every installed shop whose refresh token expires
      within 14 days.
  - Returns 503 with `wouldHaveEnqueued` counts when the queue is not configured.
  - **Dropped:** the password-reset-token purge (S13) and the expired-OAuth-flow purge. OAuthFlowState returns
    in Phase 6 with S7.
- **Retention table (`lib/queue/retention.ts`).**
  - `workspaces (soft-deleted)` 7 days (D11) → `workspaces (uninstalled)` 25 days (S5).
  - `password_reset_tokens` removed (not ported).
  - `oauth_flow_states` is `present: false` until Phase 6.
  - The product and token rows now describe uninstall/redaction instead of disconnect/soft-delete.
- **Production readiness (new in this app).**
  - **Heartbeat** (`lib/queue/heartbeat.ts`): the worker writes `adpilot_shopify:worker:heartbeat` (a
    timestamp only) every 15 s with a 60 s TTL, and deletes it on a clean shutdown.
  - **In-app banner:** `/app` shows a Polaris `s-banner` (warning) when the heartbeat is missing or stale, or
    when Redis is unreachable.
  - **Stalled jobs:** BullMQ's stalled check (`stalledInterval` 30 s, `maxStalledCount` 2) was already
    ported; each event is now logged with the queue name and job id only.
  - **Bounded SIGTERM drain:** in-flight jobs get 280 s, below Render's `maxShutdownDelaySeconds: 300`; past
    that the worker exits 1 and the job is recovered by the stalled check and `STALE_CLAIM_MS`.
  - **`npm run jobs:status`:** read-only per-queue counts plus heartbeat age. It prints no id, payload or
    `REDIS_URL`. Exit 0 = running, 2 = no fresh heartbeat, 1 = Redis unreachable.
  - **`render.yaml`:** a Background Worker on the Standard plan, `npm run worker`, Node 22,
    `autoDeploy: false`. Every variable is `sync: false`, so there are no values in git.
  - **Log alert patterns:** in README "Operations".
- **Boundary fix found by the scans.** The cron route had imported `REFRESH_KEEPER_WINDOW_MS` from
  `lib/shopify/credentials` (the credential boundary). The constant moved to the leaf module
  `lib/shopify/refresh-keeper.ts`.
- **Tests adapted:**
  - `guard.test.ts` was rewritten. `execute.test.ts`, `retention.test.ts` and `tenancy.test.ts` were adapted
    (the proxy test now asserts that the proxy cannot intercept a cron route, since there is no public-path
    list).
  - The job-type rename was applied in `claims`, `payload`, `retry` and `keys`.
  - Details are in `PHASE3_TESTS.md` "Phase 4 addendum".
  - `shopifyTokenRefreshHandler` gained a test-only `fetchImpl` factory.
- **Verified (actually run):**
  - `typecheck` ✔, `lint` ✔ (0 warnings), `build` ✔ (adds `/api/cron/retention`). `.env` intact (1,903 bytes).
  - **Tests: 3,437 run, 3,231 pass, 206 fail. All 206 are accounted for:**
    - 34 also fail in the SaaS on this machine (Windows paths/CRLF). This includes 11 `lib/queue/tenancy`
      scans; **all 29 tenancy tests pass on a scratchpad copy with LF endings and `/` paths.**
    - 172 read files a later phase ports: Phase 5 (167), Phase 6 (4), and the spec document (1).
    - 0 other failures.
    - The 6 tests deferred to Phase 4 now pass.
  - New tests: heartbeat (5), plus 5 in `tenant-core.test.ts` against an in-memory mongod:
    - queued `shop/redact` and its duplicate;
    - the fallback when the queue is down;
    - the `shop.redact` handler with the real guard (erases A only, receipt has no pending queue step, a
      reinstalled shop is refused);
    - the backstop enumeration;
    - the keeper handler (ok, transient → `platform`, terminal → `not_authorized`, no token in any result).
  - **Live, against local Redis (Memurai, `localhost:6379`) and the `adpilot_shopify` database (connection
    only, no write):**
    - `jobs:status` showed 8 empty queues and "NOT RUNNING".
    - `npm run worker` confirmed the live database name, registered all 8 `adpilot_shopify:*` queues and
      printed "ready".
    - `jobs:status` then reported "RUNNING".
    - SIGTERM → "finishing in-flight jobs…" → "stopped cleanly", exit 0, and `jobs:status` immediately showed
      "NOT RUNNING" (the heartbeat was cleared).
    - **On Windows an external SIGTERM cannot reach a Node handler,** so a scratchpad wrapper emitted SIGTERM
      inside the process. The handler and shutdown path are the real ones; OS signal delivery itself was not
      tested (it happens on Render's Linux).
- **Known residual (documented, not fixed).** A duplicate `shop/redact` delivery that races a running erasure can
  leave one `job_runs` row for the erased workspace. That row holds a UUID and a job type only, no shop data, and
  the 30-day `job_runs` sweep cannot reach it once the workspace is gone.
- **Not verified:**
  - **No job was executed by the live worker.** Every handler would write to the database, which needs approval.
  - The cron route was not called live (it writes audit rows and enqueues jobs).
  - The banner was not seen in the dev store's admin.
  - Render and Vercel deploys were not run.
  - Redis persistence and `noeviction` must be checked on the production Redis.
- **Still awaiting the user's decision (from Phase 3):**
  - `npm run db:sync-indexes` (a database write);
  - the `ADPILOT_SAAS_BUILD_SPEC.md` test;
  - making the Windows-sensitive scans path- and CRLF-agnostic.
- **`adpilot-saas` was not modified** (it was only read). No Cloudinary, Shopify, Google, Meta or AI service was
  contacted. No database document was written.

### After Phase 4: the three Phase 3 decisions carried out (2026-12-04, user approval)

- **`npm run db:sync-indexes` run.**
  - `db:verify` resolved `adpilot_shopify`. The script confirmed the live connection on `adpilot_shopify`
    before its first operation.
  - Indexes were synced on all 42 collections there. Only index definitions changed; no document was written.
  - **The SaaS database (`adpilot_saas`) was never opened, and nothing in `../adpilot-saas` was changed.**
- **`ADPILOT_SAAS_BUILD_SPEC.md` copied into the repo root** as a reference.
  - It is byte-identical to the SaaS copy (`cmp`).
  - It was scanned before copying: no secrets, credentials, emails or credentialed URLs.
  - **The test that read it was dropped**: `lib/db/repo/assistant-stream.test.ts`, "POLICY BASIS (spec §3.5)".
    Its code-only assertion (the two non-persisted live reads) is kept as a small test of its own.
- **Source-scanning tests made path- and line-ending-agnostic.**
  - New helper `lib/testing/source-scan.ts`: `repoRel(root, full)` gives `/` paths and `readSourceText(path)`
    gives LF text.
  - 14 test files now use it instead of `path.slice(ROOT.length + 1)` / `relative(...)` / `readFileSync(..., "utf8")`.
    No assertion was changed (each file was diffed against the SaaS original).
  - **Found while doing this:** two Meta tests (`asset-compatibility` "MISSING OAUTH PERMISSION",
    `oauth-scopes-alignment` "THE OLD GRANT") were **date time-bombs**, not Windows issues. Their fixture token
    expired on 2026-11-23 and they used the real clock. They now pass a fixed `now` (2026-09-24, the fixture's own
    moment). The same tests fail in the SaaS for the same reason.
  - **Not fixed, needs a decision:** `google-ads/launch-safety` "the launch path logs NOTHING" contradicts
    `google-ads/launch-retry` "the worker logs which refusal or platform stage stopped a launch, as codes only".
    The handler logs codes only, and the later test was written for that. This fails on every OS, in the SaaS
    too. The logging was left as is.
- **Verified (actually run):**
  - `typecheck` ✔, `lint` ✔.
  - **Tests: 3,438 run, 3,257 pass, 181 fail.**
    - 180 read routes, pages or components that Phases 5 and 6 port. That includes 8 of the former
      Windows-baseline tests, which now get past the path problem and stop at a later-phase file.
    - 1 is the launch-safety / launch-retry contradiction.
    - **0 fail because of Windows paths, CRLF or the clock**: the 34 Windows-baseline failures are down to the
      9 just described, and 25 now pass.
- **Follow-up, done after "go ahead" (before Phase 5):** `google-ads/launch-safety` now checks that the launch
  handler logs only `[launch]` lines built from an allow-list of ids, codes and our own sentences. The pure modules
  `launch.ts` and `campaign-plan.ts` must still log nothing. This resolves the contradiction above; the handler's
  logging was not changed.

### Phase 5: store catalogue and store knowledge (2026-12-04)

- **Ported routes** (copied from `../adpilot-saas`, which was only read). Each authorizes through
  `requireWorkspace(request)` first. The workspace comes from the session (S3), and audit and enqueue user ids are the
  staff `sub` (S6).
  - `GET`/`POST /api/shopify/sync`:
    - GET returns the free status;
    - POST re-syncs. It refuses with 409 when there is no access or `read_products` is missing, and answers 503 when
      the job was not queued. Wording changed for S4: "reopen the app", not "connect the store".
  - `GET /api/shopify/products`: unchanged projection.
  - `/api/store`, `/api/store/{crawl,recrawl,niche,seeds,activate}`:
    - the step logic is unchanged;
    - **the URL is `storeWebsiteUrl(workspace)`**: the shop's primary domain, else its myshopify URL (S8), never
      taken from a request;
    - error text points to Shopify → Settings → Domains instead of an editable field;
    - `activate` writes the business-type hint through the new `updateWorkspaceBusinessKind(workspaceId, kind)`, which
      replaces `updateWorkspaceForOwner` (there is no owner, S3).
- **Shared loader** `lib/ui/shopify-sync-view.ts`: one implementation of the sync status, used by both the GET route
  and the settings page's first paint. `lib/ui/shopify-sync-client-view.ts` is a pure mapper, because a server
  component cannot call a function exported from a `"use client"` module.
- **Automatic first import (S10)** in `lib/shopify-auth/initial-sync.ts`, called at the end of `ensureInstalled`.
  - It queues `shopify.product_sync` (trigger `initial`) with run id `install-<install ms>`. Reopening the app offers the
    same id again, so it stays one job.
  - It also runs on a later open while no outcome has been recorded (`"idle"` counts as none). This recovers an
    install that happened while Redis was down.
  - A reinstall gets one fresh sync, because webhooks were not delivered while the app was uninstalled.
  - It never throws into the install.
  - It is **audited only at the install or reinstall moment**. Found live: the queue's duplicate check is time-based
    and reported every re-add of a *waiting* job as new. That is a pre-existing SaaS `enqueue.ts` behaviour, recorded
    here and not changed.
- **Product webhooks (S10).**
  - `shopify.app.toml` subscribes to `products/create`, `products/update` and `products/delete` (needs `read_products`
    only).
  - The handler checks the HMAC first. It reads **only the product id** from the body; nothing from the payload is
    stored or logged.
  - **create/update** queue the new job type **`shopify.product_refresh`**:
    - The job key is `evt-<X-Shopify-Event-Id>`, so a re-delivery is one job. Without a valid event id it falls back
      to a per-delivery key.
    - Retry policy: 3 attempts; timeout 2 min.
    - The job reads the product through a new Admin query `product(id:)` with the **same field list** as the page
      query, then normalises it with `normalizeProduct`.
    - It upserts the row, keeping its `_id` and **not** rewriting `syncBatchId`, and stamps `webhookRefreshedAt`.
    - If Shopify says the product does not exist, the row is removed. A reply without a `product` key is a failure,
      not a deletion.
    - If the queue is not configured or Redis does not answer, the refresh runs inline.
  - **delete** removes `{workspaceId, shopifyProductId}` inline.
  - An unknown or uninstalled shop, or an unreadable body, gets a 200 no-op.
- **Sync-cleanup race (adaptation of `lib/shopify/sync.ts` and the product repo).**
  - `deleteNotInBatch(workspaceId, syncBatchId, runStartedAt)` spares rows a webhook refreshed at or after the run
    started. Without this, a product created in the admin during a sync was deleted by that sync's cleanup.
    Mutation-checked.
  - New model field: `ShopifyProduct.webhookRefreshedAt`.
- **Bug found by the live run and fixed: concurrent full syncs deleted each other's rows.**
  - What happened: an install-time import and a manual Sync were claimed in the same millisecond. Each walked the
    catalogue under its own batch id, and each end-of-run cleanup deleted the other's rows. The result was **72 of 372
    products**.
  - The same latent race exists in the SaaS (two Sync presses from two tabs). Phase 5's automatic import made it
    likely.
  - **Fix:** an atomic per-shop full-sync lock, `ShopifyConnection.productSyncLock{Until,Id}`, using the same pattern
    as the refresh lock. The TTL is the job timeout plus 60 s, and the same run may re-claim it. A second run returns
    `claim_held`, which is retried with backoff and touches nothing.
  - After the fix, a solo re-sync restored all **372**. No ads existed, so nothing referenced the deleted rows.
- **Polaris UI** (CLAUDE.md §1; no `className`, `style`, SVG or raw HTML):
  - **`/app/settings`** (`app/app/settings/page.tsx`): verify, then `ensureInstalled`, then the first paint is loaded
    on the server (D24/S12) with no provider call. There is a "Settings" link in `s-app-nav`.
  - **`components/store/StoreKnowledgePanel.tsx`:**
    - the SaaS types, helpers, state and step handlers are copied unchanged; only the markup is redrawn;
    - it uses `s-section`, `s-banner`, `s-badge`, `s-thumbnail`, `s-link`, `s-grid`, `s-chip`, `s-text-field`,
      `s-checkbox`, `s-button` and `s-table`;
    - the read history is an `s-table` instead of `<details>`.
  - **`components/settings/ShopifyProductsPanel.tsx`** (the rebuild of the SaaS `ShopifyConnectionPanel`):
    - it renders the server's verdict, polls while `polling` is set, and disables Sync while busy;
    - it follows the install's import on first paint (`useEffectEvent`);
    - **removed (S4):** the domain input, Connect and Disconnect.
- **Tests:** test paths were re-pointed and 19 new tests added; details are in `PHASE3_TESTS.md` "Phase 5 addendum".
  That file's "Phase 5" label for later-phase deferrals is **corrected to "Phases 5–9"**.
- **Verified (actually run):**
  - `typecheck` ✔, `lint` ✔, `build` ✔ (adds the 8 API routes and `/app/settings`). `.env` intact (1,903 bytes).
  - **Tests: 3,497 run, 3,327 pass, 170 fail.**
    - The 170 are 145 individual tests plus 25 file-level wrappers.
    - All 145 read files Phases 6–9 port: Phase 6 (21 + 5 "no route yet" scans), Phase 7 (75), Phase 8 (36 + 1),
      Phase 9 (7).
    - **0 fail on Phase 5 code.**
  - **Live, on the dev store, local Redis (Memurai) and `adpilot_shopify`.** Database name verified first. Only counts
    and statuses were printed.
    - Someone using the running dev app had triggered the install-time import and pressed Sync. Both jobs were waiting
      because no worker was running.
    - I started the worker. Both jobs succeeded and exposed the concurrency bug above.
    - After the fix:
      - one operator-enqueued re-sync stored **372 products in 4 pages** (121 available for ads), all under one batch
        id, with the lock released;
      - one `refreshOneProduct` against the real Admin API (`2026-10`) wrote the product and kept its `_id`.
- **Not verified:**
  - **Shopify's delivery of `products/*`** (edit a product in the admin and see it in the app). Not confirmed: whether
    the running `shopify app dev` has applied the new TOML subscriptions.
  - **The store crawl end to end** in `/app/settings` (Firecrawl + Anthropic; spends credits). The routes are built
    and tested statically only.
  - The Polaris pages were not viewed by me. Rendering is proven by the build, not by eyes.
  - The `claim_held` retry was exercised in tests, not live.
- **`adpilot-saas` was not modified** (only read). No Google, Meta or Cloudinary service was contacted. Database writes
  went to `adpilot_shopify` only (product rows, job runs, the connection's sync fields and lock). The local worker is
  left running for the live check.

### Phase 6: app shell, settings and Google/Meta OAuth (built 2026-12-04, live-checked and closed 2026-12-07)

- **OAuth from an embedded app (S7).** New: `lib/oauth/{launch,start,callback}.ts`, `app/oauth/launch/route.ts`;
  `lib/oauth/state.ts` rewritten (the state binds shop + workspace + staff `sub` + flow).
  - `POST /api/connections/{google,meta}/start` (session token) runs the SaaS refusals unchanged, then
    `beginOAuthFlow`: provider URL built first (scope violations throw before any row), flow row written, and only
    then a **60-second single-use launch URL** on the redirect URI's origin is returned. The provider URL never
    reaches the browser.
  - The panel opens it with `window.open(launchUrl, "_top")`. `/oauth/launch` claims the ticket atomically, sets a
    first-party `HttpOnly; Secure; SameSite=Lax` cookie holding a **hash** of the nonce (one cookie per flow), and
    302s only to `accounts.google.com` / `www.facebook.com`.
  - `gateOAuthCallback` replaces SaaS callback steps 1–5, in order: signed state (signature, expiry, flow) → cookie
    hash equals hash(state nonce) → shop still installed and still this workspace → atomic nonce claim cross-checked
    on workspace + shop + flow. Only an unsigned state gets plain text; every other outcome returns into
    `https://{shop}/admin/apps/{client_id}/app/...`. Every outcome expires the cookie. Redirect URI byte-for-byte
    check, exchange, scope handling, encryption and audit are unchanged from the SaaS.
- **Ported routes** (paths flattened, `requireWorkspace(request)` first, staff `sub` as user id):
  `connections/google/{start,accounts,verify,disconnect,merchant}`,
  `connections/meta/{start,accounts,pages,pixels,compatibility,select,verify,disconnect}`,
  `oauth/{google,meta}/callback`.
- **Polaris UI:**
  - `app/app/layout.tsx`: `s-app-nav` with Home, Getting started, Settings. Campaigns, Optimization, Reports,
    Assistant and the title-bar "Create campaign" are **added with the pages that back them** (Phases 7–9); a link to
    a page that does not exist is never rendered (`lib/ui/live-routes.ts`).
  - `/app` (dashboard): connection health, setup state, counts of documents this app wrote (no provider read on
    page load), next steps, capabilities, activity.
  - `/app/setup` (Getting started): the four rules (Search needs neither Meta nor Merchant Center; Shopping/PMax need
    Merchant Center; Meta is independent; two steps are required).
  - `/app/settings`: overview, read-only store info, store knowledge, product sync, Google panel, Meta panel, and the
    permanent "Before you uninstall AdPilot" warning (S5).
  - `/app/connections/google`, `/app/connections/google/merchant`, `/app/connections/meta`: the pickers.
  - `components/settings/*` (Google/Meta panels and pickers, `ConnectionChrome`, `SelectableRow`) and
    `components/polaris/*` (`ActivityFeed`, `CapabilityList`, `ConfirmModal`, `ConnectionHealthBanner`,
    `RecommendationList`, `SetupSteps`, `StatTile`).
  - **Deferred to Phase 7** (no Phase 6 screen uses them): the searchable select and the empty-state composition.
- **Tests:** `lib/db/phase6-oauth.test.ts` (19 tests, in-memory mongod): the state's shop binding, the single-use
  60-second ticket, the nonce cookie, every refusal of the callback gate in order, and the outcome banner. The Phase 6
  tests deferred in `PHASE3_TESTS.md` now find their sources and pass.
- **Verified (actually run, 2026-12-07):**
  - `typecheck` ✔, `lint` ✔. **Tests: 3,519 run, 3,386 pass, 133 fail.** Every failure reads a route, page or
    component Phases 7–9 port (`components/campaigns/**`, `pipelines`, `meta-pipelines`, `campaigns/discover`,
    `assistant`). **0 fail on Phase 0–6 code.**
  - **Live, dev store `plus-test-exzt8fri`, `adpilot_shopify`, local Redis:**
    - **Google:** Connect → top-level consent → back into the admin → account picker → account saved → Check
      connection passed (`status=connected`, no error). First attempts were refused by Google itself (consent screen in
      Testing; the account was not a test user). Those attempts left no partial state.
    - **Meta:** Connect → top-level consent → back into the admin, `status=connected`, all five requested scopes
      granted (`ads_management`, `pages_show_list`, `business_management`, `pages_manage_ads`,
      `pages_read_engagement`). The ad account list loaded. Meta returned **no Pages and no Pixels** for that Facebook
      account; the picker showed both warnings and kept Save disabled, as designed.
    - **Phase 5 carry-over now seen live:** the product sync (372 products, 121 available for ads) after the worker
      was restarted, and store information read from the storefront (status Live).
- **Not verified:**
  - **Meta save** (pick ad account + Page → Save selection → `connection.account_selected`). Blocked by the test
    Facebook account having no Page. **To be verified at the start of Phase 8.**
  - Merchant Center connect and picker (optional; skipped).
  - Disconnect with the live-campaign warning, then reconnect.
  - Shopify's delivery of `products/*` after an admin edit.
- **Setup facts learned:** the Google OAuth client lives in Google Cloud project "Ads SaaS" (`ads-saas-513705`); its
  consent screen is in Testing, so every Google account used in development must be listed under Google Auth Platform
  → Audience → Test users. The dev redirect URIs are `http://localhost:3000/...`, so connecting works only in a
  Chromium browser on the machine running `shopify app dev`.
- **`adpilot-saas` was not modified.** Database writes went to `adpilot_shopify` only (connections, flow rows, audit).

### Phase 7: Google Ads campaign flows (built 2026-12-07; live check pending)

Approved by the user on 2026-12-07 ("work the same as adpilot-saas"). Ported in five parallel slices from one brief
(conventions below), then integrated and checked by the lead. `adpilot-saas` was only read.

- **Conventions every slice followed:**
  - Routes `app/api/workspaces/[id]/X` → `app/api/X`. `requireWorkspace(request)` is the first statement (or a lib
    guard that calls it first: `guardCopyRoute(request, …)`, `guardAdGroupCopyRoute(request, …)`,
    `authorizeLocalImages(request, …)`). The actor/audit/enqueue user id is `auth.session.staffUserId` (S6); there is no
    `ownerId` fallback (it does not exist here). Validation, refusals, repos, status codes and messages are the SaaS's.
  - Pages `app/(dashboard)/workspaces/[id]/X` → `app/app/X`, server components (S12) starting with
    `requirePageSession` + `ensureInstalled`. A missing child id shows an `s-page` banner with a link back.
  - Components keep their SaaS paths, names and props minus `workspaceId`/`className`; only the markup is redrawn
    in Polaris. Links are `/app/...`, fetches `/api/...`. Meta pages (Phase 8) are linked through `liveHref()`.
- **Built (47 API routes, 12 pages):**
  - **Slice 1, wizard + build hub:** `api/pipelines`, `api/pipelines/[pipelineId]` (PATCH/DELETE); `/app/campaigns/new`
    (`CreateCampaignWizard`: Google + Meta, Search/Shopping/PMax, App/Local/YouTube under Search, availability gating
    with visible reasons, the objective hint as a label), `/app/pipelines/[pipelineId]` (`CampaignOverview`,
    `GoogleBuildWorkspace` incl. `CopyPanel`, `NextStepBanner`, `FeedLabelForm`/`FeedLabelHelp`,
    `GooglePolicySummary`, `AdPreview`, `GenerationProgress`).
  - **Slice 2, keywords:** `keywords`, `keywords/{analyze,import,manual,store-pool}`, `ad-groups`, `negatives`,
    `negatives/generate`; `/app/pipelines/[pipelineId]/keywords`; `components/campaigns/keywords/*`,
    `NegativeKeywordsPanel`. Planner CSV via `s-drop-zone`.
  - **Slice 3, ad copy:** `copy`, `copy/{generate,policy-review,policy-fix}`, `copy/assets/**`,
    `ad-groups/[adGroupId]/copy/**`; `/app/pipelines/[pipelineId]/ad-copy`; `AdAssetsPanel`, `PolicyReviewPanel`,
    `IssueFixControl`, `components/campaigns/adcopy/*`.
  - **Slice 4, images + launch:** `images/**`, `review`, `launch`, `launch/fix`, `relaunch`;
    `/app/pipelines/[pipelineId]/images`; `LocalImagesWorkspace`, `ImageCropper`, `LaunchControl`,
    `LaunchReviewModal`, `LaunchProgress`, `GoogleFixPanel`, `RelaunchControl`, `RelaunchReviewModal`.
  - **Slice 5, after launch:** `api/campaigns`, `campaigns/[campaignId]/{control,optimizer,reconcile,stats}`,
    `campaigns/discover/**` (incl. Meta targeting); `/app/campaigns`, `/app/campaigns/[campaignId]/stats`,
    `/app/campaigns/existing/[platform]/[campaignId]`, `/app/recommendations`, `/app/reports`; the build/launched/
    removed lists, filters, row actions, `CampaignStatusBar`, all `ExistingCampaign*`, `stats/*`, `ReportTable`,
    `FirstCampaignWelcome`. Dashboard (`/app`) gained Create campaign, All campaigns, the first-campaign welcome, the
    campaigns section and the Reports/Recommendations links.
  - **Shared Polaris kit (lead), `components/polaris/`:** `ProblemBanner` (Alert + "What to do", from the message
    text, not the DOM), `GlossaryTip` (InfoTip: press-to-open `s-button` + `s-popover`), `SearchableSelect`
    (Combobox), `useToast` + `toast-state` (same `notify`/`track` API, App Bridge toast), `LocalTime`,
    `FlowProgress`, `useUnsavedChangesWarning` (unchanged, but it also catches Polaris `s-link`/`s-button` hrefs via
    `composedPath`), `useAdminModal` (below).
  - **Nav:** Home, Campaigns, Create campaign, Optimization (`/app/recommendations`), Reports, Getting started,
    Settings. `lib/ui/live-routes.ts` now includes `/app/campaigns*`, `/app/pipelines/*`, `/app/recommendations`,
    `/app/reports`.
- **Modal bugs found live and fixed (2026-12-07), affecting Phase 6 too:**
  1. The Meta/Google disconnect modal never closed ("Keep it", ✕, after "Yes, disconnect"). App Bridge hosts
     `s-modal` in the admin; the wrapper had no `id` and closed it with `hideOverlay()`.
  2. The first fix called `shopify.modal.hide(id)` for modals that were not showing (first render; after their own
     `hide` event; Cancel that both commanded `--hide` and set state). That recursed inside App Bridge ("RangeError:
     Maximum call stack size exceeded at Map.set", browser errors forwarded to the dev terminal by Next 16's
     `browserDebugInfoInTerminal`).
  - **Rule now (one implementation, `components/polaris/useAdminModal.ts`, used by `ConfirmModal` and every Phase 7
    modal):** every modal has an `id`; show/hide via `shopify.modal.show/hide(id)` (element methods outside the admin);
    it hides only a modal it showed, exactly once, with no fallback chain; Cancel is `commandFor={id}
    command="--hide"` with no onClick; React state follows the `hide` event.
- **Behaviour changes forced by Polaris / the conversion (all recorded in each file's header):**
  - **Cropping, option A:** the merchant picks a focus with `s-select` (Centre, Top, Bottom, Left, Right, Automatic);
    Cloudinary crops server-side to the largest frame with the role's exact ratio at the SaaS export size; approval
    via an `s-image` preview. No dragging or zoom. NEW: `app/api/pipelines/[pipelineId]/images/crop/route.ts`
    (stage original privately, preview, save through `storeLocalImage`, cancel), `lib/google-ads/local-crop-focus.ts`,
    and two functions in `lib/storage/cloudinary.ts` (`getWorkspaceImageCrop`, `getWorkspaceImageSize`; the signed URL
    never leaves the function). Originals over 10 MB are refused. Staged originals abandoned by a closed tab are removed
    only by the workspace cascade.
  - Charts → `StatTile` cards + a daily `s-table` ("—" for unread days). `<details>` → `s-button` toggling an `s-box`.
    Hover titles → visible text. No sticky bars/columns. Polaris buttons have no loading label. `s-link` has no
    `rel`. Enter-to-submit via `<form onSubmit>`. Badge tones mapped (`danger`→`critical`, `outline`→`neutral`,
    `brand`→`info`). The campaign filter form uses `router.push` so the embedded query string survives.
  - Polling loops use `useEffectEvent` (the SaaS's lint-disable comments do nothing under `noInlineConfig`).
  - "Ask the assistant" buttons are left out until Phase 9.
  - A Meta build opened on the Google build page shows an info banner instead of redirecting to a page that does not
    exist yet. Creating a Meta build from the wizard shows the server's error until Phase 8 adds its route.
- **Inherited SaaS gaps found, carried unchanged (fixing each needs approval):**
  - PATCH `/api/pipelines/[id]` calls the async `assertPublicHttpUrl` without `await`, so a bad landing page is not
    refused there and the rejection goes unhandled.
  - `launch-review-modal.test.ts` "A CLEARED CAMPAIGN IS LAUNCHABLE" expects `(state === "ready" || stalled)`; the SaaS
    code also lets `state === "failed"` through, so this test fails against the SaaS too.
- **Verified (actually run, 2026-12-07):**
  - `typecheck` ✔ (0 errors), `lint` ✔, `build` ✔ (all Phase 7 routes and pages listed). `.env` intact (1,995 bytes).
  - Every one of the 47 new routes authenticates through `requireWorkspace` (or a guard that calls it) — scanned.
  - **Tests: 3,730 run, 3,665 pass, 65 fail** (Phase 6: 3,519 / 3,386 / 133). Every failure but one reads a Phase 8
    Meta file (`meta-pipelines`, `meta-campaigns`, `components/campaigns/{ad,adimages,preview,meta-stats}`) or a
    Phase 9 assistant file (`assistant/**`, `components/ui/AskAssistantButton.tsx`). The one other is the inherited
    "A CLEARED CAMPAIGN IS LAUNCHABLE" contradiction above.
  - The dev server answers every new page (redirect to the bounce page without a session, as designed).
- **Not verified (nothing in Phase 7 has been used live yet):**
  - No page has been viewed in the admin. No campaign has been created, analysed, generated, validated or launched.
  - The Cloudinary crop (signed delivery URLs for private derived images, `g_auto` on our plan, `data:` previews
    inside an admin-hosted modal).
  - Vercel caps request bodies at 4.5 MB, so upload limits are lower in production than the 10 MB / 5,120 KB caps.
  - When Shopify sends no staff `sub`, slice 5's routes record the actor as `""` (the SaaS fell back to the owner,
    which does not exist here). Session tokens normally carry `sub`.
- **Next:** the live check — create a Search campaign on Google Ads account 684-102-7590, run keywords and ad copy,
  validate with Google; launch (paused) only with the user's approval.
- **User decisions after the build (2026-12-07):** the nav's first item is labelled **"Dashboard"** (was "Home"); the
  dashboard **does not show the Meta connection banner** (Google problems still show there; Meta's state stays in
  Settings and on the Campaigns page). This is a deliberate difference from the SaaS dashboard.
- **User decision (2026-12-07):** the "Getting started" nav item, its error-state heading and its quick-jump entry are labelled **"Setup"**.
- **User request (2026-12-07):** in the create-campaign wizard the **whole campaign-type card is clickable** (an `s-clickable` holding the icon, name, badge and reason); the info tip sits beside it in its own grid column, outside the clickable, so there is still no button inside a button. `lib/ui/glossary.test.ts` updated to pin that shape.
- **Live fix (2026-12-07):** hydration mismatch on `/app/campaigns` from `<s-search-field defaultValue=…>` in `CampaignFilters` (React renders `defaultValue` on a custom element as an attribute on the server and a property on the client). Now `value=` + `key`. **Rule: never use `defaultValue` / `defaultChecked` on Polaris web components; use `value` / `checked`.**
- **Live fix (2026-12-07):** choosing a country in the wizard threw "hidePopover … not a popover": `SearchableSelect` called the browser`s native `hidePopover()` on `s-popover`, which is a Polaris element. It now calls the Polaris `hideOverlay()` (checked at runtime; the 2.x types omit it on `Popover`). **Rule: close Polaris overlays with their own methods or `command="--hide"`, never the native popover API.**
- **User decision (2026-12-08): one Campaigns module.** The separate "Create campaign" nav item is removed; creating a campaign is the Campaigns page's primary action (title bar + empty state, and on the Dashboard), and the wizard at `/app/campaigns/new` sits under the Campaigns path with a breadcrumb back. Breadcrumbs that still said "Home" (Campaigns, Optimization, Reports) now say "Dashboard". Nav: Dashboard, Campaigns, Optimization, Reports, Setup, Settings.
- **User decision (2026-12-08):** the "Setup" nav item, its error-state heading and its quick-jump entry are labelled **"Getting started"** again (reverting the 2026-12-07 rename). Nav: Dashboard, Campaigns, Optimization, Reports, Getting started, Settings.

### Phase 8: Meta Ads flows (built 2026-12-09; live check pending)

Approved by the user on 2026-12-08, while the Phase 7 live check was still open (policy review → paused launch →
stats/controls not yet done live). Ported in four parallel slices from one brief (the Phase 7 conventions plus the
rules learned live in Phase 7), then integrated and checked by the lead. `adpilot-saas` was only read.

- **Built (25 API routes, 7 pages):**
  - **Slice A, build hub + ad set + launch API:** `api/meta-pipelines` (list/create — the wizard's Meta option),
    `api/meta-pipelines/[id]` (GET/PATCH/DELETE — the calls Phase 7's `BuildRowActions` already made), `ad-set`,
    `ad-set/suggest`, `launch` (same order as the SaaS: connection gate → already launched (campaign, then ad: D45/D51
    resume) → already launching → readiness → Meta validate-only → enqueue → `launch_pending`), `launch/status`,
    `api/meta-campaigns`; pages `/app/meta-pipelines/[id]` (hub) and `/ad-set`; `MetaBuildWorkspace`,
    `meta/MetaFlowSteps`, `meta/meta-flow`, `adset/AdSetWorkspace`.
  - **Slice B, ad step + AI creative:** `ad`, `ad/card-description`, `ad/policy-review`, `creative`,
    `creative/{generate,variants,assets,product-image}`, `api/creative-assets/[assetId]/content` (bytes served only
    after auth, key re-derived from the row, D56); page `/app/meta-pipelines/[id]/ad`; `components/campaigns/ad/*`.
    D59 (the AI proposes, a human selects), D60 (blocked variants stored with their reason, never repaired), D61
    (missing image = warning) unchanged.
  - **Slice C, ad images + review + preview + launch modal:** `ad-images/{[adImageId],generate,product-photo,upload}`;
    pages `/ad-images`, `/review`, `/preview`; `AdImagesWorkspace`, `bulk-photos`, `preview/AdPreviewWorkspace` (the ad
    mockup as a Polaris layout; the carousel is an `s-scroll-box` with snapping), `preview/MetaLaunchReviewModal`
    (`useAdminModal`, reuses `LaunchProgress`), `review/AdStateSummary`. NEW: `adimages/StoredImage.tsx` — an `s-image`
    that fetches `/api/...` bytes with the session token and shows a `data:` URL (an `<img src>` to our API carries no
    session inside the iframe); used by slices B and C.
  - **Slice D, Meta stats + controls:** `api/meta-campaigns/[id]/{budget,status,stats,relaunch}`,
    `recommendations/[recommendationId]`; page `/app/meta-campaigns/[id]/stats` (saved figures and the saved analysis
    only — the page never calls Meta or the model); `components/campaigns/meta-stats/*` (StatTile + `s-table`, "—" for
    missing days). Two-press confirms kept where the SaaS had them.
  - `lib/ui/live-routes.ts` now includes `/app/meta-pipelines/` and `/app/meta-campaigns/`, so the Meta links in the
    Campaigns list, the dashboard and the Google build page's Meta-id redirect work.
- **Behaviour changes forced by the conversion (recorded in each file's header):** `requireWorkspace(request)` first
  in every route (all 25 scanned); actor = staff `sub` (`?? ""` where a repo needs a string; no owner fallback);
  `storeWebsiteUrl` / `storeDisplayName` (S8); admin-hosted modals can be closed with Esc/✕ even mid-launch (closing
  cancels nothing; the page keeps polling); text laid over pictures in the SaaS mockups now sits above/below the
  picture; hover titles became visible text; native `<details>` → `s-button` toggles; `s-text-field` has no
  `inputMode`; Polaris has no "outline"/tinted boxes (badge tones mapped, blocking findings use a strong border); page
  `metadata` titles dropped (the `s-page` heading titles the page). Unchanged from the SaaS: `AdMediaPanel` and
  `AdSubjectPanel` are still not mounted on the Ad page.
- **Tests:** every test reading a SaaS Meta path was re-pointed; auth-order checks now require `requireWorkspace(request)`
  before the first row or body read (several are stricter than the SaaS versions, which compared import lines). Ported
  SaaS component tests: `meta-flow-ux` (new, A), `ad-format-ux`, `ad-policy-ux`, `product-media-ux` (B),
  `ad-images-ui`, `bulk-photos` (C); `stack-tables` regained `MetaStatsSections` (D). Lead fixes:
  `ad-images-wiring.test.ts` now reads through `readSourceText` (a CRLF repo file defeated its `\n` regex) and refuses
  only VALUE imports of the models (a type import is allowed, D16 — it had flagged a Phase 6 type import);
  `phase6-oauth` `liveHref` expectations updated.
- **Verified (actually run, 2026-12-09):** `typecheck` ✔, `lint` ✔, `build` ✔ (all Meta routes and pages listed).
  **Tests: 4,039 run, 4,033 pass, 6 fail** (Phase 7: 3,730 / 3,665 / 65). Five failures read Phase 9 assistant files
  (`assistant/**`, `components/assistant`, `components/ui/AskAssistantButton.tsx`); the sixth is the inherited SaaS
  contradiction "A CLEARED CAMPAIGN IS LAUNCHABLE". `.env` intact (1,995 bytes).
- **Not verified (nothing in Phase 8 has been used live):** no Meta build has been created, generated, previewed or
  launched; no Meta stats page has been opened. Meta is currently **disconnected** in the dev store, and the test
  Facebook account has **no Page**, so the Phase 6 "Meta save" check and any Meta launch wait on the user creating or
  sharing a Page and reconnecting. Meta App Review (V8) is still open, so only app-role users can connect.

### Phase 9: the AI assistant (built 2026-12-09; live check pending)

Approved by the user on 2026-12-09, while the Phase 7 and 8 live checks were still open. Built by the lead (the
hand-off) plus two parallel agents (the page, and the button rollout). `adpilot-saas` was only read.

- **Design (user decision 2026-12-04: no custom drawer):** the SaaS assistant was a drawer over the page
  (`AssistantDrawer` + `AssistantParts`). Here it is its own Polaris PAGE, **`/app/assistant`**. A page cannot read another
  page's DOM, so the page the merchant is on hands over when they press "Ask the assistant":
  - `components/assistant/handoff.ts` (NEW, lead): one slot in this tab's `sessionStorage`, taken ONCE, ignored after
    10 minutes, holding `from` (an `/app/...` path), an optional `question` and an optional page snapshot. `safeFrom`
    accepts only paths inside this app.
  - `components/assistant/capture-page.ts` (adapted, lead): the SaaS browser read, now rooted at `s-page` and reading
    Polaris fields (`s-text-field`, `s-text-area`, `s-select`, `s-number-field`, `s-money-field`, …) and `s-banner`s.
    Same safety rules: never password/hidden/file/secret-named fields, cookies, storage, headers or the query string;
    skips `data-assistant-ignore`; the server scrubs and caps it again; it is never stored and never offered to an
    action request.
  - `components/ui/AskAssistantButton.tsx` (NEW, lead): a direct child of a warning/critical `s-banner`
    (`secondary-actions` slot). Without `text` it reads the banner at the press; it saves the hand-off and
    navigates to `assistantHref(from)`. It renders nothing on the assistant page. `components/ui/ask-assistant.ts` is
    the SaaS `questionAboutMessage`, unchanged.
  - A button inside a modal navigates away; `useAdminModal` hides an admin-hosted modal that unmounts while showing
    (the SaaS closed the dialog through its own cancel path).
- **The assistant page and routes (agent):** `app/api/assistant/{context,knowledge,conversations,
  conversations/[id],conversations/[id]/messages,conversations/[id]/actions/[proposalId]}` (6 routes, NDJSON stream and
  `maxDuration` kept; `requireWorkspace(request)` first in every handler; actor = staff `sub`); `app/app/assistant/page.tsx`
  (server: session + install, `?from=`); `components/assistant/AssistantWorkspace.tsx` (the drawer's state and logic
  without open/close, the global event listener or `dataset.assistant`) and `AssistantParts.tsx` (Polaris markup:
  `s-box` bubbles, `s-table` answer tables, `s-badge` pills). Kept: conversation list/switch/delete, streaming answers,
  the context header and details, starter suggestions, follow-ups, the pinned proposal, proposal Confirm/Cancel (e.g. a Meta
  budget change), context dividers, the "Use the page I came from" toggle, error and notice handling.
  - **Hand-off rules:** `takeHandoff()` runs once on mount (StrictMode-safe); the context comes from the hand-off's
    `from` (or `?from=`) through `contextHintFromLocation`, never from `/app/assistant` itself; a hand-off is used only if
    its `from` equals `?from=`; a hand-off question is sent once, automatically, in a new conversation; with no hand-off
    it is a plain whole-store assistant and the toggle is hidden. The toggle starts ON and **remembers the merchant's
    "off" choice** (the SaaS's own localStorage key) — kept for privacy; one line to change.
  - **Changes forced by Polaris:** delete is confirmed in a `ConfirmModal` (the SaaS used a second press); the composer is
    an `s-text-area` (no auto-grow; Enter sends, Shift+Enter adds a line, caught on the `<form>`); hover titles became
    visible text; no animations; 401/409 bodies follow the app-wide `{error, message}` shape.
- **"Ask the assistant" on warnings and errors:** **107** warning/critical banners that the SaaS showed as danger/warning
  Alerts now carry the button (92 static, 15 conditional on the banner's own tone), in 58 files, plus
  `ProblemBanner` and `ConnectionHealthBanner`, and the existing-campaign header button (it opens the assistant already
  on that campaign: `from=/app/campaigns/existing/{platform}/{id}`). Deliberately without it: install-failure banners,
  "campaign not found" notices, and boxes that were not Alerts in the SaaS. One judgment call kept: the Settings
  connect-outcome banner (new in this app) has the button when its tone is warning/critical.
- **Nav / routes:** "Assistant" in the app nav; `/app/assistant` live in `lib/ui/live-routes.ts`.
- **Tests:** re-pointed `context`, `actions/flow`, `suggest`, `refusal-codes` (now: the button saves the hand-off and
  navigates, never closes a modal itself; `useAdminModal` hides a still-showing modal on unmount exactly once);
  ported `lib/assistant/page/snapshot.test.ts` and `components/ui/ask-assistant.test.ts` (the page capture's root is
  `s-page`; the snapshot is captured at the press and sent only while the toggle is on; the hand-off is taken once; no
  event and no dataset flag). `lib/assistant/authorize.ts` is no longer imported anywhere.
- **Verified (actually run, 2026-12-09):** `typecheck` ✔, `lint` ✔, `build` ✔ (6 assistant routes + `/app/assistant`). Every
  assistant route authenticates through `requireWorkspace` (scanned). **Tests: 4,053 run, 4,052 pass, 1 fail** (Phase 8:
  4,039 / 4,033 / 6) — the only failure is the inherited SaaS contradiction "A CLEARED CAMPAIGN IS LAUNCHABLE".
  `.env` intact (1,995 bytes).
- **Not verified (nothing in Phase 9 has been used live):** the assistant has never been asked a question, so no Anthropic
  call, no streamed answer, and no proposal confirm has run. To check live: the NDJSON stream through App Bridge's
  `fetch`; Enter-to-send on `s-text-area`; `scrollIntoView` inside the admin iframe; the hand-off arriving after
  `router.push`; the page snapshot actually being read from a real Polaris page.
- **User decision (2026-12-09): the assistant is opened from the title bar, not the sidebar.** "Assistant" is removed from the
  sidebar. A new **"AI Assistant"** button (`components/ui/AssistantPageButton.tsx`, a `secondary-actions` child of `s-page`,
  so it sits at the top right beside "All campaigns" / "Create campaign") is on every real page: Dashboard, Campaigns,
  Create campaign, Campaign stats, existing-campaign, Optimization, Reports, Getting started, Settings, the Google/Meta
  connection pickers, the Google build hub / Keywords / Ad copy / Images, and the Meta hub / Ad set / Ad / Ad images /
  Review / Preview / Meta stats (25 places). It is not on install-failure or not-found variants, nor on the assistant page.
  It uses the same hand-off as the warning buttons (page path + page snapshot, no question) and opens
  `/app/assistant?from=<this page>`. The old header button on the existing-campaign page was removed as a duplicate.

### Phase 10: parity sign-off and release preparation (started 2026-12-09; NOT complete)

Approved by the user on 2026-12-09 while the Phase 7–9 live checks were still open.

- **Done:** the Shopify App Store **pre-submission check** (Shopify's live requirements list, fetched with
  `shopify doc fetch`): 31 applicable requirements → **27 likely passing, 0 failing, 4 needing review**  
  (1.1.1 incognito/local-storage behaviour, 1.2.1 confirm the app is free, 2.3.3 production `application_url`/
  `redirect_urls` still template placeholders, 3.1.1 TLS once deployed). Section 5 skipped (no extensions exist).
  This is a partial local check, **not a compliance claim**. Side effect: the Shopify CLI updated itself to 5.2.3.
- **Written:** `RELEASE.md` (the check, the parity checklist with what was actually run live vs only tested, the external
  approvals, the submission package, the deployment plan and costs) and `PRIVACY_POLICY_DRAFT.md` (factual first draft,
  with placeholders and items to confirm; needs legal review and a public URL).
- **Not done (needs the user):** the live walk of the parity checklist (most Google, Meta and assistant lines); Google
  OAuth verification (V2), Google Ads API access level (V1), Meta App Review + Business Verification (V8); support
  contacts, reviewer test accounts, screencast, listing text and screenshots; the cost approval, then deployment.
- **No deployment, purchase or submission has been made.** Each deployment step needs the user's go-ahead.

### Public landing page (2026-12-10, user request)

Found live: opening the app's own address (the `trycloudflare.com` tunnel or `localhost:3000`) outside the Shopify admin
ended on a blank page: `/` → `/app` → no session token → `/bounce`, which renders nothing. The user asked for a proper
landing page that explains the app and lets a visitor enter their store address.

- **`/` now has two audiences** (`app/page.tsx`): a load carrying any of `shop`, `host`, `embedded`, `id_token` is the
  Shopify admin and is forwarded to `/app` with its full query string exactly as before (checked: the `Location` keeps
  `id_token`); everyone else sees **`components/landing/LandingPage.tsx`**. First built with Polaris web components,
  then restyled (see the next entry). It uses no App Bridge,
  no session, no store data; the only inputs are the public client id, `APP_STORE_URL` and `LANDING_STORE_ENTRY`.
- **Content** (facts about the app as built; no statistics, testimonials, "official" wording or promised results):
  hero, "What AdPilot does" (8 cards), "How it works" (6 steps), "You stay in control, and your data stays yours",
  "Good to know" (needs your own Google/Meta accounts; ad spend paid to them; AI copy is a draft; not affiliated with
  Shopify, Google or Meta). The App Store button shows only when `APP_STORE_URL` is a `https://apps.shopify.com/` link,
  otherwise "Shopify App Store listing coming soon".
- **"Already installed? Open AdPilot in your store"** (`components/landing/StoreEntryForm.tsx`, `lib/shopify/store-entry.ts`):
  accepts `handle`, `handle.myshopify.com`, a URL with a path, or `admin.shopify.com/store/handle`; refuses a custom domain
  with how to find the Shopify address; the destination is always rebuilt from a validated handle as
  `https://{handle}.myshopify.com/admin/apps/{client id}` (the OAuth return path, proved live in Phase 0b), so no part of the
  input can choose the host (tested against credentials, ports and look-alike hosts). Nothing is sent to our server.
- **⚠ App Store requirement 2.3.1** forbids asking for a store address during **installation**. This field only **opens an
  installed app** and says so, but a reviewer could still object: `LANDING_STORE_ENTRY=off` removes it with no other
  change. Decide before submitting.
- **Tests:** `lib/shopify/store-entry.test.ts` (7). **Not verified:** the page has not been viewed in a browser (no browser
  access here): layout (centred column, card grid) and how Polaris components render outside the admin need a look.

### Landing page redesign and the one UI exception (2026-12-10, user decision)

The user pointed to their own CatalogBoost AI landing page (https://the-product-optimizer.vercel.app/) as the look wanted for
AdPilot's landing page: modern and impressive. That look is custom CSS, which the "Polaris only, no exceptions" rule forbids, so
the user was asked and **chose a scoped exception for the public landing page only**.

- **The exception** is a config-level, folder-scoped relaxation (`eslint-rules/polaris-only.mjs`: `LANDING_FILES`,
  `LANDING_BANNED_JSX`, `withoutStylesheetBans`; `eslint.config.mjs`: block "landing-page-imports"). Allowed in
  `components/landing/**` only: its own CSS module, `className`, `<svg>`, `<img>`, `<button>`, `<input>`. Proven by 12 new tests in
  `eslint-rules/polaris-only.test.ts` (41 pass), including that it does NOT leak to a sibling folder, `app/app/**` or `app/page.tsx`.
- **The page** (`components/landing/{LandingPage.tsx, StoreEntryForm.tsx, icons.tsx, landing.module.css}`): a frosted sticky nav; a hero
  with an eyebrow pill, a gradient headline, a lead, the App Store button or "listing coming soon", three trust ticks, the "Already
  installed? Open AdPilot in your store" card, and a mockup of the campaign builder labelled "Illustration. Example only." (no numbers);
  "What AdPilot does" (8 cards), "How it works" (6 steps), "Safe by design" (3 cards + "Good to know"), a dark-green closing banner,
  and a footer ("independent app, not affiliated with Shopify, Google or Meta"). Green palette, Inter (Shopify's font CDN), soft
  glows, rounded shadowed cards; responsive; honours `prefers-reduced-motion`.
- **Copy** is unchanged in substance from the first version: facts about the app as built, no statistics, testimonials, "official"
  wording or promised results (requirement 1.1.4); the privacy-policy link goes in the footer once the policy has a public URL.
  The reference page's own numbers and claims (a sample SEO score, "Free plan available") were deliberately NOT copied.
- **Verified:** `typecheck` ✔, `lint` ✔, `build` ✔ (the stylesheet compiles), 98 tests across the landing, boundary and lint-rule
  files pass, and on the dev server `/` serves the page (200, the CSS chunk 200), while an admin-style load still redirects to
  `/app` with its full query string. `lib/shopify/boundary.test.ts` now lists `StoreEntryForm.tsx` as a deliberate UI file that
  imports the pure `lib/shopify/store-entry` parser.
- **Not verified:** **the page has not been viewed in a browser** (no browser access here): spacing, the hero mockup, the glows and
  the responsive layout need a look. The "Already installed" field has not been clicked through to a real admin.

### Privacy policy page and landing-page fixes (2026-12-10, user request)

- **`/privacy`** (`app/privacy/page.tsx` + `components/landing/PrivacyPolicy.tsx`): the public privacy policy, in the landing
  page's design (sticky contents list, 15 numbered sections, "at a glance" cards). No session, no store data. The landing page
  links to it from the **header ("Privacy") and the footer ("Privacy Policy")** through shared chrome
  (`components/landing/SiteChrome.tsx`), which both pages now use.
- **Every statement was checked against the code on 2026-12-10:** the stored fields (Workspace and ShopifyProduct models), the
  providers actually called (Anthropic, Replicate, Firecrawl, DataForSEO, Cloudinary, Google, Meta), that a chosen product photo is
  sent to the image provider as `input_image`, that there are **no analytics or tracking tools** and the **only cookie** is the
  10-minute connect cookie (`/oauth/launch`), the retention windows (`lib/queue/retention.ts`: 13 months, 24 months, 90 days) and
  the uninstall/erasure behaviour (S5: tokens destroyed at once, full deletion on `shop/redact` about 48 h later, 25-day backstop).
- **Nothing about the publisher is invented.** Company name, contact email, postal address and effective date are settings
  (`PRIVACY_COMPANY_NAME`, `PRIVACY_CONTACT_EMAIL`, `PRIVACY_POSTAL_ADDRESS`, `PRIVACY_POLICY_EFFECTIVE_DATE`, in `.env.example`).
  Until the email AND the date are set the page shows a **"Draft … not in force"** notice. A test asserts no email address is
  hard-coded.
- **Commitments, not code facts** (true before publishing): staff do not read Google data except for support/legal/security;
  database backups are kept **no more than 30 days** (the production Atlas setting does not exist yet); the AI providers'
  terms do not allow training on the data sent to them. `RELEASE.md` §4 lists them.
- **Landing fixes from review (screenshot):** the icons inside the floating chips and step pills had no size, so they filled their
  container (a giant circle in "Created paused", wrapped "Ad copy") and the bottom chip sat on a check. Icons are now sized,
  chips and pills do not wrap, and the mockup has bottom room for the chip. A regression test pins it.
- **Tests:** `components/landing/landing.test.ts` (4); 102 pass across the landing, boundary and lint-rule files. `build` ✔
  (`/privacy` listed). **Not verified:** neither page has been viewed in a browser here.
- **Header made solid white (2026-12-10, user request):** the sticky header was semi-transparent with a blur, so scrolling content showed through it; it is now fully opaque white.
- **Privacy contact address (2026-12-10, user-provided):** `fabdevteam.qa@gmail.com` is the page's built-in default contact (`DEFAULT_CONTACT_EMAIL` in `app/privacy/page.tsx`; `PRIVACY_CONTACT_EMAIL` overrides it). The page still shows a "Draft" notice, now naming only the **effective date**, until `PRIVACY_POLICY_EFFECTIVE_DATE` is set. Note: this is a QA/Gmail mailbox on a public legal page; swap it for a company mailbox before launch if preferred.

### Meta asset compatibility: empty `promote_pages` no longer blocks (2026-12-11, user-approved)

- **Found live:** every Page in the picker showed "Not compatible", including the Page owned by the ad account's own Business.
  Read-only check of the connected user: `act_<id>/promote_pages` returned an EMPTY list for all three ad accounts (one personal), while the
  Business `owned_pages` edge listed the Page. Both assets were in the same Business asset group, and Business Settings → Page →
  Connect assets offers Instagram only, so there is no Meta-side way to add an ad account to that list.
- **Change (a deliberate departure from the ported SaaS rule):** `pageCompatibility` rule 2 in `lib/meta-ads/asset-compatibility.ts` now blocks
  only when `promote_pages` is non-empty and omits the Page. An empty list is treated like an unreadable one, so the `owned_pages` /
  `client_pages` edges decide. A Page of a different, unshared Business is still `different_business` (incompatible).
- **Tests:** the old "not listed" test now uses a non-empty list; 4 new tests cover the empty-list cases. `lib/meta-ads/**` 685/685 pass,
  `typecheck` ✔, `lint` ✔.
- **Live result:** the user selected the ad account and Page in the dev store and the connection saved.
- **Not verified:** a Meta validate-only launch for this pair (Meta may still refuse with #200 / 1487194; the app reports it then).

### Meta ad step: product list spilled over the form (2026-12-11, user report)

- **Found live:** on "Step 3 — Create your ad" the "Choose products" list was painted over the fields below it (Ad name, Copy angle, Primary text).
- **Cause (reproduced in headless Chrome against the real `polaris.js`):** `<s-scroll-box maxBlockSize=…>` does NOT clip. Polaris wraps a scroll container of
  `auto` height in a box that only has a MAX height, so the content grows and overflows visibly (an explicit `overflow="auto"` does not help). A DEFINITE `blockSize` clips and scrolls.
- **Fix:** new `components/polaris/BoundedScrollBox.tsx` (definite `blockSize`, applied only when the list is long, so a short list keeps its natural height), used by
  `AdFormatPanel` (256px, scrolls above 4 products), `AdSubjectPanel` (320px, above 6) and `ManualKeywordChips` (192px, above 40 chips) — the same bug was in all three.
- **Rule: never bound an `s-scroll-box` with `maxBlockSize` alone; use `BoundedScrollBox`.** `components/polaris/bounded-scroll.test.ts` fails on any `s-scroll-box` with `maxBlockSize`.
- **Verified:** `typecheck` ✔, `lint` ✔, `components/**/campaigns` tests pass except the inherited "A CLEARED CAMPAIGN IS LAUNCHABLE". The clipping behaviour was proven in a headless-Chrome test page, **not** in the running admin.

### Meta Ad images step: shape tabs overlapped (2026-12-11, user report)

- **Found live:** on "Step 4 — Ad images" the three tabs ran into each other ("4:5 Portrait Feed", "9:16 Stories • Reels"): each `s-press-button` held its ratio AND its placement name on one non-wrapping line, in a third of a narrow card.
- **Fix** (`AdImageCard` in `components/campaigns/adimages/AdImagesWorkspace.tsx`): the button holds only the ratio (1:1, 4:5, 9:16, with the full name still in its `accessibilityLabel`); the placement name is a subdued caption under it that can wrap. Reproduced and re-checked in headless Chrome against the real `polaris.js`; **not** yet seen in the running admin.
- **General rule:** never put a long label on one line inside a button in a multi-column grid; put the short key in the button and the long text beside or under it.

### Meta Preview step: placement buttons overlapped (2026-12-11, user report)

- **Found live:** on "Step 6 — Preview and launch" the four placement buttons ("Facebook Feed 1:1", "Instagram Feed 4:5", Stories, Reels) ran into each other: four columns of a 420px box, each label an unbroken line inside a button.
- **Fix** (`AdPreviewWorkspace.tsx`): a 2×2 grid (`repeat(2, minmax(0, 1fr))`), so each button gets half the width. The labels cannot be shortened to the ratio (Stories and Reels are both 9:16). Reproduced and re-checked in headless Chrome against the real `polaris.js`; not yet seen in the running admin.
- Same class of bug as the Ad images tabs (previous entry). No other `s-press-button` in `components/` or `app/` sits in a multi-column grid.

### Meta "app in Development mode" now has its own clear message (2026-12-11, user-approved)

- **Found live:** the launch review blocked on "Ad creative — Meta refused this in a validation pass" with no reason. Replaying the validate-only creative call (creates nothing) showed
  Meta's real answer: **#100 / 1885183, "Ads creative post was created by an app that is in development mode"**. The campaign validated; the Page-post creative did not. The Meta app
  in use here is **"AdsPilot"** (`META_APP_ID` 3057773624571905, Business Pixelfex); it is in Development mode, and Meta only lets a **Live** app create this ad.
- **Change:** new connection error code `app_in_development` (`lib/domain/vocabulary.ts`), classified from #100 / 1885183 in `lib/meta-ads/error-details.ts` with OUR sentence (not Meta's text) telling the
  merchant to switch the app's App Mode to Live; terminal in `lib/queue/retry.ts` (a retry is refused identically); readable from the stored code via `describeMetaFailureCode`. Tests added
  (`error-details.test.ts`, `retry.test.ts`).
- **The fix itself is outside the code:** developers.facebook.com → AdsPilot → Basic settings (privacy policy URL, app icon, category, user-data-deletion URL) → App Mode → Live.

### Idle "error screen" after the dev tunnel dies, and a proper error UI (2026-12-11, claude2.md)

- **Cause (from the screenshot's DNS error):** `shopify app dev` serves the app through a Cloudflare quick tunnel (`*.trycloudflare.com`). It is ephemeral: it dies after sleep or a network change, the CLI does not recreate it, and the address changes on restart. The admin iframe still points at the dead host, so reloading cannot help; only restarting `shopify app dev` did.
- **In-app handling:** `app/api/health/route.ts` (no auth, no data), `lib/ui/reachability.ts`, `components/polaris/ConnectionWatch.tsx` (rendered in `app/app/layout.tsx`: a critical banner "AdPilot can't reach its server" with a dev/production explanation, "Check again" and "Reload page"), `components/polaris/ErrorPanel.tsx`, and `app/error.tsx`, `app/app/error.tsx`, `app/global-error.tsx`, `app/not-found.tsx` (only the error digest is shown, never the message).
- **Permanent fix (needs the user's own tunnel):** `npm run dev:stable` (`scripts/dev-stable.ts`, `lib/dev/tunnel-url.ts`) runs `shopify app dev --tunnel-url` against a fixed `DEV_TUNNEL_URL` (named Cloudflare tunnel or ngrok static domain); see `.env.example` and README.
- **Verified:** typecheck, lint, 22 new tests, `next build`, headless-Chrome renders of the error panel and the banner.
- **Not verified:** `dev:stable` end to end (needs a stable tunnel); the banner in the real admin; a fresh load of a dead host still shows the browser's own error page, which no app code can replace.

### Refresh status did not visibly refresh (2026-12-15, user report)

- **Found live:** on a paused Search campaign, "Refresh status" appeared to do nothing; "last confirmed" stayed at a week-old time.
- **Cause (inherited from the SaaS):** `app/api/campaigns/[campaignId]/reconcile/route.ts` wrote the status and its confirmation instant only when the status CHANGED. A verified read that found the same status (paused → paused) wrote nothing, and the page showed nothing either.
- **Change (a deliberate departure from the SaaS):** a VERIFIED read always calls `setLocalStatus` (stamping the confirmation instant). The change-log and audit rows are still written only on a real transition. `CampaignStatusBar` now shows "Checked with Google Ads just now" after a verified read.
- **Verified:** `typecheck` ✔, `lint` ✔, 351 related tests pass; the user confirmed live that Refresh status now updates the time.
- **Not verified:** "Refresh from Google" on the stats page (0 of 30 days read) has not been exercised; no test pins the new reconcile write.

### Negative keywords list: duplicate React key after reload (2026-12-15, claude2.md)

- **Found live:** the Keywords step logged "Each child in a list should have a unique key prop" in `NegativeGroup`.
- **Cause:** the server page seeds negatives with `_id`, but after a reload `KeywordsWorkspace.loadNegatives` cast the API reply, and the API goes through `serializeDoc`, which returns `id`. Every reloaded row had `_id` undefined. Same defect as the earlier keyword rows (`toKeywordRow`); inherited from the SaaS.
- **Fix:** new `toNegativeRow` in `NegativesPanel.tsx` rebuilds each row from either shape; `loadNegatives` uses it.
- **Verified:** typecheck, lint and the keyword component tests. **Not verified:** reloading the page in the admin; no test pins `toNegativeRow`.

### Rename: AdPilot → AdsPilot (2026-12-15, user request)

- **Changed:** the display name "AdPilot" became "AdsPilot" in every user-visible string, comment and test fixture under `app/`, `components/`, `lib/`, `scripts/`, `package.json` (description), `.env.example`, `README.md`, `PRIVACY_POLICY_DRAFT.md`, and `shopify.app.toml` (`name = "AdsPilot App"`). 235 files; text only.
- **Deliberately NOT changed:** `lib/db/db-name.ts` and its test and `lib/dev/tunnel-url.test.ts` (the database-name denylist must keep matching `AdPilot`/`adpilot_saas`); every lowercase machine name: database `adpilot_shopify`, Redis prefix `adpilot_shopify`, Cloudinary prefix `adpilot-shopify`, the npm package name, the folder, `ADPILOT_SAAS_BUILD_SPEC.md`, and the historical changelog above.
- **The name in Shopify's own sidebar and app list** comes from the Partner Dashboard app name, which `shopify app deploy` updates from `shopify.app.toml`. **Not run** (a deployment needs the user's go-ahead); until then the admin still shows the old name.
- **Verified:** `typecheck` ✔, `lint` ✔, full test run: only the inherited "A CLEARED CAMPAIGN IS LAUNCHABLE" failure. **Not verified:** nothing was viewed in the admin.
- **Deployed (2026-12-15, user approved):** `shopify app deploy --allow-updates` released version `adspilot-app-3` ("Rename app to AdsPilot") with the new name. **Not verified:** that the admin sidebar now shows the new name (refresh the admin), and the Vercel site must be redeployed for the new in-app text.

### Policy review: craft-only "Needs revision" no longer blocks a launch (2026-12-16, user decision)

- **Found live:** an AI-generated ad group kept returning "Needs revision" and the launch review blocked on it, however many times the copy was regenerated, edited or re-reviewed. Only one required check failed ("Says why you rather than anyone else"). Cause: the store knowledge held almost no facts ("unknown products"), so the writer could only repeat "contact us"; and the manual review is a separate model call on the saved copy, which grades the same copy differently from run to run.
- **Change (a deliberate departure from the SaaS, which gates on it):** in `lib/google-ads/launch-readiness.ts` a gated ad group's `needs_revision` is now a **warning**, not a blocker. It still blocks on `unknown`, `pending`, a stale or unreviewed verdict, and **`manual_review`** (a policy violation or an unsupported claim). The truth and policy rules are untouched. `group-readiness.test.ts` updated to pin both halves.
- **Related fixes the same day:** a per-field "Regenerate headlines/descriptions" now replaces that field including hand-edited lines (a whole-set regenerate still keeps them); each line in the review's copy editor has a Remove button (respecting the 3-headline / 2-description minimums); the panel names the failed groundedness check when a "Needs your judgement" verdict flags no line.
- **Not changed:** the generator and the reviewer. Copy is still not guaranteed to score "passed": with thin store knowledge the differentiation check will keep failing, it simply no longer stops the launch. A re-crawl with real storefront content is what makes the copy specific.
- **Verified:** `typecheck` ✔, tests 4,109 / 4,110 (the inherited "A CLEARED CAMPAIGN IS LAUNCHABLE" failure). **Not verified:** the new behaviour in the admin.

### Ad copy writer: thin-evidence mode (2026-12-16, user request)

- **Found live:** an ad group in a store whose crawl held only a niche ("canvas prints") got descriptions such as "browse styles and sizes … suited to different rooms and tastes", failed the groundedness check, and could not clear the policy review however often it was regenerated. Cause: the writer's own prompt asked for material the evidence did not contain ("range, choice or availability", "a concrete benefit", "comparison", "the problem this solves"), so it invented it.
- **Change (`lib/copy/context.ts`):** `hasThinEvidence` (fewer than 3 fact lines, no trust signal, no published policy, no landing page; the niche counts as one fact). When true, the writer gets enquiry-only angles and description roles, plus a THIN EVIDENCE rule block that bans implied range/choice (styles, sizes, options, browse, compare…), quality, speed, price, customisation and expertise claims. Differentiation is sought through the action and first step, never through invented facts. A store with real facts is unchanged (tests pin both).
- **What this does NOT do:** it does not make thin copy specific. The differentiation/specificity checks still fail on it, so the verdict is "Needs revision", which no longer blocks a launch (see the entry above). Specific copy needs real storefront content and a re-crawl.
- **Verified (actually run):** `typecheck` ✔, tests 4,112 / 4,113 (the inherited "A CLEARED CAMPAIGN IS LAUNCHABLE" failure). One live generation for the ad group "Canvas Prints - General" (saved nothing): thin mode detected, 2 attempts, 0 policy issues, groundedness passed, verdict `needs_revision` (failed: specificity, differentiation, diversity, benefit_over_feature, character_budget), copy was enquiry-only. **Not verified:** a full pass through the admin (regenerate, review, launch review).

### Walkthrough video for the Shopify review and YouTube (2026-12-16, user request)

- **Input:** `screencastingadpilot.mp4`, an 8:49 silent screen recording (1366×766) of install → connect Google Ads → build and launch a paused Search campaign → stats → assistant → Merchant Center → connect Meta Ads.
- **Built:** `video/build.mjs` + `video/scenes.json` + `video/synth.ps1` produce `video/out/adspilot-walkthrough-v2.mp4` (1920×1080, 6:13), a matching `.srt`, `youtube-chapters.txt`, and the written script in `claude2.md`. Outputs are git-ignored.
- **Sync method:** every sentence is spoken first and its real length measured; each scene's recording is then retimed (sped up for waits, held for short actions) to last exactly as long as its narration, and subtitle times are the measured sentence times. Nothing is timed by guesswork. A "Sped up N×" badge shows on accelerated parts.
- **Edits:** the browser tab strip and address bar are cropped out (they showed unrelated tabs); the ~25 s passkey wait and loading waits are cut or sped up; a title card and an outro card were added.
- **Voice:** Windows' built-in offline voice (Microsoft Zira). Microsoft's online neural voice was tried and refused the request (HTTP 429), so it is not used. Replace the `.wav` files in the work folder (or change `VOICE` in `build.mjs`) with a better voice and the timing recomputes.
- **Verified:** loudness −16.6 LUFS, peak −1.6 dBFS; audio and video lengths equal; frames at the changed scenes were inspected against their sentences. **Not verified:** the whole video was not watched or listened to end to end by a person; narration claims were written from what the frames show, not re-checked against the live app.
- **Needs the user's decision before publishing:** the recording shows two test Google account emails (account chooser and consent screens), a Facebook user name on Meta's "connected" dialog, and the dev-store admin with a "This app hasn't been reviewed" notice and a "dev previews" badge. None was blurred.

### Meta Ads switched off (2026-12-17, user decision)

- **Decision:** Meta Ads is not wanted in this project. **No Meta code was deleted or rewritten**; one switch, `META_ADS_ENABLED = false` in `lib/ui/features.ts`, takes it out of everything a merchant can reach. Set it to `true` to restore Meta. This replaces the "Meta flows" part of the §1 Rule 3 parity goal for now.
- **Where the switch acts:** `next.config.ts` rewrites (`beforeFiles`) answer **404** for `/api/meta-pipelines`, `/api/meta-campaigns`, `/api/connections/meta/*`, `/api/oauth/meta/*`, `/app/meta-pipelines/*`, `/app/meta-campaigns/*`, `/app/connections/meta`; `lib/ui/live-routes.ts` treats Meta paths as not live; `loadWorkspaceSetup` ignores any stored Meta connection and `computeSetupProgress` drops the Meta step and capability; the create wizard offers Google only; Settings, Getting started, Dashboard, Campaigns (lists, platform filter, existing campaigns) and the public landing page no longer show or mention Meta.
- **Verified:** typecheck, lint, tests (4,114 / 4,115, the one failure being the inherited "A CLEARED CAMPAIGN IS LAUNCHABLE"); on a production build every Meta route above returns 404 while `/api/health` is 200 and `/api/pipelines` still answers 401 (auth). **Not verified:** the pages in the admin by eye.
- **Not changed (still present, inert without Meta data or a connection):** the worker's Meta queues and handlers, the assistant's Meta knowledge, `/api/campaigns/discover/*` Meta branches, the Meta models and repos, and the **privacy policy text**, which still describes Meta data handling and needs a decision/legal review before publishing. The OAuth callback URL for Meta no longer resolves.

### Meta Ads: privacy policy, background worker and assistant (2026-12-17, user request)

- **The switch is now an environment flag:** `META_ADS_ENABLED` (`lib/ui/features.ts`) reads `NEXT_PUBLIC_META_ADS_ENABLED === "true"`; unset means **off**. `NEXT_PUBLIC_` makes Next inline it, so server and browser agree. Setting it to `true` restores Meta, because no Meta code was deleted.
- **Privacy policy (`/privacy`):** no mention of Meta. The "Meta platform data" section is left out and the numbering follows; every sentence about connections, tokens, cookies, uninstall and running ads now names Google only; the page `<meta>` description likewise.
- **Background worker:** it no longer listens on the two Meta-only queues, `meta_campaign.launch` and `creative.generate` (`WORKER_JOB_TYPES` / `META_ONLY_JOB_TYPES` in `lib/queue/job-types.ts`; used by `createAllWorkers`, `allQueueNames` and `jobs:status`). `JOB_TYPE_VALUES` is unchanged, so the JobRun enum and the `shop.redact` drain still know every type and nothing queued earlier is missed. `render.yaml` needed no change. **Restart the worker** to drop the queues.
- **Assistant:** it has no Meta data or knowledge. Meta overviews, campaigns, stats and recommendations are not read; a stored Meta connection is not reported; the live read of existing Meta campaigns is never made; Meta pages, `/app/meta-campaigns/*` and `meta` hints are not recognised as context (the hint is refused); the page guide has no Meta pages; the system prompt says AdsPilot works with Google Ads only; a mention of Meta selects nothing; no Meta suggestion ("Connect Meta", "Google vs Meta") is offered. **Every guided action was a Meta action** (pause, resume, budget, apply recommendation), so the assistant is now read-only: no action request is turned into a proposal.
- **Tests:** 93 tests that exercise Meta behaviour use `metaTest` (`lib/testing/meta-test.ts`), which skips them while Meta is off. **Default run (Meta off): 4,115 tests, 4,020 pass, 94 skipped, 1 fails** (the inherited "A CLEARED CAMPAIGN IS LAUNCHABLE"). **`NEXT_PUBLIC_META_ADS_ENABLED=true`: 4,115 tests, 4,113 pass, 1 skipped (the "switched off" test), 1 fails (the same inherited one)**, which shows the Meta code still works.
- **Not verified:** the assistant was not asked a question live; the worker was not started to read its queue list; the pages were not viewed in the admin.
- **Still present (inert):** the Meta models, repos, routes (404), UI components and the Meta rows already stored; `app/api/assistant/.../actions/[proposalId]` (nothing can create a proposal).

### Rename: AdsPilot → AutoAds AI (2026-12-17, user request)

- **Changed:** the display name "AdsPilot" became **"AutoAds AI"** in every user-visible string, comment and test fixture (235 files), and `shopify.app.toml` now has `name = "AutoAds AI"` (it was "AdsPilot App"). The landing page, privacy page, assistant prompt, banners, README, `.env.example`, `RELEASE.md` and the privacy draft use the new name.
- **Deliberately NOT changed:** `lib/db/db-name.ts` and its tests and `lib/dev/tunnel-url.test.ts` (the database-name denylist), every lowercase machine name (database `adpilot_shopify`, Redis prefix, Cloudinary prefix, npm package name, folder, `adpilot-app` in the admin URL, the `adpilot-app1.vercel.app` hosting domain), this file's earlier history, `PHASE*` reports and `claude2.md`.
- **Verified:** `typecheck` ✔, `lint` ✔, tests 4,115 / 4,020 pass / 94 skipped (Meta tests) / 1 fail (the inherited "A CLEARED CAMPAIGN IS LAUNCHABLE").
- **Not done (needs the user's go-ahead):** `shopify app deploy`, which is what updates the name in the Partner Dashboard and the admin sidebar, and the Vercel redeploy for the in-app text. Until then the admin still shows the old name.

### Landing page: real icon and App Store button (2026-12-17, user request)

- **Header:** the brand mark is now the real app icon (`public/autoads-ai-icon.png`, a 128px copy of `video/icon/autoads-ai-icon-1200.png`) instead of the drawn glyph.
- **"Already installed? Open AutoAds AI in your store":** the store-address field is replaced by one button to the Shopify App Store listing (default `https://apps.shopify.com/autoads-ai`; `APP_STORE_URL` overrides it if it is an `apps.shopify.com` link). Nothing asks for a store address any more, which also removes the App Store requirement 2.3.1 concern. `StoreEntryForm.tsx`, `lib/shopify/store-entry.ts` and their tests are kept but unused; `LANDING_STORE_ENTRY` no longer does anything.
- **Tests:** two stale tests updated (the store-entry page test now pins the listing link; the privacy test's expected default contact address now matches the one in `app/privacy/page.tsx`, `info@thefabcode.org`).
- **Verified:** `typecheck` ✔, `lint` ✔ (one `<img>` warning, allowed in the landing folder), landing and shopify tests 130/130, `build` ✔. **Not verified:** the page was not viewed in a browser, and the listing URL was not opened (it only resolves once the app is published).

### Shopify review feedback, 2026-12-18 (assessments 4021477 and 4021483)

- **2.1.1 (store read "Unfinished", Pages 1, Items 0):** read from the code, not reproduced (the reviewer's store is not ours). The crawl finishes; a development store's storefront is behind a password page, so it reads 1 page and 0 items, and the next step needs the merchant to say what the store sells, which the screen did not explain. New pure `lib/store/read-quality.ts` (+ 7 tests); `app/api/store/crawl/route.ts` returns `readQuality`; `StoreKnowledgePanel` shows an info banner for a thin read (naming the storefront password when Shopify's password page is recognised), says which step is waiting for the merchant, and no longer says "pages do not agree" for a thin read. No business rule, activation rule or stored data changed.
- **4.5.4 (test credentials):** not a code defect. Google's consent screen is in Testing, so reviewers need an approved test Google account and a Google Ads account the developer token can reach. Needs the user: test account + Test users entry + the details in Partner Dashboard → Testing instructions. Draft text and the "Submit fixes" wording are in `REVIEW_RESPONSE_2026-12-18.md` (placeholders only, no credentials).
- **Verified:** `typecheck` ✔, `lint` ✔ (0 errors; the one landing-page `<img>` warning), 123 tests in `lib/store` and `components/store` pass. **Not verified:** the banner in the admin; a read against a password-protected storefront; the Google test account.
- **Not done, needs approval:** suggesting the niche from the store's imported Shopify catalogue when the website read finds nothing (changes ported behaviour, Rule 3).
- Same day, unrelated to the review: the Products panel's stale "Reading your store's products" banner is cleared when a sync ends, and its Refresh button now shows a loading state and a "Checked …" time.

### Shopify review feedback, round 2, 2026-12-18 (product sync "This never started", worker not running)

- **Cause:** the reviewer's deployment had no worker consuming the queue, so a pressed "Sync products" was accepted and never claimed ("This never started", "0 of 0 synced", dashboard banner "background worker is not running"). The only worker had been a developer machine. **The real fix is infrastructure: the Render worker (`render.yaml`) must be deployed and kept running; code cannot replace it.** Launches, image generation, the token keeper and `shop/redact` still need it.
- **Code resilience added (a deliberate departure from the SaaS, where the sync only queued):** `POST /api/shopify/sync` reads the worker heartbeat; when the worker is not running (or Redis is not configured or not reachable) it runs the sync directly through `runShopifyProductSync` (extracted from the worker's handler: ONE implementation, same lock/walk/stored outcome), with `maxDuration = 300` and an inline lock TTL of 330 s instead of the worker's ~11 minutes. When a worker IS running, behaviour is unchanged (enqueue). The panel shows the stored outcome for a finished inline run (`completed: true`) instead of tracking a batch that has no job row. The dashboard banner no longer claims product syncs wait.
- **Not changed:** the automatic first import on install and the `products/*` webhook refresh still queue, so with no worker they wait until one starts (the merchant can press Sync). The inline path has no JobRun row, so it does not appear in job history.
- **Also:** BullMQ workers now have an `error` listener (`reportWorkerRedisError`): one throttled, code-only line per 30 s instead of a raw error with the Redis host name on every reconnect (found when `npm run worker` printed `getaddrinfo ENOTFOUND` floods).
- **Verified:** `typecheck` ✔, `lint` ✔ (0 errors), full `lib`/`components` run 4,084 tests, 3,989 pass, 94 skipped (Meta), 1 fails (the inherited "A CLEARED CAMPAIGN IS LAUNCHABLE"). 5 new tests in `lib/shopify/sync-fallback.test.ts` (static source checks, not a live run).
- **Not verified:** the inline sync against a real store with no worker; the production Vercel function limit for 300 s on this plan; whether the Render worker is deployed.

### Three failed `shopify.product_refresh` jobs (2026-12-18, `jobs:status`)

- **Cause (read-only inspection of Redis and `adpilot_shopify`; ids and codes only):** 4 failed jobs, all `failed:not_authorized` on the first attempt (no retry, by design). Three were webhook refreshes for one Shopify app-review store whose token was refused by the Admin API at 10:37–10:42 UTC (`lastErrorCode invalid_grant`); that review store now answers "Store unavailable" (404), i.e. Shopify deleted it after the review. The fourth was a refresh for a workspace already erased by `shop/redact` (`workspace_gone`). Expected behaviour: a terminal, non-retried failure for a store that no longer exists. Failed jobs already expire after 7 days (`FAILED_JOB_RETENTION`).
- **One real bug found while tracing it, fixed:** `needsTokenExchange` re-exchanged only for `lastErrorCode === "unauthenticated"`, but an Admin API 401/404 is recorded as `invalid_grant`, so a live store whose token was refused stayed broken when the merchant reopened the app. `invalid_grant` now also triggers the exchange (which clears the error, so it cannot repeat per open). Test added in `lib/db/tenant-core.test.ts`.
- **Verified:** `typecheck` ✔, `lint` ✔, `tenant-core.test.ts` 26/26. **Not verified:** a live revoked-token recovery. Nothing was deleted from Redis or Mongo.

### Five failed `shopify.product_refresh` jobs, and a merchant-facing reason (2026-12-18)

- **Cause (read-only inspection of Redis and `adpilot_shopify`; ids and codes only):** the queue held 5 failed jobs, all `trigger=webhook`, for two workspaces that no longer exist (erased by `shop/redact`). Four were `failed:not_authorized` (the review stores' tokens were refused and Shopify then deleted the stores). The fifth, at 11:44 UTC, was `failed:platform`: a retryable error (a network failure) that outlived its 3 attempts. That fits a deleted store's host no longer answering; the job-run rows were erased with the workspaces, so the exact code could not be read back. Expected behaviour, not a defect in the refresh itself; failed jobs expire after 7 days.
- **Change (a departure from the SaaS, which kept the reason only in the queue):** a product refresh that cannot be applied now records OUR sentence on the connection (`lastRefreshErrorCode/Message/At`), and `Settings → Products` shows a warning "A recent product change was not picked up" with the reason and "Press Sync products". It clears when a later refresh works or a complete sync finishes. Bookkeeping failures never change the job's outcome. No Shopify text is stored.
- **Verified:** `typecheck` ✔, `lint` ✔ (0 errors), 482 tests in `lib/queue`, `lib/db`, `lib/shopify` pass, including 3 new static tests (`lib/shopify/refresh-problem.test.ts`). **Not verified:** the banner in the admin; a live failed refresh. Nothing was deleted from Redis or Mongo; the 5 failed entries remain until they expire.
