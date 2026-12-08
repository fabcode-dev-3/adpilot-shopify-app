# AdPilot SaaS — Build Spec & Claude Code Kickoff Prompt

> **Revision 2 (2026-09-04).** Revised after a full read of both reference `CLAUDE.md`
> files and a Google-data-storage audit of revision 1. The changes are concentrated in
> §2, §3 (which gained §3.0 and §3.4–§3.7), §4, §5, §6, §7 and the new §8. Revision 1 is
> kept beside this file as `ADPILOT_SAAS_BUILD_SPEC.v1.md` — it is a record of what was
> asked for first, not a description of what to build.
>
> Paste everything below the line into Claude Code as your first message in the new
> project. It is written to be self-contained: it tells Claude Code what to build, what
> already-working code to copy from where, in what order to build it, and — new in this
> revision — what it is **not permitted to store**.

---

## 0. Where things live

```
adpilot-main/
├── adpilot/            ← REFERENCE ONLY, READ-ONLY. Full Google Ads + Meta Ads app,
│                          single-tenant, static .env credentials, own DB.
│                          Has: onboarding, keyword research, ad-copy generation,
│                          groundedness/trust-signal system, Meta campaigns/ad-sets/
│                          ads hierarchy, Meta Ads analytics, optimizer/crons.
├── google-adsPilot/    ← REFERENCE ONLY, READ-ONLY. Evolved descendant of the above
│                          with Meta and cross-source analytics REMOVED. Google Ads
│                          only, single-tenant, static .env credentials, own DB.
│                          Has the MORE MATURE versions of: onboarding/store-profile
│                          + shared keyword pool, landing-page-aware keyword
│                          filtering, per-ad-group Final URLs, Leads objective,
│                          Merchant Center gating, trust-signal grounding for
│                          services (non-ecommerce) businesses, Resend email.
└── adpilot-saas/       ← NEW PROJECT. Build this. Own repo, own package.json,
                           own MongoDB database, own .env. Do not import code
                           from the two reference folders — copy/adapt logic,
                           never share a database, a model, or a live import.
```

**Read both `adpilot/CLAUDE.md` and `google-adsPilot/CLAUDE.md` in full before writing
any code.** They are long changelogs of real bugs found and fixed in production, and
they encode a large number of rules you must not re-break — the reuse map in §4 points
at the exact sections.

> Useful fact, measured rather than assumed: `google-adsPilot/CLAUDE.md` lines 868–3357
> are **byte-identical** to `adpilot/CLAUDE.md` lines 998–3485. The divergent material is
> the head of each file (schema, routes, env, rules) plus everything after
> `google-adsPilot/CLAUDE.md:3358`, which is the Meta removal, the Pixelfex removal, the
> store-profile/onboarding layer, the Leads objective, Merchant Center gating, and the
> services-business work. Read the heads and the divergent tail closely; the shared
> middle only needs reading once.

**Rules for the whole build:**

- These two folders are reference material, not a monorepo dependency. `adpilot-saas` is
  a clean project. When you "reuse" something below, it means *port the logic*, rewritten
  for multi-tenancy — not literally import a file that assumes a single hardcoded `.env`
  credential set.
- **Do not modify `adpilot/`. Do not modify `google-adsPilot/`.** No writes, no
  refactors, no "while I was in there". Treat both as a published book.
- **Never create a live import** from either project — no `../adpilot/...`, no path alias,
  no symlink, no shared `node_modules` trick.
- `adpilot-saas` has its **own** MongoDB database and its **own** environment
  configuration. It never connects to either reference project's database.
- **Never copy their single-tenant credential assumptions.** Every place a reference file
  reads `process.env.GOOGLE_ADS_*` or `process.env.META_*` for a *merchant* credential is
  a place that must instead resolve from the Workspace. §3 is the whole point of this
  project.

---

## 1. What this product is

One login (`User`) can own several independent **Workspaces**. A Workspace is one
business: its own website, its own connected ad accounts, its own campaigns, its own
keyword pool, its own ad copy. Nothing about one Workspace is visible to or affects
another, even when the same user owns both.

Two real shapes a Workspace can take, both must work correctly from day one:

| | Workspace A (ecommerce) | Workspace B (services/lead-gen) |
|---|---|---|
| Google Ads | connected | connected |
| Merchant Center | linked → Shopping + PMax unlocked | not linked → Search only |
| Meta | connected (ad account + page) | not connected |
| Typical objective | Sales | Leads |

**The core rule: what a Workspace can do is derived entirely from what is actually
connected to it.** Never hardcode "ecommerce businesses get Shopping" or "this
business type gets Meta." A Workspace with no Merchant Center linked sees
Shopping/PMax greyed out with the reason stated inline; a Workspace with no Meta
connected sees no Meta campaign option at all. This is the same `available` /
`reason` pattern `google-adsPilot`'s `lib/google-ads/merchant-center.ts` already
implements for a single tenant — generalize it, don't reinvent it. That module is
already **pure and parameterized** (it never reads `process.env` itself; raw values are
passed in), so generalizing it is a parameter change, not a rewrite.

**`Workspace.businessKind` never gates a feature.** It is derived from the crawl and is a
hint for onboarding copy and for the ad-copy vocabulary (ecommerce nouns vs services
nouns — see `google-adsPilot`'s 2026-08-27 trust-signal entry). Capability comes from
connections, only ever from connections. A `businessKind`-based branch in business logic
is a bug.

**`Workspace.status: "active"` does not mean "connected."** Both connections are optional
and skippable (§5). Availability is recomputed live at every decision point.

---

## 2. Tech stack (reuse, don't relitigate)

Same stack as both reference projects, because it's proven and both `CLAUDE.md` files
document *why* each piece was chosen:

- Next.js (App Router), TypeScript strict, no `any`
- MongoDB via Mongoose — **new, empty database for this project**
- NextAuth v5 — email/password (Credentials) for the human login layer, same as
  before. OAuth (Google/Meta) is a *separate* concern: connecting an ad account, not
  authenticating the user. Do not conflate NextAuth's Google provider with "connect
  Google Ads" — they are different tokens, different scopes, different lifecycles.
  **There is no Google login provider in v1**; if one is ever added it must use a
  distinct OAuth client and consent screen, and it must not be able to satisfy an ad
  account connection.
- BullMQ + Upstash Redis for anything over ~5s (crawl, image gen, campaign launch,
  copy generation) — same rule both reference projects state and neither fully followed;
  this project should actually build the queue rather than flag it as future work again.
  See §3.6 for the job-payload rules, which are not optional.
- Firecrawl (site crawling), Anthropic API (Claude — keyword scoring, copy
  generation, groundedness), DataForSEO (keyword research), Replicate (image gen),
  AWS S3 (file storage), Resend (email — **not nodemailer**; `adpilot`'s nodemailer/
  Gmail transport is dead in production, see `google-adsPilot/CLAUDE.md`'s 2026-08-31
  "Forgot password" entry — do not repeat that mistake)
- Google Ads API (`google-ads-api` package) + Google Merchant API (`merchantapi.googleapis.com`,
  `products/v1` — **not** the sunset Content API v2.1; see `google-adsPilot/lib/google-merchant/client.ts`)
- Meta Graph API (Marketing API)
- Vercel Cron Jobs — no `node-cron`
- Node's `crypto` (`aes-256-gcm`) for credential encryption — see §3.2

### 2.1 Three stack-level rules that are new to this project

**No global sandbox mode.** Both reference projects carry `GOOGLE_ADS_SANDBOX` (and
`META_SANDBOX`), a process-wide env flag that returns mock ids, bypasses the Merchant
Center gate, and makes `conversion-health` report `not_configured`. **That flag does not
exist in this project.** In a multi-tenant app a process-wide mock-data switch returns
fabricated Google data to real tenants, which is exactly what §3.5 prohibits. It is
replaced by:

- **the connection's own state** — a Workspace with no `GoogleAdsConnection` already has
  every Google feature unavailable with a stated reason, which is all a developer without
  credentials actually needs;
- **fixtures at the test boundary** — unit tests inject rows; integration tests stub the
  platform client module. Never a runtime branch inside a route.

Every `isSandboxMode()` call site in the reference code becomes either a real
availability check or a test seam. Nothing in `adpilot-saas` may read a sandbox flag from
the environment at request time.

**Per-workspace cost and rate control on shared third-party keys.** Firecrawl, DataForSEO,
Anthropic, Replicate, S3 and Resend keys are app-level while consumption is per-workspace.
Single-tenant this could not matter; here one Workspace can exhaust the shared allowance
for every other. See §3.6.

**Retention is a first-class part of every schema.** No collection carrying Google- or
Meta-derived data ships without a stated retention window and the mechanism that enforces
it. See §3.5.4.

---

## 3. The one architectural delta from both reference projects: real multi-tenant credentials

Both reference apps are **explicitly single-tenant**. `adpilot`'s own `CLAUDE.md` says
so outright in the Meta Ads Module section: *"single-tenant... one business,
credentials in `.env`, no per-merchant OAuth, no `ad_accounts` table, no token
encryption... if this needs to support multiple external merchants, both Meta AND
Google Ads would need a proper per-user OAuth + encrypted credential storage layer
built at that time."*

**That time is now. This is the single most important thing this build adds that
neither reference project has.** Get this right before anything else, because every
downstream feature (crawl, keyword research, launch, optimizer) currently assumes one
global credential set and must instead resolve credentials from `workspace.googleAdsAccount`
/ `workspace.metaAccount` on every call.

Measured scale of the change: `google-adsPilot/lib/google-ads/client.ts` calls
`getCustomer()` — which reads six `process.env.GOOGLE_ADS_*` values at
`client.ts:48-67` — from roughly fifty call sites. Every one becomes a workspace-scoped
credential resolution.

### 3.0 Tenancy invariants (build the enforcement before the features)

These are not guidelines. They are the properties the product is sold on, and each one
has a named mechanism.

1. **No workspace-owned collection is ever queried without a `workspaceId` filter.**
   Reads, writes, aggregations, counts, deletes — all of them.
2. **Authorization goes through exactly one helper.** `assertWorkspaceAccess(userId, workspaceId)`
   returns the Workspace or throws. No route, lib function, cron or job ever writes an
   inline `{ ownerId: session.user.id }` predicate. This is what makes §6's deferred
   `members[]` a field addition instead of a forty-route audit.
3. **A document id is never an authorization check.** Always `{ _id, workspaceId }`. `_id`
   is a string UUID (§4), which makes guessing impractical but is not a permission model.
4. **Credentials resolve from the Workspace on every platform call.** There is no `.env`
   default for a merchant credential, no cross-workspace fallback, and no silent
   substitution of any kind. If nothing is connected, the feature is unavailable with a
   stated reason — exactly as Shopping-without-Merchant-Center already models.
5. **One Workspace's data never informs, enriches, aggregates, trains, benchmarks or
   decides for another.** This binds prompts, caches, fingerprints, embeddings, defaults
   and "accounts like yours" style features. There are none of the last kind in v1 and
   adding one is a policy decision, not a feature decision.
6. **Every cache key, prompt input, fingerprint, queue job, S3 prefix and generated
   artifact carries the `workspaceId`.** See §3.6.

**Enforcement mechanism, decided:** a thin repository layer (`lib/db/repo/*.ts`) is the
only thing that calls Mongoose models for workspace-owned collections, and every one of
its functions takes `workspaceId` as its first argument. A lint rule forbids importing
`lib/db/models` from `app/api/**` and `lib/**` outside `lib/db/`. This is deliberately
stricter than the reference projects' "every route calls `connectMongo()`" convention,
because that one was a habit and this one has to be a guarantee — the reference code
contains at least one place where the habit failed (`StoreFactsCache` is keyed on
`storeUrl` alone, and its own sibling `StoreProfile.ts` explains why that would be a
cross-tenant read the moment a second merchant exists).

### 3.1 Data model (new, additive to nothing — this project has no legacy)

```
User
  email, passwordHash, name, createdAt
  (NextAuth session identity only — owns Workspaces.
   NO Google/Meta profile fields. NO oauth provider ids in v1.)

Workspace
  ownerId → User
  name                      // "Pixelfex", "Fabcode / Ravin"
  websiteUrl                // validated per §3.7 before any fetch
  businessKind              // 'ecommerce' | 'services' | 'unknown' — derived from
                            //   crawl, stored per-workspace, never global, and
                            //   NEVER a feature gate (§1)
  status                    // 'onboarding' | 'active' — lifecycle only
  createdAt, updatedAt, deletedAt?

GoogleAdsConnection  (1 per Workspace, optional)
  workspaceId               // unique index
  // ── account identity (plaintext: configuration, not secrets) ──
  customerId                // the chosen Ads account, picked after OAuth
  loginCustomerId           // if under an MCC
  // ── cached account context, so a page load costs no API call ──
  currencyCode              // from customer.currency_code
  timeZone                  // from customer.time_zone — REQUIRED for correct
                            //   day bucketing; a Vercel function runs in UTC and
                            //   would shift every bucket (see the reference's
                            //   "today is resolved in the source's timezone" rule)
  accountName               // customer.descriptive_name, DISPLAY ONLY,
                            //   deleted on disconnect
  // ── the adwords-scoped credential ──
  refreshTokenEnc           // { keyVersion, iv, tag, ciphertext } — §3.2
  scopes[]                  // what Google ACTUALLY granted, as returned
  consentedAt
  // ── the content-scoped credential, only when Shopping/PMax is wanted (§3.3) ──
  merchantCenterId          // optional; presence is what unlocks Shopping/PMax,
                            //   exactly as isMerchantIdConfigured() already models it
  merchantRefreshTokenEnc   // optional, same envelope
  merchantScopes[]          // optional
  merchantConsentedAt       // optional
  merchantLinkVerifiedAt    // optional
  // ── verification + error state ──
  status                    // 'connected' | 'error' | 'revoked'
  lastVerifiedAt            // last successful authenticated read
  lastErrorCode             // a CLASSIFIED code, never a payload — see §3.2.3
  lastErrorAt
  merchantStatus            // 'absent' | 'connected' | 'error' | 'revoked'
  merchantLastErrorCode, merchantLastErrorAt
  // ── provenance ──
  connectedAt, connectedByUserId   // OUR User._id, never a Google identity

MetaAdsConnection  (1 per Workspace, optional)
  workspaceId               // unique index
  adAccountId, pageId
  accessTokenEnc            // long-lived, same envelope as above
  scopes[]
  consentedAt
  currencyCode, timeZone    // same reason as Google
  accountName               // display only, deleted on disconnect
  status                    // 'connected' | 'error' | 'revoked'
  lastVerifiedAt, lastErrorCode, lastErrorAt
  connectedAt, connectedByUserId

StoreProfile / StoreCrawl / keyword pool / Pipeline / Campaign / AdCopy /
CampaignReport / CampaignRecommendation / OptimizerLog / OptimizerDecisionLog /
CampaignChangeLog / Product / Keyword / Image / StoreFactsCache / etc.
  — every one of these gains a required `workspaceId` and is scoped by it on
  every single query. No collection in this project is ever queried without a
  workspaceId filter (§3.0). This is the multi-tenant equivalent of the "every
  route calls connectMongo()" rule in both reference CLAUDE.md files — it is
  enforced by the repository layer and a lint rule, not hoped for.
```

**Two porting notes that follow directly from the reference code:**

- `StoreProfile` is keyed `{ userId, storeUrl }` there and becomes `{ workspaceId }` here
  — a Workspace *is* the store.
- `StoreFactsCache` (collection `meta_store_facts`) is keyed on **`storeUrl` alone** there
  and must be re-keyed on `workspaceId`. Ported as-is, two Workspaces on the same domain
  would share crawled policy facts, which is a cross-tenant read. Also rename the
  collection: nothing in this project should be called `meta_*` unless it is Meta.

**Every unique index must be checked for whether it needs `workspaceId` in the key.**
`ad_copy.pipelineId` is unique in the reference and stays safe here because pipeline ids
are workspace-scoped UUIDs — but that is a conclusion to reach per index, not a default.

### 3.2 Credential encryption — non-negotiable

#### 3.2.1 The envelope

- Refresh tokens and long-lived access tokens are encrypted **at the application layer**
  before they reach Mongo, with **AES-256-GCM**.
- The stored value is an envelope, never a bare string:

  ```
  { keyVersion: number, iv: base64 (12 bytes), tag: base64 (16 bytes), ciphertext: base64 }
  ```

- **`keyVersion` is mandatory from the very first write.** Without it, rotating
  `TOKEN_ENCRYPTION_KEY` later is a migration over live encrypted credentials; with it,
  rotation is a background re-encryption pass. Keys are supplied as
  `TOKEN_ENCRYPTION_KEYS` — a versioned set, newest used for writes, older ones retained
  only long enough to decrypt and re-wrap.
- Additional authenticated data (AAD) binds the ciphertext to its owner:
  `AAD = "${collection}:${workspaceId}:${field}"`. A ciphertext copied from one
  Workspace's document into another's therefore **fails to decrypt** rather than working.
  This is cheap and it turns invariant 4 into a cryptographic property rather than a code
  review item.
- A KMS may replace the raw key later. The envelope shape is designed so that swap is a
  change to the wrap/unwrap functions only.
- **Never store a plaintext OAuth token.** This is the exact gap `adpilot`'s own document
  calls out as unacceptable for real multi-tenant use.

#### 3.2.2 Where plaintext is allowed to exist

- Decrypt **only** inside the server-side platform client wrapper
  (`lib/google-ads/credentials.ts`, `lib/meta-ads/credentials.ts`). Those two modules are
  the only readers of `*TokenEnc` in the codebase, and a lint rule enforces it.
- A decrypted token lives in a local variable for the duration of one call. It is never
  returned from a function, never put on a request/response object, never written to
  Mongo, never written to Redis, never put in a BullMQ job payload (§3.6), and never
  attached to an error.
- **Access tokens are transient.** The `google-ads-api` client mints them internally; the
  Merchant client mints one per call. If an in-process cache is ever added it is keyed by
  `workspaceId`, held in memory only, and expires before the token does.
- **Never send a raw token to the client**, and never anything from which one could be
  derived — that includes the ciphertext, the IV and the tag.

#### 3.2.3 Public serializers and the logging deny-list

Both reference projects serialize whole `.lean()` documents into responses via
`serializeDoc()` / `serializeDocs()`. Applied to a connection document that ships the
encrypted refresh token, its IV and its tag to the browser.

- **Connection documents are never passed to `serializeDoc`.** There is exactly one way a
  connection reaches a response: `toPublicGoogleConnection()` / `toPublicMetaConnection()`,
  which are **allow-lists**, not deny-lists:

  ```
  { status, customerId, loginCustomerId, accountName, currencyCode, timeZone,
    merchantCenterId, merchantStatus, scopes, connectedAt, lastVerifiedAt,
    lastErrorCode }
  ```

  Anything not named there does not cross the wire. A new field is invisible to the client
  until someone deliberately adds it.
- **Defence in depth:** `serializeDoc` itself refuses any object containing a key matching
  `/tokenenc$|ciphertext|refreshtoken|accesstoken|clientsecret|developertoken/i` and
  throws in development, so a mistake surfaces as a test failure rather than a leak.
- **Never log**: refresh tokens, access tokens, authorization codes, PKCE verifiers, OAuth
  `state`, `client_secret`, the developer token, encryption keys, `Authorization` headers,
  raw OAuth token-endpoint requests or responses, raw Google/Meta API payloads or GAQL
  response bodies, or raw search terms (§3.5).
- **Do log**: a classified error code plus a sanitized sentence. `google-adsPilot`'s
  `lib/google-ads/error-details.ts` is the right shape and should be ported: it recognises
  the `google.rpc.ErrorInfo` payload, names the reason, refuses to diagnose a reason it has
  not seen, and skips non-string metadata rather than rendering `[object Object]`.
  **Port the classifier; do not port the diagnostic technique that produced it** — that
  entry recovered its answer by patching the library's decoder and dumping the payload,
  which must never ship.
- `lastErrorCode` on a connection stores a code from a closed set
  (`invalid_grant`, `insufficient_scope`, `service_disabled`, `rate_limited`,
  `unauthenticated`, `unknown`, …), never a message and never a payload.

#### 3.2.4 Degradation is explicit, never silent

A revoked or expired token degrades that Workspace's connection to `status: 'error'` with
a re-connect prompt. It must never silently fall back to some other Workspace's
credentials or to a `.env` default. **There is no `.env` default for ad credentials in
this project** (§3.2.5); if nothing is connected, the feature is simply unavailable.

The failure must be detected from a **real API error** (`invalid_grant`, token expired,
`insufficient_scope`) rather than only discovered when a scheduled cron fails silently.
Both reference apps had silent-failure incidents from exactly this class of gap — see
`adpilot`'s stop-loss and pause bugs, the repeated "verify-and-repair" pattern for schema
writes, and `google-adsPilot`'s SERVICE_DISABLED entry where a library null-check bug
masked Google's own actionable message for every read in the app.

And the inverse rule, which both reference projects state and this project inherits
without exception: **a failed read is not a finding.** An API outage on one Workspace's
Google token must never be interpreted as "this Workspace has no conversions", "this
campaign was deleted", or "this account has no Merchant Center". `unknown` and
`not_configured` block nothing and recommend nothing.

#### 3.2.5 What is allowed in `.env`, and what is not

**Never in `.env`:** a merchant refresh token, a merchant access token, a customer id, a
login customer id, a Merchant Center id, a Meta ad account id, a Meta page id, or any
other per-Workspace value. There is no `GOOGLE_ADS_REFRESH_TOKEN`,
`GOOGLE_ADS_CUSTOMER_ID`, `GOOGLE_ADS_LOGIN_CUSTOMER_ID`, `GOOGLE_ADS_MERCHANT_ID`,
`GOOGLE_MERCHANT_REFRESH_TOKEN`, `META_ACCESS_TOKEN`, `META_TEST_AD_ACCOUNT_ID`,
`META_TEST_PAGE_ID` or `META_TEST_PIXEL_ID` in this project. Every one of those exists in
a reference `.env.example` and every one of them is a single-tenant assumption.

**Allowed in `.env` — app-level, not merchant-level:**

```bash
# Auth
NEXTAUTH_SECRET=
NEXTAUTH_URL=

# Credential encryption — a versioned key set; newest is used for writes
TOKEN_ENCRYPTION_KEYS=        # e.g. "2:<base64-32-bytes>,1:<base64-32-bytes>"

MONGO_URI=                    # this project's OWN database

# BullMQ
UPSTASH_REDIS_REST_URL=
UPSTASH_REDIS_REST_TOKEN=

# Third-party, app-level (per-workspace budgets enforced in code — §3.6)
FIRECRAWL_API_KEY=
ANTHROPIC_API_KEY=
REPLICATE_API_TOKEN=
DATAFORSEO_LOGIN=
DATAFORSEO_PASSWORD=
DATAFORSEO_LOCATION_CODE=
DATAFORSEO_LANGUAGE_CODE=
AWS_ACCESS_KEY_ID=
AWS_SECRET_ACCESS_KEY=
AWS_REGION=
AWS_S3_BUCKET=
RESEND_API_KEY=
EMAIL_FROM_ADDRESS=

# Google — APPLICATION identity and app-level config ONLY.
# These identify OUR APP to Google. They are not any merchant's credentials.
GOOGLE_OAUTH_CLIENT_ID=
GOOGLE_OAUTH_CLIENT_SECRET=
GOOGLE_OAUTH_REDIRECT_URI=        # exact, registered, one per environment
GOOGLE_ADS_DEVELOPER_TOKEN=       # belongs to OUR MCC/application — see below

# Meta — APPLICATION identity only
META_APP_ID=
META_APP_SECRET=
META_API_VERSION=
META_OAUTH_REDIRECT_URI=

CRON_SECRET=
```

**The developer token is the one Google credential that legitimately stays app-level**,
and this has to be said explicitly or §3.2.5's rule reads as forbidding it.
`GOOGLE_ADS_DEVELOPER_TOKEN` identifies *our application* to the Google Ads API; it is not
a merchant credential and there is no per-Workspace equivalent. The same is true of
`GOOGLE_OAUTH_CLIENT_ID` / `_SECRET` and the Meta app id/secret.

> `VERIFY BEFORE LAUNCH` — the developer token's **access level** is a launch
> prerequisite, not an assumption. A multi-tenant tool managing many advertiser accounts
> is a different thing from the single-account use both reference projects made of it.
> See §8 item V1.

### 3.3 OAuth flows to build

#### 3.3.1 Scopes — least privilege, and it is not one consent

| Scope | Requested when | Why | Status |
|---|---|---|---|
| `https://www.googleapis.com/auth/adwords` | Google Ads connect, every Workspace that connects Google | The only scope that can read or mutate Google Ads | Required |
| `https://www.googleapis.com/auth/content` | **Incrementally** — only when a Workspace opts into Shopping or PMax (§3.3.3) | Merchant API product feed. **Cannot be added to an existing refresh token** | On demand only |
| `openid` / `email` / `profile` | **Never on the Google Ads connect flow** | Connecting an ad account needs no human identity. Human auth is Credentials-only (§2). Adding them requires a separately documented product requirement and a review against §3.5 | Prohibited in v1 |
| Meta `ads_management`, `pages_show_list`, `business_management` | Meta connect | Campaign/ad-set/ad management, page selection | Required; each gated on Meta App Review — §8 item V8 |

**Why `content` is a second consent and not a wider first one** — measured, not assumed,
from `google-adsPilot/lib/google-merchant/client.ts`:

- The Merchant API requires `https://www.googleapis.com/auth/content`.
- Google Ads requires `https://www.googleapis.com/auth/adwords`.
- **A refresh token's granted scopes are fixed at consent time and cannot be widened
  afterwards.** The reference works around this with a second env var
  (`GOOGLE_MERCHANT_REFRESH_TOKEN`) and a `MerchantScopeError` that fails loudly with an
  actionable message rather than as a confusing 403.

Asking every Workspace for `content` up front would request a scope that roughly half of
them — every services/lead-gen business — will never use. That is the opposite of least
privilege. So `content` is its own consent, its own encrypted token
(`merchantRefreshTokenEnc`), and its own status.

**Scopes are stored as granted, not as requested.** Google returns the granted scope list
on the token response. Persisting it is what lets the app tell *"the user never granted
`content`"* (`not_configured` — a real finding, block nothing but offer the connect step)
from *"the Merchant API is unreachable"* (`unknown` — block nothing, recommend nothing).
Without it those two collapse into one, which is precisely the distinction
`conversion-health.ts` exists to preserve.

#### 3.3.2 OAuth request integrity — required for all three flows

- **`state` is a signed, single-use, workspace-bound token**, not a random string looked up
  later. Payload: `{ workspaceId, userId, nonce, flow, iat, exp }`, signed with
  `NEXTAUTH_SECRET` (or a dedicated key), **TTL 10 minutes**, and the `nonce` recorded
  server-side and burned on first use so a replay is refused.
- **PKCE** (`S256`) on every authorization request; the verifier is held server-side for
  the lifetime of the `state` and never logged.
- **The redirect URI is exact and registered per environment.** No wildcards, no
  path-suffix matching, no dynamic origin.
- **The callback re-verifies everything**: signature, expiry, nonce-unused, that the
  session user still matches `userId`, and that `assertWorkspaceAccess(userId, workspaceId)`
  still passes. Without this binding, a linked account can be attached to the wrong
  Workspace — or an attacker's Ads account to a victim's Workspace, or the reverse.
- **The account-picker step is bound too.** It is a second request after the callback, and
  it re-checks the session and the Workspace before persisting the chosen `customerId`.
  A picker POST is not permitted to name a Workspace the caller cannot access.
- Authorization codes are exchanged immediately, used once, and never stored or logged.

#### 3.3.3 The three flows

**Google Ads connect.**
1. Consent for `adwords` only, with §3.3.2's integrity requirements.
2. Exchange the code server-side. Encrypt the refresh token (§3.2). Record `scopes`,
   `consentedAt`.
3. **Account picker** — list the accessible customers *live*, render the picker, and
   persist **only the chosen** `customerId` (plus `loginCustomerId` if it sits under an
   MCC). **The accessible-account list is transient and is discarded** (§3.5.2 item 14).
4. Read `customer.currency_code`, `customer.time_zone` and `customer.descriptive_name`
   once and cache them on the connection, so no dashboard load costs a GAQL call.
5. `status: 'connected'`, `lastVerifiedAt: now`.

**Merchant Center — incremental, and only when needed.**
- Offered when, and only when, a Workspace tries to use Shopping or PMax, or opts in from
  Workspace Settings. It is never part of the Google Ads connect step.
- **Detection first, with the `adwords` token**: attempt to read the Merchant Center link
  from the Google Ads account. If a linked account is found, propose its id rather than
  asking the user to type one.
  > `VERIFY BEFORE IMPLEMENTATION` — the Google Ads API resource that exposes this link
  > has been reworked across recent API versions. Confirm the current resource name, its
  > availability in the API version `google-ads-api` targets, and the scope it requires,
  > **before** building the auto-detect. See §8 item V5. Until verified, ship manual entry
  > and treat auto-detect as unavailable — an unverified read that fails must degrade to
  > `unknown`, which blocks nothing.
- **Reading the feed requires the second consent.** Knowing the id is not the same as
  being able to read products. A separate `content` consent produces
  `merchantRefreshTokenEnc`; the token response's granted scopes are checked for `content`
  and the connection is refused with a stated reason if it is absent — port
  `MerchantScopeError`'s "fail fast with an actionable message" shape rather than letting
  it surface as a 403.
- Manual entry remains the fallback for the id. Skipping entirely leaves the Workspace
  Search-only, which is a supported state, not a degraded one.

**Meta connect.** Standard Facebook Login for Business OAuth → ad account picker → page
picker, with §3.3.2's integrity requirements. Store the long-lived token encrypted. The
picker lists are transient in exactly the way Google's are.

#### 3.3.4 Reconnect

- A **"Reconnect"** affordance in Workspace Settings for each connection, shown whenever
  `status !== 'connected'` and available at any time.
- Reconnect is a **full new consent** that replaces the ciphertext and the recorded
  `scopes`. It never merges scopes silently: if `content` was granted before and is not
  granted now, `merchantStatus` degrades and Shopping/PMax become unavailable **with the
  reason stated**, rather than continuing to appear available against a token that cannot
  read the feed.

### 3.4 Credential lifecycle

| Stage | Behaviour |
|---|---|
| **Connect** | §3.3. Signed workspace-bound `state` + nonce + 10-min TTL + PKCE → code exchanged server-side → refresh token encrypted with AAD → `scopes`, `consentedAt`, cached currency/timezone/name written → `status: 'connected'`. |
| **Use** | Every platform call resolves the connection by `workspaceId` through `lib/*/credentials.ts`, decrypts in that module only, mints a transient access token. Never a token in a job payload, a log, a response, Redis, or an error. |
| **Verify** | `lastVerifiedAt` is stamped on every successful authenticated read. A Workspace that has not been verified in a long time is *reported* as unverified; it is not auto-disconnected. |
| **Detect failure** | Classify the real API error → `status: 'error'`, `lastErrorCode`, `lastErrorAt`. Surface a reconnect prompt in the UI and in the workspace's next digest email. Never interpret it as a finding about the account (§3.2.4). |
| **Reconnect** | §3.3.4. Full re-consent, ciphertext replaced, scopes re-recorded, capability re-derived. |
| **Disconnect** | User-initiated, from Workspace Settings, behind the warning in §5.1. Best-effort call to Google's / Meta's token revocation endpoint, then **delete** `refreshTokenEnc`, `merchantRefreshTokenEnc` / `accessTokenEnc`, and the cached `accountName`. Set `status: 'revoked'`, keep `customerId`/`merchantCenterId` only if the product needs to offer "reconnect the same account" — otherwise clear them too. **Disconnected credentials are never retained**, not "in case they come back". |
| **Rotate** | `keyVersion` makes this a background re-encryption pass: decrypt with the old key, re-wrap with the newest, bump the version. No downtime, no migration. |
| **Workspace deletion** | §5.2. |
| **User deletion** | Cascades to every Workspace the user owns, each through the Workspace deletion path. |

### 3.5 Google and Meta data minimization

This section is normative. **Before adding any MongoDB field that carries data returned by
a Google or Meta API, that field must appear in §3.5.2 with a class and a reason.** A field
that is not listed is not permitted, and "the API returns it" is not a reason.

#### 3.5.1 The rules

1. **Least privilege, minimum collection, minimum retention.** Request only the scopes the
   feature needs; read only the fields the feature needs; keep them only as long as the
   feature needs.
2. **Prefer derived application state over stored platform objects.** The reference already
   does this correctly and says why: `Pipeline.shoppingFeedSnapshot` holds *"derived
   results rather than raw prices — 628 prices have no business on a pipeline document."*
3. **No raw API responses.** No response cache keyed by query, no generic Google-data dump,
   no unrestricted historical archive. Raw responses are transient: read, derive, discard.
4. **Bounded retention on everything.** §3.5.4.
5. **Never fabricate** Google Ads, conversion, budget, customer, Merchant Center or
   performance data — including in a development environment against a real Workspace.
   This is why §2.1 removes global sandbox mode.
6. **A failed read is never evidence of absence.** §3.2.4.
7. **Strict workspace isolation of derived data too** — prompts, fact sheets, fingerprints,
   caches, AI reports and generated artifacts (§3.6).
8. **Google data is used only for the Workspace it came from**, and only for the purpose
   the Workspace connected it for.

#### 3.5.2 Classification

**Class key:** `PERSIST` = safe and appropriate to store · `TRANSIENT` = read per request,
never stored · `AVOID` = do not collect at all · `VERIFY` = `VERIFY BEFORE IMPLEMENTATION`,
no persistent storage designed until §8 resolves it.

**A. OAuth and credentials**

| # | Data | Class | Note |
|---|---|---|---|
| 1 | OAuth client id / client secret | PERSIST — app-level `.env` | Application identity. Server-only. |
| 2 | Google Ads developer token | PERSIST — app-level `.env` | Ours, not a merchant's. §8 V1 governs its access level. |
| 3 | Authorization code | TRANSIENT | Single use. Never stored, never logged. |
| 4 | Access token (`adwords`) | TRANSIENT | Minted internally per call. In-memory at most. |
| 5 | Access token (`content`) | TRANSIENT | Minted per call. |
| 6 | Refresh token (`adwords`) | PERSIST — encrypted | Genuinely required: crons and the optimizer act with no user present. |
| 7 | Refresh token (`content`) | PERSIST — encrypted, **only if the Workspace uses Shopping/PMax** | Least privilege. |
| 8 | Granted scope list | PERSIST | Cheap, non-sensitive, and the only way to tell "not granted" from "API down". |
| 9 | `id_token` / Google profile (email, name, `sub`, picture) | **AVOID** | Not requested (§3.3.1). Store `connectedByUserId` — our own `User._id` — instead. |
| 10 | OAuth `state`, nonce, PKCE verifier | TRANSIENT | Short TTL, server-side, never logged. |

**B. Account identifiers**

| # | Data | Class | Note |
|---|---|---|---|
| 11 | `customerId` | PERSIST, plaintext | Required on every call. Configuration, not a secret — but keep it out of URLs and client-visible logs. |
| 12 | `loginCustomerId` | PERSIST, plaintext | Only when under an MCC. |
| 13 | `merchantCenterId` | PERSIST, plaintext | Its *presence* is the Shopping/PMax gate. |
| 14 | **Accessible-customer list from the picker** | **TRANSIENT** | The item most likely to be persisted "for convenience". Fetch live, render, discard. Persisting it is a Google-data dump with no product requirement. |
| 15 | `customer.descriptive_name` | PERSIST — display only | Justified: without it every dashboard load costs a GAQL call, which the reference explicitly forbids. Deleted on disconnect. |
| 16 | `customer.currency_code`, `customer.time_zone` | PERSIST | Operationally required — correct day bucketing and currency comparison, with no API call on page load. |
| 17 | Google Ads account users / access roles | **AVOID** | Nothing in §6 needs it. |

**C. Campaign structure**

| # | Data | Class | Note |
|---|---|---|---|
| 18 | `googleCampaignId`, `googleAdgroupId`, `googleAdId`, budget and criterion resource names | PERSIST | Pointers, not data. You must be able to pause and mutate what you created — and the reference's relaunch work proves the *budget* resource matters too: removing a campaign does not remove its budget, and budget names are unique per account. |
| 19 | Settings we sent (budgetDaily, targetCpa, biddingStrategy, objective, negatives, ad-group bids) | PERSIST | Our own application state that happens to have been mirrored to the platform. |
| 20 | Live campaign status as the platform reports it | **TRANSIENT** | `campaign-presence.ts` is right: read it live, classify `present / removed / missing / unknown / not_configured`, cache nothing you will act on. A cached status is how a duplicate campaign gets created beside a serving one. |
| 21 | Whole campaign / ad group / ad objects, raw GAQL rows | **AVOID** | Derive the fields the feature needs. |

**D. Ad performance data**

| # | Data | Class | Note |
|---|---|---|---|
| 22 | Aggregate metrics per window (impressions, clicks, cost, conversions, conversion value, CTR, avgCpc, impression share, lost IS) | PERSIST as derived aggregates, bounded (§3.5.4) | Required: trend gates, pacing, and the 14-day outcome measurement all read stored history rather than re-querying. |
| 23 | Per-keyword metrics, spend-ranked and capped | PERSIST, capped at 50 per array per report, bounded | Needed by the significance gates. Keyword text here is *the advertiser's own* keyword, not a searcher's query. Keep the reference's cap and its stated reason: uncapped is ~8.7 MB/year for one campaign against a 16 MB document ceiling. |
| 24 | Per-ad metrics, `ad_strength` | TRANSIENT | Fetched per request in the reference; not stored. |
| 25 | Quality Score and its three components | TRANSIENT | The reference stores only a report-level average. Per-keyword QS components are an archive with no product requirement. |
| 26 | `shopping_performance_view` product-level metrics | TRANSIENT | |
| 27 | `geographic_view` city/region metrics | **TRANSIENT — do not persist** | Location-of-presence data about searchers is the most identity-adjacent metric in this set, and the reference correctly stores none of it. **Consequence:** `OptimizerDecisionLog.subject` in the reference is documented as holding "a keyword, a search term, **or a city**" in a collection that is "append-mostly and never pruned". That shape does not come across — see item 30 and §3.5.3. |
| 28 | Demographic breakdowns (age, gender) | **AVOID / VERIFY** | The deleted Meta analytics module persisted these. Do not resurrect a persisted demographic table without a documented product requirement *and* a verified policy basis. §8 V7. |
| 29 | Raw API responses, query-keyed metric caches | **AVOID** | Rule 3. |

**E. Search and keyword data**

| # | Data | Class | Note |
|---|---|---|---|
| 30 | **`search_term_view` search terms — what people actually typed** | **VERIFY — transient only for now** | Required *transiently* for negative-keyword mining and waste detection, and search-term mining stays a live read. **No persistence of raw search terms in v1.** See §3.5.3 for exactly what this changes relative to the reference, and §8 V4 for what must be verified before any of it is reconsidered. |
| 31 | The negative keyword the user **applied** | PERSIST | Advertiser campaign configuration, not a record of a user's query. Storing the outcome is materially different from storing the evidence. |
| 32 | A normalized/hashed form of a dismissed or applied term, for dedupe | PERSIST | `normalizeNegativeTerm` already normalizes before comparing, so the "never re-recommend a dismissed term" rule works without keeping the raw query. |
| 33 | Keyword Planner CSV rows the merchant uploads | PERSIST — **VERIFY** | Their own export of their own account, and both references store the parsed rows. Still Google-originated. §8 V6. |
| 34 | DataForSEO keyword data | PERSIST — not Google data | Third-party; DataForSEO's terms apply, not Google's. Say so in `CLAUDE.md` so the two are never conflated. Carry forward the reference's honest flag: DataForSEO returns USD with no currency field, and the currency multiplier is the one assumed number on that path. |

**F. Conversion data**

| # | Data | Class | Note |
|---|---|---|---|
| 35 | `conversion_action` rows (id, name, status, `category`, `include_in_conversions_metric`) | TRANSIENT | `conversion-health.ts` is a live read per wizard open and stores nothing — that is the correct design. Conversion action *names* can describe a merchant's private funnel. |
| 36 | The derived health **status** enum + `checkedAt` | PERSIST, optional | A tiny derived enum, only if it is needed without an API call. A cached `unknown` still blocks nothing. |
| 37 | Conversion count aggregates (30-day, lifetime) | PERSIST as aggregates | Part of item 22. Needed by the objective gate and the pacing target. |
| 38 | **Individual conversion events, GCLID / click identifiers, click-level or user-level rows** | **AVOID entirely** | Not needed by anything in §6, and the highest-risk data the app could hold. |
| 39 | **Enhanced Conversions data** | **AVOID** | Involves user PII and its own Google policy acceptance. Out of scope; do not build toward it. |
| 40 | **Customer Match lists / first-party data uploads** | **AVOID** | Same. |

**G. Audience data**

| # | Data | Class | Note |
|---|---|---|---|
| 41 | `user_list` id + name + **our** bid modifier + criterion resource name | PERSIST | The reference's `CampaignAudience` shape: pointers plus our own configuration, no membership. Correct. |
| 42 | **Audience membership, list sizes, member identifiers** | **AVOID** | Never fetch it. |
| 43 | Remarketing tag / audience source configuration | TRANSIENT if surfaced at all | |

**H. Merchant Center data**

| # | Data | Class | Note |
|---|---|---|---|
| 44 | **Product feed offers** (offerId, title, brand, productTypes, customLabels, imageLink, price, availability) | **TRANSIENT** | The reference already got this right and said why (rule 2). |
| 45 | Derived feed snapshot: offer count, derived AOV, derived category, currency, `fetchedAt`, `truncated`, `version` | PERSIST, bounded | Documented requirement: without it a settings save spends the launch flow's Merchant API quota. Port the reference's own guard — `snapshotDescribesFeed(limit)` refuses to overwrite a full-feed snapshot with a preview-sized sample, a bug it found live when a 12-offer preview replaced a 628-offer snapshot and moved the AOV every bid was judged against. |
| 46 | Merchant Center account / business information | TRANSIENT | Persist only the id and `merchantLinkVerifiedAt`. |
| 47 | Feed diagnostics / item disapprovals | TRANSIENT | Surface live; do not archive. |
| 48 | One Workspace's feed informing another's campaign | **PROHIBITED** | Invariant 5. |

**I. Other**

| # | Data | Class | Note |
|---|---|---|---|
| 49 | `connectedByUserId` (our `User._id`) | PERSIST | The correct alternative to item 9. |
| 50 | Platform-hosted asset URLs, `googleAssetId` | PERSIST | Pointers. |
| 51 | Google / Meta API error payloads | **AVOID persisting; log classified only** | §3.2.3. |

#### 3.5.3 What item 30 changes relative to the reference

The reference persists raw search terms in three places, and this project carries none of
them across as-is:

| Reference | What it stores | Here |
|---|---|---|
| `CampaignReport.searchTermMetrics` | 50 spend-ranked rows of `{ name, clicks, cost, conversions, avgCpc }` where `name` is the search term as typed, one report per day, kept for the life of the campaign | **Not persisted in v1.** The array exists in neither the schema nor the write path. The keyword array (item 23) is retained; the search-term array is not. |
| `CampaignRecommendation.payload.terms` / `payload.removedTerms` | The proposed and manually-removed negative terms | **The applied/dismissed decision is persisted** (items 31–32), in normalized form for the dedupe rule. The raw candidate list that was proposed and never acted on is not. |
| `OptimizerDecisionLog.subject` | "a keyword, a search term, or a city", in a collection explicitly "append-mostly and never pruned", read back into AI prompts | **Bounded (§3.5.4), and `subject` may not hold a raw search term or a city.** It holds a keyword, a campaign-level marker, or a scoped reference. |

**What this costs, stated plainly:** the reference's trailing search-term trend
(`lib/optimizer/trend.ts` comparing snapshot to snapshot) cannot be computed over search
terms in v1. It still works over keywords, which is where the significance gates and the
bid rules operate. Search-term mining still works — it is a live read at the moment the
user asks for suggestions, which is how `/keywords/mine` already behaves in the reference.
The feature that is genuinely unavailable is "what were people searching for a fortnight
ago", and that is the feature §8 V4 must clear before it is built.

#### 3.5.4 Retention and deletion

| Data | Retention | Mechanism |
|---|---|---|
| Refresh / long-lived tokens | Life of the connection. Deleted on disconnect or Workspace deletion. Never retained after disconnect. | Application code (§3.4) |
| Access tokens | Request lifetime | In-memory only |
| Authorization codes, `state`, nonce, PKCE verifiers | 10 minutes | TTL index / Redis TTL |
| `CampaignReport` (aggregates + capped keyword metrics) | **13 months** — covers year-on-year comparison and nothing beyond it | Retention cron + TTL index on `date` |
| `OptimizerLog` | **13 months** | Same |
| `OptimizerDecisionLog` | **13 months**, and never unpruned | Same. The reference's "append-mostly and never pruned" does not survive multi-tenancy. |
| `CampaignRecommendation` | Working set; settled rows **90 days** | Retention cron |
| `CampaignChangeLog` | **24 months** — it is the record of what we changed on a merchant's account | Retention cron |
| Derived feed snapshot | Until the next fetch. Deleted when Merchant Center is disconnected. | Overwrite + disconnect handler |
| Store crawl snapshots / keyword pool | Life of the Workspace; superseded snapshots pruned to the **latest 3** | Retention cron |
| Cached `accountName` / `currencyCode` / `timeZone` | Life of the connection | Disconnect handler |
| Raw search terms | **None** (§3.5.3) | Not written |
| Generated images / S3 objects | Life of the Workspace | Workspace deletion |
| Security audit log (§3.6.4) | **24 months** — deliberately longer than the data it describes, which is its job | Retention cron |

Every window above is a **decision recorded here so it can be argued with**, not a
regulatory finding. Adjust them deliberately; do not leave one unset.

### 3.6 Isolation of derived artifacts, jobs, prompts and quotas

#### 3.6.1 Queue jobs

- Every job payload carries `{ workspaceId, ...ids }` and **never a decrypted token**.
  Redis is a persistence boundary (Upstash stores the payload), so a token in a job is a
  token at rest outside the encryption envelope.
- The **worker** resolves the connection by `workspaceId` and decrypts, exactly as a route
  does. One code path for credential resolution, not two.
- Every job handler re-runs `assertWorkspaceAccess` semantics — a job is authorized by the
  Workspace still existing and the connection still being valid, not by having been
  enqueued.
- Jobs are idempotent and use the reference's atomic-claim pattern
  (`findOneAndUpdate`-based `crawlingAt`, and `claimedAt` + `STALE_CLAIM_MS` for the
  analyze driver). Both were added in the reference for real wedges — an interrupted batch
  that could never be reclaimed, and a StrictMode double-invoke that ran a *destructive*
  crawl twice and deleted a pipeline's products. Multi-tenancy makes both more likely,
  not less.
- A job failure for one Workspace never aborts a fan-out for the others.

#### 3.6.2 Crons

- `CRON_SECRET` bearer check stays, and every cron path must be in the middleware's
  public-path list — the reference shipped `/api/cron/pacing` missing from it, so Vercel's
  bearer request was redirected to `/login` and that cron's own secret check never ran.
- A cron **enumerates Workspaces and enqueues**, it does not do the work inline. Per-workspace
  fan-out will exceed a single function's duration; this is why §2's "actually build the
  queue" is load-bearing.
- One Workspace's dead token, API outage or bad data must not stop the run. Failures are
  counted, classified and reported, never allowed to abort the loop.

#### 3.6.3 AI prompts, caches and generated artifacts

- Every prompt builder takes `workspaceId`, and every read it makes is workspace-scoped.
- Every cache key, fingerprint and content hash includes `workspaceId` —
  `factsFingerprint`, the research cache, the AI-report cache, and anything else keyed on
  content. Two Workspaces with coincidentally identical facts must not share a cached
  answer.
- The reference's structural firewalls are ported unchanged, because they are what make
  the AI layer safe rather than merely instructed: deterministic code computes every
  figure *before* the model is called, the model is given no counters to divide and no rows
  to sum, subjects are validated against the entities actually in the fact sheet, enums are
  validated rather than coerced, and a degraded call returns the deterministic conclusion
  labelled as such.
- S3 keys are prefixed `workspaces/{workspaceId}/…`. Signed URLs are short-lived.
- No cross-workspace benchmark, "accounts like yours", shared learning, or aggregate
  statistic derived from more than one Workspace's platform data. There are none in v1;
  adding one is a policy decision (§8), not a feature decision.

#### 3.6.4 Audit log

A dedicated append-only collection, workspace-scoped, retained 24 months:

- connect / reconnect / disconnect / revoke, with `{ workspaceId, userId, flow, scopes, outcome, at }`
- account-picker selections (which `customerId` / ad account / page was chosen)
- every mutating platform operation — what the reference's `CampaignChangeLog` already does,
  now workspace-scoped
- credential decryption failures, and connection status transitions with their classified code
- Workspace creation and deletion

Subject to the §3.2.3 deny-list: the audit log records *that* something happened and to
which Workspace, never a token, code, secret or raw payload.

#### 3.6.5 Per-workspace rate limits and cost control

Shared third-party keys, per-Workspace consumption. Both reference projects already
document this class of failure single-tenant — *"a dashboard load must not be able to
throttle a user mid-launch"* — and solve it with caching and with "GET never calls Claude".
Multi-tenant, the same failure crosses tenants.

- Per-Workspace **rate limits** on every user-triggerable third-party call: Firecrawl
  crawls and scrapes, DataForSEO expansions, Anthropic calls, Replicate generations,
  Merchant API feed reads, Google Ads API reads.
- Per-Workspace **daily and monthly cost ceilings** with a stated action on breach:
  refuse the *new* work with a clear message, never truncate or fabricate a result, and
  never fail a launch already in progress.
- **Keep the reference's caching discipline**, which is the cheapest half of this:
  `shoppingFeedSnapshot` so a settings save costs no Merchant call; `factsFingerprint` so
  identical facts are never sent to Claude twice; GET never spending money; no API call on
  page load; the store-level keyword pool researched once per Workspace rather than per
  campaign.
- Google Ads API operations are counted per Workspace and in total, because the developer
  token's allowance is app-level (§8 V1).

### 3.7 Request-integrity controls on user-supplied URLs (SSRF)

`Workspace.websiteUrl` and `Pipeline.landingPageUrl` are user-supplied and are then
fetched — by Firecrawl, and directly by the copy layer's own `scrapePageWithLinks` /
landing-page evidence reads.

One shared validator, `assertPublicHttpUrl(url)`, is called **before every fetch and before
every persist**, and it:

- requires scheme `https` (`http` refused, and so is every other scheme — no `file:`,
  `gopher:`, `ftp:`, `data:`, `blob:`);
- rejects credentials in the URL, non-default ports outside `443`, and hosts that are not
  public DNS names;
- resolves the host and **rejects private, loopback, link-local, CGNAT, multicast and
  reserved ranges** in both IPv4 and IPv6, including the cloud metadata address
  `169.254.169.254`;
- re-validates **after every redirect** rather than only the first URL, and caps the
  redirect chain;
- refuses hosts that resolve differently between validation and fetch where the fetch layer
  allows pinning (DNS-rebinding defence), and where it does not, records that as a known
  residual risk rather than pretending otherwise;
- applies a response size and time cap.

Two consequences worth stating: Firecrawl performs its own egress, so validation there is
about refusing to *ask* for an internal address rather than about our own network position;
and the same validator is what stops a `landingPageUrl` pointing at internal
infrastructure from reaching the copy layer's own scrape.

The reference's existing URL discipline is ported beside this and is a different concern —
`validateSameDomainUrl` / `isSameSite` (same registrable domain, subdomains accepted on the
dot boundary so `notthefabcode.com` is still a different site), `samePageKey` (two URLs
that render one page are one destination), `NON_PAGE_URL` and `NON_MARKETING_PATH`. Those
are about ad quality; §3.7 is about security. Both apply.

---

## 4. Reuse map — port this logic, from this file, adapted for `workspaceId`

Read the cited `CLAUDE.md` sections before porting; they explain *why* each piece is
shaped the way it is, which you'd otherwise re-derive the hard way.

### From `google-adsPilot` (prefer this over `adpilot` wherever both exist — it's the more mature version):
- **Onboarding / store crawl / niche detection / seed-term selection / shared keyword
  pool** — `lib/store/**`, `app/api/onboarding/**`, the whole `/onboarding` flow.
  Port this near-verbatim, just scoped to `workspaceId` instead of "the one store."
  This becomes **Workspace onboarding**, not account-level onboarding — see §5.
  Note the real bugs its changelog records: the concurrency fix (`mapWithConcurrency`,
  order-preserving because dedupe is first-seen-wins), the `max_tokens` truncation that
  silently discarded whole pages of products, the redirected-crawl-root dead end, and the
  decision that branding is advisory rather than a hard activation requirement.
- **`lib/google-ads/merchant-center.ts`** — the `available`/`reason` gating pattern.
  This is the exact mechanism that should decide Shopping/PMax availability per
  Workspace; generalize it to also gate Meta campaign types on whether
  `MetaAdsConnection` exists. It is already pure and takes raw values as parameters, so
  the generalization is swapping an env string for a Workspace field. Keep its
  `reason`-is-non-null-on-exactly-the-unavailable-answers test.
- **`lib/keywords/landing-page-filter.ts`**, per-ad-group Final URL resolution
  (`resolveAdFinalUrl`, `resolveAdGroupFinalUrl`, `resolveLandingPagesByGroup`), and the
  collections/tags-based landing-page matching in `lib/keywords/landing-page.ts` — this is
  materially better than anything in `adpilot` and directly needed for the
  services-business case. Its own header records that **two statistical approaches were
  built and both failed** on real data; do not rebuild them.
- **`lib/copy/trust-signals.ts`, `lib/copy/groundedness.ts`, `lib/copy/product-context.ts`,
  `lib/copy/asset-vocabulary.ts`, `lib/copy/phrase.ts`** — the store-agnostic trust-fact
  extraction and claim-grounding system, **including the services-vs-ecommerce vocabulary
  work from the late-August entries** (the eight agency trust kinds, the `partnership`
  claim group, the `quantified-proof` group, and the measured findings behind each: a
  company suffix inside a URL is not a fact, a location needs a postal code, a heading
  regex cannot be line-anchored after newline collapsing). This is what makes ad copy safe
  to generate for *either* Workspace shape.
- **`lib/google-ads/conversion-health.ts`** — Sales/Leads/Website-Traffic objective
  gating logic, including the verified `ConversionActionCategory` enum values and the
  deliberate exclusion of `OUTBOUND_CLICK`. Reuse directly; it's already parameterized on
  campaign type, and it is the canonical example of "a failed read is not a finding".
- **Google Ads client error decoding** (`lib/google-ads/error-details.ts`,
  `withErrorDecoderFix`) — a real upstream library bug workaround, keep it. Port the
  classifier and the own-property (not prototype) installation; do not port the payload-dumping
  probe that discovered it (§3.2.3).
- **Resend email transport** — copy `lib/email/mailer.ts` as-is (minus nodemailer),
  including the rule that the Resend SDK reports refusal in a returned `error` rather than
  throwing, so an unchecked call reports success for an email nobody received.
- **`lib/copy/validate-url.ts`** — `samePageKey`, `isSameSite`, `resolveAdFinalUrl`,
  `NON_PAGE_URL`, `NON_MARKETING_PATH`, and the slug-depth ordering that stopped sitelinks
  landing on competitor listicles.

### From `adpilot` (needed because `google-adsPilot` deleted it, but it must be rebuilt multi-tenant, not copied):
- **Meta campaign/ad-set/ad hierarchy** (`lib/meta-ads/**`) — the *shape* of the
  Meta integration (campaign → ad sets → ads, creative generation, audience
  targeting) is sound and should be ported. The *credential model* must not be:
  replace every `META_ACCESS_TOKEN` env read with a `MetaAdsConnection` lookup by
  `workspaceId`. Treat that module's own scope note as your checklist of what must
  be different this time (per-workspace OAuth, encrypted storage, no shared account).
- **Ad Creative Studio** — `lib/creative/**` survived the Meta removal in
  `google-adsPilot` already decoupled from "platform." Start from that version
  (`source: "studio"` pattern, `isStudioPipeline(source)` rather than a platform
  discriminator), not the older Meta-coupled one.

### 4.1 Two reference conflicts, resolved here rather than discovered during the port

**(1) The Meta creative vocabulary already moved. There is exactly one copy.**

`google-adsPilot` deleted the Meta module on 2026-08-24 (215 files) but **rescued three
pieces on the way out**, because Ad Creative Studio was built on the Meta creative
toolchain and makes no Meta API call of its own:

- `lib/creative/concepts.ts` — the CTA options, copy styles, the ten creative concepts and
  their prompt directives, extracted **verbatim** from `lib/copy/validate-meta.ts` and
  `lib/meta-ads/creative-prompt.ts`. **The `META_` prefixes were dropped; the VALUES were
  not**, because reel rows persist them.
- `lib/creative/store-facts.ts` — the store-policy crawl, moved out of `lib/meta-ads/`.
- `lib/google-ads/stats/derived.ts` — `Derived` / `available` / `unavailable`, the
  "a number or a reason, never `0`" contract.

Ported naively, taking Creative Studio from `google-adsPilot` and the Meta hierarchy from
`adpilot` lands **two copies of the same CTA/style/concept vocabulary** — exactly the
four-disagreeing-implementations disease both changelogs spend pages undoing.

> **DECISION.** `adpilot-saas` has **one** vocabulary module, `lib/creative/concepts.ts`,
> ported from `google-adsPilot`, with Meta's **persisted values preserved byte-for-byte**
> (so a stored `ctaType` still round-trips). Meta's phrase clamping comes from the shared
> `lib/copy/phrase.ts`, not from a re-imported `validate-meta.ts`. `validate-meta.ts` is
> not ported as a file; the Meta-specific character limits and
> `validateMetaCreativeReadiness` move into `lib/meta-ads/validate.ts` and import the
> shared clamp. Build the Google path (§7 step 3) against the shared modules first, so the
> Meta port in step 4 has one target and cannot fork it.

**(2) Auto-pause: the two references disagree, and the disagreement is a product decision.**

`google-adsPilot` removed Google auto-pause **entirely** on 2026-08-21 as a deliberate
product call: *"stopping a Google campaign is a MANUAL action only"*, `evaluateDay` returns
`"paused"` at no input on either branch, `MIN_CLICKS_FOR_STOP_LOSS` was deleted with it, and
the dead branch was removed rather than left unreachable. `adpilot`'s Meta path still
auto-pauses, and `sendStopLossEmail` still says *"was automatically paused"* — which
remained true for Meta only.

That entry exists because the un-gated stop-loss had paused a live campaign off **8 clicks**
— and, worse, the pause had **never reached Google Ads** at all: the DB said `paused`,
the merchant got an email saying spend had stopped, and the campaign was still `ENABLED`
and still spending.

> **DECISION.** In `adpilot-saas`, **no platform auto-pauses a campaign. Google and Meta
> both.** The stop-loss condition is still evaluated and still **reported** in the
> optimizer's `reason` — spend, the threshold it crossed, the click count, and that
> pausing is manual — so the signal is not lost. Consequences that must land with it:
> - the stop-loss email is reworded to *"needs your attention"*, never
>   *"was automatically paused"*, on both platforms;
> - the significance discipline still applies to everything the optimizer *does* do
>   (`MIN_ENTITY_IMPRESSIONS` / `MIN_ENTITY_CLICKS` from `lib/optimizer/significance.ts`,
>   imported from the stats layer rather than re-declared, so the number the dashboard
>   refuses to judge on and the number the optimizer refuses to act on cannot drift);
> - `conversionTrackingSuspect` still suppresses both term-level waste rules, so a
>   Workspace with no recorded conversions is never told to bid down its own product terms;
> - any manual pause endpoint stays, and a manual pause **must call the platform first**
>   and only then write the local status — the failure above, in one sentence;
> - `"paused"` stays in the `OptimizerAction` union and the `optimizer_logs` enum for
>   historical rows, and this reversal is a one-place change if it is ever judged wrong.
>
> Rationale: auto-pausing a *merchant's* spend on a platform we hold delegated credentials
> for is a materially larger action in a multi-tenant product than in a single-tenant tool,
> and the reference's own history is a live campaign stopped off 8 clicks.

### 4.2 What NOT to port

- **`GOOGLE_ADS_SANDBOX` / `META_SANDBOX` and every `isSandboxMode()` branch** — §2.1.
- **`StoreFactsCache` keyed on `storeUrl` alone** — re-key on `workspaceId` (§3.1).
- **`CampaignReport.searchTermMetrics`** and the raw-search-term halves of
  `CampaignRecommendation.payload` and `OptimizerDecisionLog.subject` — §3.5.3.
- **`OptimizerDecisionLog` as "append-mostly and never pruned"** — bounded (§3.5.4).
- **Pixelfex / Shopify Storefront specifics** — deleted from `google-adsPilot` on
  2026-08-25 and correctly so. The store is user-supplied here. Do not resurrect
  `lib/shopify/**`, `POST /api/pixelfex/pipeline`, `/shopify-sync`, `PixelfexCampaignModal`,
  `DEFAULT_STORE_URL` or `STUDIO_STORE_URL`. **There is exactly one campaign creation
  modal** (`CampaignCreationModal`) — the reference nearly shipped a state where the only
  reachable creator was the Pixelfex one.
- **The creation wizard's "Budget & Targeting" step** — removed from `google-adsPilot` on
  2026-08-27 with the reasoning intact: six numbers asked for at the one moment there is no
  evidence for any of them, each beside a fabricated placeholder, and a typed `planBudget`
  is indistinguishable in the DB from a considered choice while *suppressing* the derived
  recommendation downstream. Do not rebuild it. The wizard is Campaign Type & Objective →
  Basics.
- **Cross-source analytics dashboard and Shopify commerce ingest** — `adpilot` deleted
  these deliberately; don't resurrect them.
- **`lib/keywords/catalogue-freshness.ts`'s UI** — the nudge and both re-crawl affordances
  were removed on request; the module was kept with no caller. Port it only if you build a
  reader for it, and if you don't, don't port it — the reference has been bitten by
  dead-code-with-zero-callers before.

### Shared conventions to carry over from BOTH (these are cheap to keep and expensive to relearn):
- `_id` as string UUID, `serializeDoc()`/`serializeDocs()` mapping `_id`→`id` before
  every JSON response (**with §3.2.3's deny-list and the connection allow-list**),
  `toSetUnset()` for clearing optional fields (`$set: null` is silently dropped by
  Mongoose — don't rediscover this).
- The recurring **"verify-and-repair" pattern**: for any new optional Mongoose field,
  write it, read it back, and if the compiled-model-cache dropped it, repair through
  the native driver (`Model.collection.bulkWrite`) instead of the schema-bound API.
  Both reference apps hit this same silent-drop bug independently four+ times each
  (`keywords.source`, `shoppingFeedSnapshot`, `productsSyncedAt`, `collectionRefs`).
  **Bake the pattern into a shared helper in this project from day one**, and note the
  reference's own judgement call: a field whose absence degrades *toward* visibility may
  not need the repair, and that reasoning should be recorded per field rather than applied
  blindly.
- **"Derive from real data or return null"** — the budget-check, AOV, product-category
  and trust-signal modules in both reference apps all follow this rule: never
  fabricate a placeholder number/value, state a basis line when a value is derived,
  and refuse (not guess) when there's nothing to derive from. Keep this discipline
  everywhere in this build, especially now that a Workspace might have no crawl data
  yet, no products yet, no spend history yet. Carry the two-voice convention with it:
  ✨ `derived` says what it came from, ⓘ `assumed` says nothing was measured — and never
  present one in the other's voice.
- **Unset is never zero.** A derivation returns a number or a reason, never `0` as a
  stand-in and never `NaN`. The reason renders visibly, not in a tooltip.
- **Sample-size / significance gates before the optimizer acts** —
  `lib/optimizer/significance.ts`'s `MIN_ENTITY_IMPRESSIONS` / `MIN_ENTITY_CLICKS`,
  imported from the stats layer rather than re-declared. Copy the discipline into this
  project's optimizer from the start — `adpilot`'s changelog shows what happens when you
  ship without it (a live campaign paused off 8 clicks, a store's own product terms
  excluded off 1 click each).
- **A failed read is never a finding** — `conversion-health.ts` and
  `campaign-presence.ts`'s `unknown`/`not_configured` states block nothing and
  recommend nothing. Apply this same discipline to every per-workspace credential
  read (§3.2.4).
- **One implementation per rule.** Both changelogs are largely a record of what happens
  otherwise: four disagreeing budget checks, two keyword scorers, two copy generators, two
  "which statuses can launch" lists. When a second caller needs the same judgement,
  extract it — and keep the *tie-breaks* separate where they genuinely differ.

---

## 5. Workspace lifecycle (build this flow exactly, per the attached diagram doc)

1. **Sign up** → NextAuth credentials account created. No Workspace yet.
2. **Create Workspace** = name a business + enter its URL (validated per §3.7).
3. **Crawl** the URL (Firecrawl) → detect niche + `businessKind` (ecommerce vs
   services) — reuse `google-adsPilot`'s crawl/niche/seed pipeline, scoped to this
   Workspace. Branding is **advisory**, not a hard activation requirement — the reference
   made that call on 2026-08-27 after a store that could never be activated produced a
   permanent loop with nothing to click.
4. **Connect Google Ads?** (optional, can skip and do later from Workspace Settings)
   - OAuth for `adwords` only → pick Customer ID → cache currency/timezone/name.
   - Merchant Center is **not** part of this step. It is offered later, incrementally,
     when Shopping/PMax is wanted (§3.3.3).
5. **Connect Meta?** (optional, independent of the Google step)
   - OAuth → pick Ad Account → pick Page.
6. **Workspace goes live.** Dashboard, keyword pool, and every subsequent screen are
   scoped to this Workspace only.
7. **"Add another business"** re-enters step 2 for a second, fully independent
   Workspace under the same login. A **Workspace switcher** in the top nav is
   required — this doesn't exist in either reference app (they're single-store) and
   is new UI surface.

Campaign creation inside a Workspace re-checks "what's connected" at the moment the
modal opens (not cached from onboarding) — a Workspace can connect Merchant Center
*after* onboarding, and the campaign-type picker must reflect that live, using the
same `available`/`reason` card pattern already built in `google-adsPilot`'s
`CampaignCreationModal`. The disabled card renders whatever `campaignTypeAvailability`
returned; it never re-decides the rule, so the reason shown and the reason computed
cannot drift.

### 5.1 Connection state machine, and the disconnect warning

```
absent ──connect──▶ connected ──API error──▶ error ──reconnect──▶ connected
                        │                      │
                        └──user disconnect─────┴──▶ revoked ──reconnect──▶ connected
```

| State | Campaign types offered | UI |
|---|---|---|
| `absent` | none for that platform | "Connect Google Ads" / "Connect Meta" |
| `connected`, no `merchantCenterId` | Search only; Shopping/PMax disabled **with the reason inline** | "Connect Merchant Center to enable Shopping" |
| `connected` + `merchantCenterId` + `content` granted | Search, Shopping, PMax | — |
| `connected` + `merchantCenterId` but `content` **not** granted | Search only; Shopping/PMax disabled naming the missing authorization | "Authorize product feed access" |
| `error` | none; existing campaigns show a read-failure banner, **not** a finding about the account | "Reconnect" + the classified reason |
| `revoked` | none | "Reconnect" |

**The disconnect warning is mandatory, and it must be shown before the action, not after.**

Deleting the credentials does not stop the campaigns. A live Google Ads or Meta campaign
**keeps serving and keeps spending the merchant's money** after disconnection, and with the
refresh token deleted the app can no longer pause it, adjust its budget, or read its
performance. The confirmation must say exactly that, name how many live campaigns the
Workspace currently has, and offer to **pause them first** while the credentials still
exist. Same warning, same "pause first" offer, on Workspace deletion (§5.2).

This is the single most user-harmful gap in revision 1 of this spec: it required
credentials to be deleted on disconnect (correctly) and never said what that does to a
running campaign.

### 5.2 Workspace deletion

Mongo cascades nothing, and both reference projects learned this the hard way — hence
`lib/db/cascade.ts` and the standing rule to never use a bare `Model.deleteOne()`. There
is an explicit `deleteWorkspaceCascade(workspaceId)` and it is the only deletion path.

1. **Warn** (§5.1): live campaigns keep serving; offer to pause them first, while
   credentials still exist.
2. Best-effort **revoke**, then **delete** every encrypted credential and the cached
   `accountName`.
3. Delete every workspace-owned document: store profile, crawls, keyword pool, pipelines,
   products, keywords, images, ad copy and variants, campaigns, ad groups, ads, audiences,
   reports, recommendations, optimizer logs, decision logs, change logs, feed snapshots,
   store-facts cache, templates.
4. Delete the Workspace's S3 prefix.
5. Cancel and drain queued jobs for the Workspace; the worker refuses a job whose
   Workspace no longer exists.
6. **Retain only what is legally or operationally necessary, and name it here:** the
   security audit log (§3.6.4) for 24 months — it is the record of who authorized and
   revoked what, and it holds no Google-authored data — plus billing records if and when
   §6's deferred billing lands. **Nothing Google- or Meta-authored is retained.**
7. Soft-delete window: `deletedAt` set, hard delete after **7 days**, so an accidental
   deletion is recoverable. Credentials are destroyed **immediately at step 2**, not at
   the end of the window — a recovered Workspace requires a reconnect, which is the
   correct trade.

---

## 6. Explicit v1 scope

**In scope:**
- Multi-workspace account structure as above, single owner per workspace
- The §3.0 tenancy invariants and their enforcement (repository layer + lint rule)
- Per-workspace OAuth connect/reconnect/disconnect for both platforms, with §3.3.2
  request integrity and §3.3.1 least-privilege scopes
- AES-256-GCM encrypted credential storage with `keyVersion` rotation support
- Google Ads: Search always, Shopping/PMax gated on Merchant Center **and** on the
  `content` consent — full onboarding→keywords→copy→launch→optimizer flow ported from
  `google-adsPilot`
- Meta Ads: campaigns/ad sets/ads, creative, gated on Meta connection — ported from
  `adpilot`, rebuilt on per-workspace OAuth credentials
- Workspace switcher, Workspace Settings (connections, danger zone/delete) with the §5.1
  disconnect warning and the §5.2 cascade
- BullMQ with a real worker, §3.6 job rules, and per-workspace rate limits and cost
  ceilings
- Retention enforcement for every window in §3.5.4
- The §3.6.4 audit log

**Launch prerequisites — not features, but the build is not shippable without them (§8):**
- Google Ads API access level appropriate to multi-tenant operation (V1)
- OAuth app verification for the scopes actually requested (V2)
- Required Minimum Functionality review (V3)
- Meta App Review / Business Verification for `ads_management` (V8)

**Explicitly deferred (do not build now, don't leave half-built stubs either):**
- Billing/plans/seats/Stripe — build the product with no gate; add later
- Team members / roles within a Workspace — single owner only for now, but design
  the `Workspace.ownerId` field so adding a `members[]` array later isn't a schema
  migration nightmare. **The concrete requirement is invariant 2**: authorize through
  `assertWorkspaceAccess` from day one and never inline the owner predicate.
- Persisted search-term history and any search-term trend (§3.5.3, blocked on §8 V4)
- Any cross-workspace benchmark, aggregate or shared-learning feature
- Google login as a human auth provider
- Native Google Lead Form assets (the reference scoped these out; Leads means objective +
  lead-category conversion bidding over the advertiser's own tracking)
- Cross-source analytics dashboard, Shopify commerce ingest

---

## 7. How to actually execute this in Claude Code

Both reference projects got to their current state through dozens of small,
independently-verified phases, each documented with root cause, fix, and live
verification — not one big bang. Follow the same discipline here.

**Step 0 — before any code that persists platform data: open the §8 verification
register.** Every `VERIFY BEFORE IMPLEMENTATION` item that gates a design decision must be
resolved, and its answer recorded in `adpilot-saas/CLAUDE.md`, before the schema that
depends on it is written. `VERIFY BEFORE LAUNCH` items may be pursued in parallel with the
build but block go-live.

1. **First task: scaffold the project and write `adpilot-saas/CLAUDE.md`.** Model it
   on the two reference `CLAUDE.md` files' structure (Project Overview, Tech Stack,
   Database Schema, API Routes, File Structure, Business Logic Rules, Constraints &
   Gotchas) but for *this* project's actual multi-tenant schema — **plus three sections
   neither reference needed**: `TENANCY INVARIANTS` (§3.0), `GOOGLE & META DATA POLICY`
   (§3.2–§3.7, including the classification table as a normative reference and the
   never-list), and the `VERIFICATION REGISTER` (§8, live, with each item's current
   status). This becomes the living doc you append changelog entries to as you build,
   exactly as both reference projects did.
2. **Second: the multi-tenant core, and nothing else** — User/Workspace models, the
   repository layer and lint rule, `assertWorkspaceAccess`, the encryption helper with
   `keyVersion` + AAD, the connection models, `toPublic*Connection` serializers with the
   deny-list, the audit log, NextAuth, Workspace CRUD + switcher, `deleteWorkspaceCascade`,
   `assertPublicHttpUrl`. **No ad-platform feature is touched until this is right.**
   Nothing downstream works without it, and every downstream feature would otherwise be
   written against the wrong credential model.
3. **Third: the OAuth layer** — Google Ads connect (`adwords` only) with signed
   workspace-bound `state` + nonce + PKCE, the live account picker, cached account context,
   the reconnect and disconnect flows with the §5.1 warning, and the connection state
   machine driving `available`/`reason`. Verify the whole lifecycle — including a revoked
   token degrading correctly and *not* falling back — before building anything that uses a
   credential.
4. **Fourth: the queue** — BullMQ with a real worker, §3.6 job rules, atomic claims,
   per-workspace rate limits and cost ceilings, and the retention cron. Both reference
   projects flagged the queue as future work and never built it; every long operation from
   here on depends on it existing.
5. **Fifth: Google Ads path only, end to end, one Workspace shape at a time** —
   onboarding → keywords → copy → launch → basic optimizer, for a Search-only
   (no-Merchant-Center) Workspace first, then extend to Shopping/PMax with the incremental
   Merchant Center consent. This mirrors testing against both the Fabcode-shaped and
   Pixelfex-shaped accounts described in the multi-tenant doc. Build against the shared
   `lib/copy/phrase.ts` / `lib/creative/concepts.ts` modules from the start (§4.1).
6. **Sixth: Meta Ads path**, on top of the same Workspace/connection model, against the
   §4.1 decisions — one creative vocabulary, no auto-pause.
7. **At every phase**: state what was verified and how (unit tests + a live check against
   a real test Workspace, same as both reference `CLAUDE.md` files do), and state
   explicitly what was *not* yet exercised — don't claim more than was checked.
   Two live-verification rules the reference learned painfully and this project inherits:
   **a concurrent dev server is an actor on the database**, and **a cleanup that deletes by
   id must never run against a record someone may be using** — restore what was there, or
   leave the rows.

---

## 8. Verification register — Google and Meta policy items

**Do not invent policy conclusions, and do not proceed on an assumption.** Each item below
names the documentation that must be read, what the answer changes, and what to do in the
meantime. Record the answer and its date in `adpilot-saas/CLAUDE.md`; an unanswered item
stays open in that file, not in someone's memory.

| # | Item | Check against | What the answer changes | Until then |
|---|---|---|---|---|
| **V1** | **Google Ads API access level for multi-tenant operation.** `VERIFY BEFORE LAUNCH` | Google Ads API access-levels documentation; developer-token application requirements and any associated review | Whether the developer token can serve many advertiser accounts at production volume, and what the daily operation allowance is (which §3.6.5's counters are sized against) | Build against the token you have; instrument per-Workspace and total operation counts from day one so the application can be made with real figures |
| **V2** | **OAuth app verification** for requesting `adwords` (and `content`) from third-party merchants with a public consent screen | Google OAuth 2.0 verification policy; sensitive vs restricted scope classification; brand verification requirements | Consent-screen presentation, whether a security assessment applies, and lead time before public sign-up | Develop with test users on an unverified app; do not open public sign-up |
| **V3** | **Required Minimum Functionality (RMF)** for a Google Ads API tool | Google Ads API RMF policy | Whether the v1 feature set as scoped in §6 is compliant, and what must be added | Review §6 against RMF before step 5 completes, not after |
| **V4** | **Persisting raw search-term data.** `VERIFY BEFORE IMPLEMENTATION` | Google Ads API Terms of Service on use, storage and caching of Google Ads data; Google API Services User Data Policy, including Limited Use | Whether `searchTermMetrics`, raw candidate term lists, and a search-term trend may be persisted at all, and under what retention | §3.5.3 stands: search-term mining is a live read, only the applied/dismissed decision is stored, in normalized form. **Design no persistent storage for raw search terms.** |
| **V5** | **Reading the Merchant Center link from Google Ads.** `VERIFY BEFORE IMPLEMENTATION` | Google Ads API reference for the current API version; version deprecation schedule | Whether auto-detect is possible at all, which resource exposes it, and which scope it needs | Ship manual entry for `merchantCenterId`. A failed or unavailable auto-detect degrades to `unknown`, which blocks nothing |
| **V6** | Storing parsed **Keyword Planner CSV** rows the merchant uploads | Keyword Planner / Google Ads API data-use terms | Whether the parsed rows may be stored and re-displayed, and for how long | Both references store them; keep the behaviour but treat the retention window as provisional |
| **V7** | Persisting **demographic breakdowns** (age, gender), if ever proposed | Google Ads API ToS; Google API Services User Data Policy | Whether a persisted demographic table is permissible | `AVOID`. Not built. Do not resurrect the deleted Meta analytics breakdown tables |
| **V8** | **Meta App Review / Business Verification** for `ads_management`, `pages_show_list`, `business_management`. `VERIFY BEFORE LAUNCH` | Meta Platform Terms; Meta Developer Policies; App Review requirements | Whether the Meta path can serve third-party advertisers, and lead time | Develop with app-role users; the Meta path (step 6) does not open publicly before this clears |
| **V9** | Merchant Center / Merchant API terms as they apply to reading another business's feed on their behalf | Google Merchant Center Terms of Service; Merchant API terms | Any additional constraint on §3.5.2 item 45's derived snapshot | Derived-only snapshot as specified; no offer rows persisted |
| **V10** | Any future **cross-workspace** aggregate, benchmark or shared-learning feature | Google Ads API ToS; User Data Policy; Merchant Center ToS | Whether such a feature is permissible at all | Prohibited by invariant 5. Not built. Raising it reopens this item |

Two things that are **not** in this register because they are engineering decisions this
spec has already made, not policy questions: the retention windows in §3.5.4, and the
auto-pause decision in §4.1. Both are argued in place and both are reversible.

Advertising **content** policy (what an ad may claim) is a separate concern from API data
policy and is already handled by the ported groundedness/trust-signal/policy-review layer
— keep that layer's own discipline, including that it is advisory and a human can override
it, and that a fabricated claim is blocked rather than flagged where the check is
deterministic.

---

## 9. First message to send Claude Code, verbatim

> Read `adpilot/CLAUDE.md` and `google-adsPilot/CLAUDE.md` in full, then read this
> spec (`ADPILOT_SAAS_BUILD_SPEC.md`) in full — §3 and §8 especially. Do not write any
> code yet. Come back with: (1) the file list and module boundaries for §7 step 1 and
> step 2, (2) the proposed `adpilot-saas/CLAUDE.md` including its `TENANCY INVARIANTS`,
> `GOOGLE & META DATA POLICY` and `VERIFICATION REGISTER` sections, (3) the encryption
> envelope and `assertWorkspaceAccess` signatures you intend to use, and (4) anything in
> this spec that still conflicts with something you found in the reference `CLAUDE.md`
> files. Do not modify either reference project. Do not design persistent storage for
> anything §3.5.2 marks `VERIFY` or `AVOID`.
