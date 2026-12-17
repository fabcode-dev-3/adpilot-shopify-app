# RELEASE.md — Phase 10: parity sign-off and release preparation

Status date: **2026-12-09**. Nothing here has been deployed, purchased or submitted. Every claim below says what was
actually run. **Nothing in this file is a claim of App Store compliance**: the pre-submission check is a local, partial
check (see §1), and Shopify reviews the rest at submission.

---

## 1. App Store pre-submission check (run 2026-12-09)

Method: the Shopify `shopify-app-store-review` check, using Shopify's live requirements list (fetched with
`shopify doc fetch`). It covers only requirements that can be judged from a local codebase.

**Applicable groups:** 1.1 Policy (13 requirements), 1.2 Billing (3), 2.2 APIs and tools (5), 2.3 Installation (4),
3.1 Data security (1), 3.2 Scopes (5) = **31**. **Section 5 (category-specific) skipped entirely:** no
`shopify.extension.toml` exists (no theme, payment, checkout, post-purchase or sales-channel extension), and groups 5.3,
5.5, 5.9 and 5.10 are opt-in.

| Result | Count |
|---|---|
| ✅ Likely passing | 27 |
| ❌ Likely failing | 0 |
| ⚠️ Needs review | 4 |

### The four to resolve before submitting

| # | Requirement | Why it is open | What to do |
|---|---|---|---|
| 1.1.1 | Session tokens, no reliance on third-party cookies / local storage | Auth is session tokens only (App Bridge CDN script first in `<head>`, `Authorization: Bearer` on `fetch`, token exchange). The Google/Meta consent flow uses a **first-party** cookie set at the top level. But a few **non-auth** conveniences use `sessionStorage` / `localStorage` (assistant hand-off, assistant "page toggle", in-flight batch markers), each in `try/catch`. Cannot confirm from code that the app behaves in Chrome incognito. | Open the app in an **incognito** window and click through the main pages, a build step and the assistant. |
| 1.2.1 | Shopify billing for any app charge | There is **no billing code**. That is correct only if the app is genuinely free (S14: no paid plan at launch). Charging merchants anywhere else (a website, an invoice) while listing it as free is not allowed. | Confirm: free at launch, or tell me and billing (Shopify App Pricing) becomes part of Phase 10. Ad spend is billed by Google and Meta, not by us. 1.2.2 / 1.2.3 apply only if there are charges. |
| 2.3.3 | Redirect to the app UI after install | `shopify.app.toml` still has the **template placeholders** `application_url = "https://shopify.dev/apps/default-app-home"` and `redirect_urls`. The Shopify CLI rewrites them during `shopify app dev`; production needs the real Vercel URL. | Set at deploy time (§5). |
| 3.1.1 | Valid TLS certificate | Not deployed yet; nothing to inspect. The app has no HTTP fallback. | Verify on the production URL after deploy. |

**Passing, with the evidence:** session-token auth and App Bridge CDN (latest) · only Admin **GraphQL** (`lib/shopify/api.ts`;
the one `/admin/oauth/...` call is the token exchange) · scopes are **`read_products` only** (so all five scope-justification
requirements pass) · **managed installation**, no shop-domain input anywhere, reinstall reactivates the same workspace
(verified live in Phase 2) · the three mandatory compliance webhooks are declared in `shopify.app.toml` · no checkout,
payment, theme, POS, marketplace, lending or agency-referral code · no fabricated data (the AI copy layer is grounded and
blocks invented claims) · the store crawl reads only the shop's own storefront (S8) · no admin extensions, no Max modal.

**Side effect to know about:** running `shopify doc fetch` made the Shopify CLI update itself to version 5.2.3. Run
`shopify app dev` once and confirm it still starts as before.

---

## 2. Parity checklist (PLAN.md §6): what has actually been run

Legend: ✅ run live in the dev store · 🧪 tested by automated tests only · ⬜ not verified.
(4,053 automated tests: 4,052 pass; the one failure is the inherited SaaS contradiction in §6.)

**Install and shell**
- ✅ Install opens embedded, no login screen · ✅ nav and title bar · ✅ shop name, domain, currency read-only
- ✅ Uninstall destroys credentials (Shopify's own `app/uninstalled` delivery) · ✅ reinstall reactivates the same workspace
- ⬜ The "reconnect Google and Meta after reinstall" prompt · ⬜ Shopify's real `shop/redact` delivery (48 h after an uninstall) — 🧪 the cascade and the receipt are tested

**Connections**
- ✅ Google connect, account picker, check connection · ⬜ Google disconnect · ⬜ Merchant Center (skipped; no feed linked)
- ✅ Meta connect (all 5 permissions granted), ad-account list, disconnect with the live-campaign warning
- ⬜ Meta **Page / Pixel pick and Save selection** (the test Facebook account has no Page) · ⬜ Meta compatibility check

**Store**
- ✅ Product sync (372 products, 121 available for ads), manual re-sync · ⬜ `products/*` webhook delivery after an admin edit
- ✅ Store information read from the storefront (shows Live) · ⬜ niche, seeds and activate steps checked individually

**Google campaign build** (partly live)
- ✅ Wizard, Search build, keywords and ad copy reached "Google accepted this in a validation pass" · ✅ launch blocked until each ad group's policy review is done
- ✅ Policy review completed and ✅ paused Search launch ("Plus Test 123"; user-confirmed 2026-12-15: paused, budget, ad groups, keywords and ads match in the Google Ads UI) · ⬜ Relaunch / Fix · ⬜ Shopping, Performance Max · ⬜ Local and YouTube **images and crop** (Cloudinary never run) · ⬜ Local needs a Business Profile linked
- The dashboard showed two launched campaigns (YouTube, App promotion, created paused). Where they came from has not been confirmed.

**After launch** — ✅ Refresh status and Refresh from Google (user-confirmed 2026-12-15) · ⬜ optimizer, pause/resume, budget change, reconcile · ⬜ existing campaigns · ⬜ Recommendations · ⬜ Reports

**Meta** — ⬜ the whole build → launch → stats path (built in Phase 8; blocked on a Facebook Page and a Meta reconnect)

**Assistant** — ⬜ never asked a question: the streaming answer, Enter-to-send, the hand-off from the warning/title-bar buttons, confirming a proposal

**Platform behaviour** — ✅ background worker runs, jobs complete, worker-health banner (Phase 4/5) · 🧪 rate limits and cost ceilings · ⬜ retention cron (never invoked; needs `CRON_SECRET` in production) · ✅ Polaris-only lint passes on every page

**Definition of done (PLAN §6):** every line walked in the dev store. **Today most of the Google, Meta and assistant lines are ⬜.**
That walk is the largest remaining piece of Phase 10 and needs you in the admin.

---

## 3. External approvals (long lead; none started as far as this project knows)

| Approval | Why | What it needs from you |
|---|---|---|
| **Google OAuth app verification** (V2) | Until verified, only test users can connect Google (that was the "Access blocked" error). Required for public launch. | Privacy policy URL, homepage, **verified domain**, app logo, justification for the `adwords` (and `content`, if Merchant Center is offered) scopes, **demo video** of the consent flow and use. The OAuth client lives in the shared Cloud project "Ads SaaS": **decide whether the Shopify app gets its own Google Cloud project** (cleaner verification; but the Ads API developer token and access level are tied to the project). |
| **Google Ads API access level** (V1) | Test/Explorer levels cap operations and may not work on real merchants' accounts. | Apply for **Basic**, then **Standard**, for the project that owns the OAuth client. Per-shop operation counts are already recorded for the application. |
| **Meta App Review + Business Verification** (V8) | `ads_management`, `pages_show_list`, `business_management`, `pages_manage_ads`, `pages_read_engagement` need Advanced Access. | A verified Meta Business, a privacy policy URL, and a **screencast per permission** showing the feature that uses it. App-role users only until approved. |
| **Shopify App Store review** | The listing itself. | The package in §4 and a deployed, working app. |

---

## 4. Submission package (what must exist; ⬜ = not done)

- 🟡 **Privacy policy at a public URL.** It is built and live at **`/privacy`** on the app's own domain, in the landing page's design (checked against the code, 2026-12-10). **To finish:** set `PRIVACY_COMPANY_NAME`, `PRIVACY_CONTACT_EMAIL`, `PRIVACY_POSTAL_ADDRESS` (optional) and `PRIVACY_POLICY_EFFECTIVE_DATE` in the production environment (until the email and date are set it shows a "Draft" notice), get a legal review, and make these **commitments true**: staff do not read Google data except for support/legal/security; backups kept no more than 30 days (set Atlas that way); the AI providers' terms do not allow training on data sent to them. Use `https://<your-domain>/privacy` as the URL for Shopify, Google and Meta. `PRIVACY_POLICY_DRAFT.md` is superseded by the page.
- ⬜ **Support email and URL**, plus an emergency developer contact.
- ⬜ **Reviewer instructions** and **test credentials with full access** (a Google Ads *test* account and, optionally, a Merchant Center account; there is no Meta Ads feature).
- ⬜ **English screencast:** install → connect → build → validate (Shopify's own demo video).
- ⬜ **Listing text and screenshots** following the listing rules: no statistics, testimonials or URLs in the description. The app name in `shopify.app.toml` is "AutoAds AI" (renamed 2026-12-17); run `shopify app deploy` so the Partner Dashboard and the admin show it.
- ⬜ **Production Shopify config:** the real `application_url` and `redirect_urls` (§1 item 2.3.3), deployed with `shopify app deploy`.
- ✅ Mandatory webhooks, minimum scope (`read_products`), data deletion on uninstall (immediate token destruction, full cascade at `shop/redact`, 25-day backstop).

---

## 5. Deployment plan and costs — **needs your approval before anything is created or paid for**

Approximate list prices **from memory, not quotes; check them when you sign up** (from `PHASE0_REPORT.md` §10):

| Component | Why | Tier | ≈ / month |
|---|---|---|---|
| Vercel | App, API, daily cron; the crawl route runs up to 300 s | Pro (Hobby is non-commercial) | ~$20 per member + usage |
| Render Background Worker | Always on: queue, image bytes (Replicate → Cloudinary → Meta) | Standard (2 GB); Starter is likely too small | ~$25 |
| Redis | TCP, **persistence on, `noeviction`** (BullMQ requirement) | Render Key Value paid, or Upstash fixed plan | ~$10–20 |
| MongoDB Atlas | Backups kept **≤ 30 days** (our privacy promise), dedicated resources | M10 (Flex possible for a small beta) | ~$57 |
| Cloudinary | Existing account | Existing plan | $0–89 |
| A domain | Needed for Google verification and a stable OAuth/redirect URL | — | ~$10–15 / year |
| **Fixed total** | | | **≈ $110–130 + usage** |
| Usage (Anthropic, Replicate, Firecrawl, DataForSEO) | Capped per shop by cost ceilings ($5/day, $60/month default); grows with merchants | | variable |

**Steps once you approve** (each is outward-facing; I will stop and ask before each one):
1. Buy/choose the domain; create the Vercel, Render, Redis and Atlas projects.
2. Generate **fresh production secrets** (`TOKEN_ENCRYPTION_KEYS`, `OAUTH_STATE_SECRET`, `CRON_SECRET`); never reuse the dev ones. Reuse service credentials (Anthropic, Replicate, Firecrawl, DataForSEO, Cloudinary) but put them only in Vercel/Render, never in git.
3. Register the production redirect URIs with Google and Meta (the dev ones are `http://localhost:3000/...`).
4. Set `application_url` / `redirect_urls`, then `shopify app deploy`.
5. Deploy the app to Vercel and the worker to Render (`render.yaml`); run `npm run db:sync-indexes` against production; confirm `jobs:status` shows the worker.
6. Smoke-test on the dev store against the production URL; then submit.

---

## 6. Known gaps carried from the SaaS (fixing each needs your approval)

- PATCH `/api/pipelines/[id]` calls the async `assertPublicHttpUrl` without `await`: a bad landing page is not refused on edit.
- The launch-readiness gate lets a *failed* launch through (`state === "failed"`); the SaaS's own test fails on it.
- Retail Performance Max sends ad groups, not an asset group (D67) · nothing writes `StoreCrawl.seedPool` · the conversion-tracking gate is described, not built · `connection.verify` is registered, never enqueued.

## 7. Production limits to remember

- Vercel caps request bodies at **4.5 MB**: image uploads are effectively smaller than the in-app 10 MB / 5,120 KB caps.
- The Cloudinary crop (signed private delivery, `g_auto`, `data:` previews inside an admin modal) has never run against real Cloudinary.
- The dev redirect URIs only work on the machine running `shopify app dev`.
