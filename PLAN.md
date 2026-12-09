# PLAN.md: converting `adpilot-saas` into an embedded public Shopify App Store app (each installation serves only its own store)

Rules live in `CLAUDE.md`. This file covers what we build and in what order. **Each phase
starts only after the user approves it.** At the end of each phase I report what was built,
what was checked, and what was not checked, and then I stop.

---

## 1. Decisions (answered by the user on 2026-12-04; see `claude2.md`)

| # | Answer |
|---|---|
| Q1 Distribution | **Public Shopify App Store app.** Every installation gets its own isolated Workspace |
| Q2 Framework | **Keep Next.js 16** (S1). Move to React Router only if a genuine requirement forces it. Phase 0a found none |
| Q3 S1–S14 | **Approved** with clarifications. **S4, S5 and S7 were revised** after Phase 0 research. **S12 confirmed** by the Phase 0b live run |
| Q4 UI exceptions | **None.** Strict Polaris, with replacements listed in `CLAUDE.md` §9. **Image cropping: option A (Cloudinary), chosen 2026-12-04** |
| Q5 Hosting | Vercel (app + API) · Render Background Worker (BullMQ) · production Redis · MongoDB · Cloudinary. Costs are reported before deployment (`PHASE0_REPORT.md` §10) |
| Q6 Credentials | Reuse service credentials where compatible. **Never copy SaaS data or app secrets.** The inventory and the list of what is missing are in `PHASE0_REPORT.md` §8 |

**Still open, needed from you:**

1. Run `shopify app config link` (and preferably create a new app called "AdPilot").
2. Tell me the development store name.
3. Provide a stable tunnel domain.
4. ~~Choose image-crop option~~ Done: option A (Cloudinary), 2026-12-04.
5. Start the Google OAuth verification, the Google Ads API access level application and the
   Meta App Review **early**. They have long lead times and block the public launch.

---

## 2. What changes, what is dropped, what is kept

### Dropped (SaaS-only)

- **Marketing:** the marketing homepage (`app/page.tsx`, `components/pages/Home/*`), plus
  `components/marketing/*`, which nothing imports.
- **Login and accounts:** NextAuth, login, register, forgot/reset password,
  `lib/auth/*`, `types/next-auth.d.ts`, `app/(auth)/**` and `app/api/auth/**`.
  - Also the `User` and `PasswordResetToken` models and their repos.
  - Also Resend email (`lib/email/*`).
- **Teams:** invites and members, i.e. `lib/team/*`, `WorkspaceMember`/`WorkspaceInvite`,
  `api/invites`, `api/workspaces/[id]/team/**`, `TeamPanel` and `InviteAcceptButton`.
- **Multiple businesses:** the businesses list (`/dashboard`), `workspaces/new`, both
  `WorkspaceSwitcher`s, `UserMenu`, `SignOutButton`, `lib/workspace/accessible.ts`,
  `create-once.ts`, workspace create and delete, and the business switching inside QuickJump.
- **Connecting Shopify by hand:** the Shopify "connect your store" OAuth, i.e.
  `connections/shopify/{start,disconnect}`, `api/oauth/shopify/callback`,
  `ShopifyConnectionPanel`'s domain input, and `buildShopifyAuthUrl`/`exchangeCodeForToken`.
- **Styling:** the theme toggle, `Logo`, Tailwind, `globals.css`, lucide-react and
  framer-motion.

### Replaced

| SaaS | Shopify app |
|---|---|
| `currentUserId()` + `assertWorkspaceAccess(userId, urlId)` | `requireShopSession(request)` → `{ shop, workspaceId, staffUserId }` via the session token |
| `Workspace.ownerId`, `websiteUrl` (editable) | `Workspace.shopDomain` (unique), `primaryDomainUrl` (from Shopify), `installedAt`, `uninstalledAt` |
| Shopify connect / disconnect | Managed install + token exchange. `app/uninstalled` webhook |
| Workspace delete + 7-day soft delete + `workspace.hard_delete` cron | `app/uninstalled` (credentials destroyed) → `shop/redact` (full cascade) |
| `proxy.ts` `auth()` gate + `/login` redirect | `proxy.ts` sets the per-shop CSP. Routes verify the session token themselves |
| Sidebar `AppShell` | App Bridge `s-app-nav` + `s-page` title bar |
| Custom UI kit (`components/ui/*`) | Polaris web components (mapping in §5) |
| `ToastProvider` | `shopify.toast.show`. A small `track()` poller is kept for background jobs |
| `useUnsavedChangesWarning` | App Bridge contextual save bar (`ui-save-bar` / `data-save-bar`) |
| Google/Meta OAuth: `window.location = authUrl`, callback needs a cookie session | `open(authUrl, "_top")`. Callback trusts the signed state + nonce (S7), then redirects back into the admin |
| Product picker (custom list) | Same list in Polaris. The App Bridge Resource Picker is optional |
| `*ByUserId` = SaaS user id | Shopify staff `sub` (optional string) |
| `enqueuedByUserId` still owns the workspace (job guard) | The workspace is still installed (`uninstalledAt == null`) |

### Kept and ported with minimal change

- **Every domain module under `lib/`**, with its tests: `google-ads`, `google-merchant`,
  `meta-ads`, `keywords`, `copy`, `creative`, `images`, `crawl`, `store`, `campaigns`, `ai`,
  `assistant`, `queue`, `storage`, `crypto`, `db` (guard, serialize, cascade, repos), `oauth`,
  `security`, `domain`, `ui`, `launch-progress`, and `shopify` (api, credentials, products,
  sync, ad-subject, shop-domain, error-details, scopes).
- **All Google and Meta API routes**, with paths flattened from `/api/workspaces/[id]/x` to
  `/api/x`.
- **All feature pages**, rebuilt in Polaris.

---

## 3. Phases

Each phase ends with typecheck, lint and tests green, plus a changelog entry. "Verified live"
only means what was actually run in the development store.

### Phase 0a: Research and static verification ✅ done 2026-12-04

The report is `PHASE0_REPORT.md`. It covers architecture, dependencies, the auth flow,
hosting and costs, the database, scopes, security, the credential inventory and unresolved
items.

### Phase 0b: Live proof in a development store ✅ done 2026-12-04 (results: `CLAUDE.md` changelog)

A throw-away `_spike/` folder, deleted afterwards. Goal: prove the things that could force a
different design, **before** porting anything. The full list of six items is in
`PHASE0_REPORT.md` §9:

1. **Load the app inside the admin.** A bare Next.js 16 app is served through
   `shopify app dev` and loads embedded in a development store's admin, with App Bridge and
   Polaris scripts in `<head>`.
2. **Server-side session check (S12).**
   - On first load, a server component reads `id_token` from `searchParams` and verifies it.
   - After a client-side navigation (`<Link>` / `router.push`), check whether the RSC request
     carries `Authorization: Bearer`, or what else carries the session.
   - The answer decides whether pages stay server components or become client components.
3. **Expiring offline token.** Token exchange with `expiring=1` returns access + refresh
   tokens. A refresh returns a new refresh token. A `shop` query succeeds.
4. **Webhooks.** `app/uninstalled` and a compliance webhook pass the raw-body HMAC check, and
   a tampered HMAC gets 401.
5. **Return from top-level OAuth.** A top-level window opened from the iframe returns into
   the embedded app.

**Deliverable:** a short written report, recorded in the CLAUDE.md changelog. S12 becomes
confirmed or changed. **Spike code is not carried forward as-is.**

### Phase 1: Scaffold ✅ done 2026-12-04 (results: `CLAUDE.md` changelog)

- **Project files:** `package.json` (Next 16.2.x, React 19.2, mongoose 8, bullmq 6, ioredis 6,
  zod 4, `@shopify/shopify-api`, `@shopify/app-bridge-react`, `@shopify/app-bridge-types`,
  `@shopify/polaris-types`, jiti, TypeScript 5, ESLint 9), `tsconfig.json`, `next.config.ts`
  (with `turbopack.root` pinned, D17), `shopify.app.toml`, `.env.example`, `.gitignore`
  (including `*.key`, `*.pem`, `keys/`), `AGENTS.md` and `README.md`.
- **Lint rules:**
  - the tenancy rule, ported;
  - the **Polaris-only rule**: banned imports (Tailwind, lucide, framer-motion,
    `@shopify/polaris`, clsx), plus no `className`/`style` props and no `<svg>`/`<canvas>`
    in `app/**` and `components/**`. There is no allow-list.
- **Database guard:** `lib/db/db-name.ts` with the new name `adpilot_shopify` and the denylist
  including `adpilot_saas`, plus its tests. Also `scripts/_bootstrap`, `verify-db-name`,
  `check-env`.
- **Layout:** the root `app/layout.tsx` with the App Bridge and Polaris CDN scripts.
- **Checks:** typecheck, lint, tests and build pass. `db:verify` resolves `adpilot_shopify`.
  No database write.

### Phase 2: Shopify auth and the tenant core ✅ done 2026-12-04 (results: `CLAUDE.md` changelog)

- **Session and install:**
  - `lib/shopify-auth/`: `verifySessionToken`, `requireShopSession` (turns an invalid or
    expired ID token into 401 + the retry header), `exchangeToken` (offline,
    **`expiring=1`**), `refreshOfflineToken` (per-shop lock; stores the new refresh token;
    terminal 401 → `needs_reauth`), `ensureInstalled(shop)` (an upsert of Workspace + ShopifyConnection, then a
    `shop` query that fills `primaryDomainUrl`, `name`, `currencyCode`), and
    `verifyWebhookHmac`. Each comes with tests.
  - `lib/workspace/access.ts` rewritten around the shop (helper names kept).
  - `lib/ui/workspace-view.ts` adapted.
- **Models and repos:**
  - Port `lib/crypto/envelope.ts`, `lib/db/{mongo,serialize,update,verify-write,cascade}.ts`,
    and the models and repos for `Workspace` (changed: `shopDomain` unique, no `ownerId`),
    `ShopifyConnection` (changed: token from token exchange), `AuditLog` (new audit actions:
    install, uninstall, webhook), `OAuthFlowState` (binds shop + staff `sub`, drops the
    `shopify` flow), `JobRun` and `WorkspaceUsage`.
  - Make every `*ByUserId` field an optional string (S6).
- **Webhooks:** `app/uninstalled`, `customers/data_request`, `customers/redact`,
  `shop/redact`, `app/scopes_update`.
  - The compliance topics are declared in `shopify.app.toml`.
  - An invalid HMAC gets 401.
  - Payloads are never stored.
  - `shop/redact` runs the full cascade, including audit rows, and leaves a non-identifying
    receipt (S5).
- **Proxy:** `proxy.ts` with the per-shop CSP and its public paths.
- **Entry pages:** `app/page.tsx` as the entry point, plus an empty `/app` Polaris page that
  shows the shop name.
- **Database:** `npm run db:sync-indexes` against `adpilot_shopify`. This is the first
  database write, and it happens **only with approval**.
- **Live check:** install on the development store, open the app, and see the shop name.
  Uninstall, and confirm the webhook marks the workspace and destroys the token.

### Phase 3: Port the domain layer (no UI) ✅ done 2026-12-04 (results: `CLAUDE.md` changelog, test triage: `PHASE3_TESTS.md`)

- Copy `lib/**` modules area by area together with their tests:
  1. domain, security, oauth;
  2. google-ads, google-merchant;
  3. meta-ads;
  4. keywords, copy, creative, images, storage, crawl, store, campaigns;
  5. ai, assistant;
  6. ui helpers.
- Port all remaining models and repos.
- **Adaptations only:**
  - change user ids to staff ids;
  - take `workspaceWebsiteUrl` from `primaryDomainUrl`;
  - switch the storage prefix to `adpilot-shopify/`;
  - remove the team, workspace-switch and auth references;
  - in `setup-progress` and `connection-problems`, treat Shopify as always connected.
- **Bump the Shopify API version** to a currently supported one (verified against Shopify
  docs at the time).
- **Check:** the same tests pass here as in the SaaS, minus the deleted modules. List every
  test that was dropped and the reason.

### Phase 4: Queue, worker, cron — ✅ done 2026-12-04 (see `CLAUDE.md` §12)

- Port `lib/queue/**` and `scripts/worker.ts` with the prefix `adpilot_shopify`.
  (Phase 3 already ported the pure queue library modules the domain layer imports:
  `rate-limit(-redis)`, `payload`, `retention`, `worker-health`, `redis`, plus Phase 2's
  `job-types`, `cost`, `claims`, `keys`. Still to port: worker, handlers, enqueue, queues,
  guard, execute, fan-out, retry, cron-auth, and their tests.)
- Change `guard.ts` to check that the store is installed instead of checking ownership.
- **Job types:** `campaign.launch`, `meta_campaign.launch`, `creative.generate`,
  `shopify.product_sync`, `retention.sweep` and `connection.verify` are kept.
  `workspace.hard_delete` becomes the `shop/redact` cascade job.
- **Cron:** `app/api/cron/retention` and `vercel.json`.
  - Drop the reset-token purge.
  - Add the **deletion backstop**: cascade any shop uninstalled more than 25 days ago.
  - Add the **refresh-token keeper**: refresh tokens that expire within 14 days.
- **Production readiness:**
  - graceful SIGTERM drain;
  - stalled-job detection;
  - the Redis heartbeat with its in-app "worker not running" banner;
  - an operator `npm run jobs:status` script;
  - Render deploy config (`render.yaml`, background worker, Standard plan) and log alerts.
- **Live check:** the worker starts, registers its queues and shuts down cleanly against
  local Redis.

### Phase 5: Store catalogue and store knowledge — ✅ built 2026-12-04; live check partly done (see `CLAUDE.md` §12)

- **Product sync:**
  - The `shopify.product_sync` job is enqueued automatically on first install (in the SaaS
    the user had to press Sync).
  - A manual "Re-sync" button lives in Settings.
  - `products/*` webhooks update single rows (S10).
- **Store knowledge:**
  - The Firecrawl crawl, niche, seeds and activate routes are ported.
  - The URL is fixed to `primaryDomainUrl` (S8).
  - `StoreKnowledgePanel` is rebuilt in Polaris.
- **Live check:** products appear after install. Edit a product in the admin and the change
  shows up in the app. Run the crawl.
- **Status (2026-12-04):**
  - **Done live:**
    - the install-time import and a manual sync ran on the dev store;
    - after the sync-lock fix, the full 372-product catalogue synced;
    - a single-product refresh ran against the real Admin API.
  - **Still to do live (needs the merchant in the admin):**
    - edit a product and see it change in the app (`products/*` webhook delivery);
    - run the store crawl from `/app/settings` (spends Firecrawl and Anthropic credits).

### Phase 6: App shell and core pages (Polaris) — ✅ closed 2026-12-07 (see `CLAUDE.md` §12)

- **Status:** Google connect + picker + verify done live; Meta connect done live. **Meta save not yet verified**
  (the test Facebook account has no Page) — to be verified at the start of Phase 8. Searchable select and
  empty state moved to Phase 7.

- **Shell and navigation:**
  - `app/app/layout.tsx` with `s-app-nav`: Dashboard, Campaigns, Optimization, Reports,
    Getting started, Settings, Assistant.
  - Title-bar primary action "Create campaign".
- **Shared Polaris pieces:** `components/polaris/` holds Steps-as-setup-guide, the stat tile,
  a searchable select (`s-popover` + `s-search-field` + `s-choice-list`), an empty state, and
  a friendly-error banner with "What to do".
- **Pages:** the Dashboard (the workspace home), the Setup page and Settings.
- **Settings contents:**
  - the Google connection panel and account picker, plus the Merchant Center picker;
  - the Meta connection panel and account / Page / Pixel picker;
  - store knowledge;
  - the store info section (read-only);
  - the uninstall warning about live campaigns (S5).
- **OAuth:** the Google and Meta OAuth start, the top-level callback and the return into the
  admin (S7).
- **Live check:** connect Google and Meta from inside the admin and pick accounts.

### Phase 7: Google Ads flows (Polaris) — ✅ built 2026-12-07; live check pending (see `CLAUDE.md` §12)

- **Wizard:** the create-campaign wizard (platform → type/objective → setup, with
  disabled-reason cards).
- **Build steps:**
  - Pipeline overview: the Keywords step (planner CSV via `s-drop-zone`, manual entry +
    DataForSEO, store pool, batched analysis with progress and cancel, ad groups, negatives,
    budget check).
  - Ad Copy: campaign-level and per-ad-group copy, assets, policy review and fix, negatives.
  - Images: Local and YouTube. The crop uses **option A (Cloudinary crop, `s-select` focus, `s-image` preview)**
    (`PHASE0_REPORT.md` §11). There is no canvas.
  - Review, launch (validate → enqueue → progress), launch fix and relaunch.
- **Campaign list:** the Campaigns page (in-progress builds, launched, removed, existing
  campaigns).
- **Per-campaign pages:**
  - Stats (metrics cards + a daily `s-table` in place of charts, keyword breakdown,
    analysis, optimizer), plus control and reconcile.
  - The existing-campaign page (report, controls, structure, keywords, negatives, RSA copy).
- **Other pages:** Recommendations and Reports.
- **Live check:** build and validate a Search campaign on a test Google Ads account. Launch
  (paused) only if you approve it.

### Phase 8: Meta flows (Polaris) — ✅ built 2026-12-09; live check pending (see `CLAUDE.md` §12)

- **Build steps:**
  - Campaign → Ad set (audience, placements, schedule, AI suggest) → Ad (subject, format,
    carousel cards, copy, AI variants, image) → Ad images (3 ratios: generate, upload,
    product photo, bulk) → Review (policy review and fix) → Preview (a Polaris layout of the ad) + the launch review
    modal → launch status.
- **Per-campaign:** the Meta campaign stats page (refresh, analysis, recommendations,
  pause/resume, budget, relaunch).
- **Existing campaigns:** Meta targeting, plus ad-set pause.
- **Live check:** validate-only against a test ad account. Launch (paused) only if you
  approve it.

### Phase 9: AI assistant — ✅ built 2026-12-09; live check pending (see `CLAUDE.md` §12)

- A dedicated `/app/assistant` Polaris page: the conversation list, a streaming answer
  (NDJSON over `fetch` with the session token), proposal cards with Confirm/Cancel, and
  follow-ups.
- The "Ask the assistant" buttons elsewhere open it with context (campaign, page).
- The page snapshot (`capture-page`) needs a design decision. A separate assistant page
  cannot read another page's DOM, so the page sends a snapshot when it opens the assistant.
- **Live check:** ask grounded questions, and confirm one Meta budget proposal (if approved).

### Phase 10: Parity sign-off and release preparation — 🟡 started 2026-12-09 (see `RELEASE.md`)

- Walk the whole parity checklist (§6) in the development store, side by side with the SaaS.
- Run the `shopify-app-store-review` skill as a pre-submission check.
- **App Store submission package:**
  - privacy policy URL, covering: no customer/order data stored, Google/Meta tokens
    encrypted, deletion within 30 days of uninstall, backup retention;
  - support email and URL, plus an emergency developer contact;
  - reviewer instructions;
  - **test credentials with full access**: a Google Ads test account and a Meta test ad
    account;
  - an English screencast of install → connect → build → validate;
  - screenshots and listing text that follow the listing rules (no stats, testimonials or
    URLs).
- **External approvals that must have cleared:**
  - Google OAuth verification (V2);
  - Google Ads API access level (V1);
  - Meta App Review + Business Verification (V8).
- **Deployment:**
  - report the infrastructure costs for your approval first;
  - `shopify app deploy` (TOML config + webhooks);
  - the Vercel deploy (Pro);
  - the Render worker deploy;
  - production Redis (`noeviction`, persistence) and MongoDB (M10, backups ≤30 days);
  - the production `db:sync-indexes`.
- **Never claim App Store compliance** until each item has actually been implemented and
  tested.
- Final README.

---

## 4. Server-side loading vs client loading (decided in Phase 0)

| If the spike shows… | Then |
|---|---|
| The session token reaches RSC navigations (via App Bridge's patched `fetch` adding the `Authorization` header) | Pages stay **server components** calling repos directly, as in the SaaS (D24). Page code ports almost unchanged |
| It does not | Each page becomes a thin client component that loads data from the existing `GET` API routes. The repos and routes are unchanged; only page shells differ. Phases 6–9 take about 30 % more work |

---

## 5. UI mapping (SaaS component → Polaris)

| SaaS | Polaris / App Bridge |
|---|---|
| `Button` / `ButtonLink` / `Spinner` | `s-button` (`variant`, `tone="critical"`, `loading`, `href`, `disabled`), `s-spinner` |
| `Card` + header/body/footer | `s-section heading=…` / `s-box`. Danger/warning tones become an `s-banner` inside |
| `Modal` (17 uses incl. launch reviews) | `s-modal` (heading, primary/secondary actions). App Bridge max modal for the long reviews if needed |
| `Field`, `TextInput`, `TextArea`, `Select`, `Toggle`, `CharCount` | `s-text-field` / `s-number-field` / `s-money-field` / `s-url-field`, `s-text-area` (`maxLength` counter), `s-select`, `s-switch` / `s-checkbox` |
| `Combobox` (market picker etc.) | `s-button` + `s-popover` + `s-search-field` + `s-choice-list` |
| `Steps` / `FlowProgress` / `ProgressBar` / `MetaFlowSteps` | Setup-guide pattern: `s-section` with `s-icon` + `s-link` + `s-badge` rows. "Step 3 of 6" as `s-text` |
| `Badge` / `Eyebrow` | `s-badge` (tone) / `s-text` (subdued) |
| `Alert` + `AlertExtras` | `s-banner` (tone, actions) + "What to do" link + Ask-assistant button |
| `ToastProvider` / `track` | `shopify.toast.show`. `track` kept as a hook |
| `InfoTip` (glossary) | `s-button icon="info"` + `s-popover` (click/keyboard), or `s-tooltip` |
| `PageHeader` / `SectionHeader` | `s-page heading` + breadcrumb / primary / secondary action slots; `s-heading` |
| `EmptyState` | Empty-state composition: `s-section` + `s-image` + `s-heading` + `s-paragraph` + `s-button` |
| `Skeleton` / `PageSkeleton` | `s-spinner`, `shopify.loading()` |
| `Stat` / `SummaryTile` | `s-grid` of `s-box` with `s-text` + `s-heading` ("—" + reason when unset, never 0) |
| `ScrollArea` + raw `<table>` | `s-table` (+ `s-table-header-row`, `s-table-row`, `s-table-cell`) |
| `<details>` | `s-details` / `s-summary` (otherwise `s-button` toggling an `s-box`) |
| `type=file` inputs | `s-drop-zone` |
| `useUnsavedChangesWarning` | App Bridge save bar |
| `icons.tsx` / lucide | `s-icon type=…`. Google/Meta platform marks as small `s-image` assets |
| `QuickJump` (⌘K) | Kept: `s-modal` + `s-search-field` (pages + campaigns). Only the business switching is removed |
| `PerformanceCharts` (SVG) | Metrics-card composition plus a daily `s-table` ("—" for missing days) |
| Ad mockups | `s-box` + `s-image` + `s-text` + `s-badge` |
| `ImageCropper` (canvas) | Option A: Cloudinary crops server-side; focus via `s-select`, approval via `s-image` preview |
| `AssistantDrawer` | `/app/assistant` Polaris page |
| `theme.tsx`, `Logo`, `globals.css` | Removed |

---

## 6. Parity checklist: the definition of done

Every line is checked in the development store and marked ✅ / ❌ / n/a, with a note.

**Install and shell**

- [ ] Install from the development store opens the app embedded, with no login screen.
- [ ] The nav menu works and the title bar shows the right page.
- [ ] The shop name, domain and currency are shown read-only.
- [ ] Uninstall destroys credentials.
- [ ] Reinstall works and asks for Google and Meta to be reconnected.
- [ ] `shop/redact` removes all data.

**Connections**

- [ ] Google connect (top-level OAuth) works, and so do the account picker, verify and
      disconnect, with the live-campaign warning.
- [ ] Merchant Center: detection, picking a detected account, and manual entry.
- [ ] Meta connect works, and so do the ad account / Page / Pixel load, the compatibility
      check, select, verify and disconnect.

**Store**

- [ ] Products are synced automatically on install, kept fresh by webhooks, and can be
      re-synced by hand.
- [ ] Store knowledge works: crawl → niche → seeds → activate, and recrawl.

**Google campaign build**

- [ ] The create wizard offers Search, Shopping and PMax with live availability gating.
- [ ] Objectives App, Local and YouTube work under Search.
- [ ] Keywords: CSV import, manual + DataForSEO, store pool, analysis batches with progress
      and cancel, selection, match types, ad groups, budget check.
- [ ] Negatives: generation, and the self-block firewall.
- [ ] Ad copy: campaign-level and per-ad-group, generate, edit, the policy review fan-out,
      fix suggest / apply.
- [ ] Assets: sitelinks, callouts and snippets (generate, add, approve, delete).
- [ ] Images for Local and YouTube: upload, AI or product photo, then the crop.
- [ ] Review → validate with Google → launch (paused) → progress → fix → relaunch.

**Google campaigns after launch**

- [ ] The Campaigns list: in progress, launched, removed, existing.
- [ ] Stats: sync, charts, keyword breakdown, analysis, optimizer (no auto-pause).
- [ ] Control (pause, resume, budget ×1.5 cap) and reconcile.
- [ ] Existing Google campaigns: report, controls, structure, keywords, negatives, RSA copy.

**Meta**

- [ ] Meta build: campaign, ad set (incl. AI suggest), ad (subject, single/carousel, AI
      variants, image), ad images (3 ratios, generate / upload / product photo / bulk),
      policy review + fix, preview, launch review, launch + status.
- [ ] Meta stats: refresh, analysis, recommendations (apply / approve / dismiss),
      pause/resume, budget, relaunch.
- [ ] Existing Meta campaigns: controls, ad-set pause, targeting edit.

**Elsewhere**

- [ ] Recommendations page and Reports page.
- [ ] Assistant: conversations, streaming grounded answers, page context, Meta action
      proposals with confirm, 13-month retention.

**Platform behaviour**

- [ ] Rate limits and cost ceilings enforced per installation.
- [ ] Worker health is shown when the worker is down.
- [ ] Retention cron.
- [ ] Every page passes the Polaris-only lint, with exceptions only from the approved
      register.

---

## 7. Risks

| Risk | Mitigation |
|---|---|
| Session token does not reach Next.js server components | Phase 0 spike first. Client-loading fallback (§4) |
| App Bridge script ordering with Next's `<head>` handling | Plain `<script>` as the first child of `<head>` in the root layout; verified in the spike |
| Google/Meta reject the new redirect URIs or block the iframe | Top-level OAuth (S7). Redirect URIs registered for this app's domain |
| No UI is shown when the app is uninstalled, so the "live campaigns keep spending" warning cannot be shown at that moment | Warning shown permanently in Settings, and before any disconnect (S5) |
| Large UI rewrite (179 TSX files, about 60 % client) | Port logic files verbatim and change only the JSX. One flow per phase, each verified in the store |
| Polaris lacks charts, cropper, ad mockups, chat | Polaris-only replacements (`CLAUDE.md` §9). Cropping: option A (Cloudinary) |
| Expiring offline tokens / refresh races | Per-shop refresh lock, newest refresh token stored, daily keeper cron (S4) |
| Google/Meta approvals (V1, V2, V8) take weeks | Apply early. Until they clear, only test users can connect |
| Dev tunnel URL changes break Google/Meta redirect URIs | Use a stable tunnel domain (ngrok static / Cloudflare named tunnel) |
| 30-day deletion deadline | `shop/redact` cascade plus the 25-day backstop cron (S5) |
| Worker hosting outside Vercel | Q5 |
| Inherited known gaps (PMax asset group, seedPool writer, conversion gate) | Carried as documented gaps; fixed only by separate approval |
