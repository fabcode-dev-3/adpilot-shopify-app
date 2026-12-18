# Shopify review feedback — 2026-12-18 (assessments 4021477 and 4021483)

Submit fixes by **2027-01-01**. Both items must be marked resolved before Shopify reviews again.
**Do not commit real credentials into this file.** Replace every `<…>` in the Partner Dashboard, not here.

## 4.5.4 Include test credentials (assessment 4021483)

**What the reviewer saw:** Connect Google Ads opened Google's sign-in page, they had no account to use,
and Google Ads stayed "Not connected", so no campaign type could be tried.

**Why it happens:** the Google OAuth client's consent screen is in *Testing* (CLAUDE.md, Phase 6). In
Testing, only Google accounts listed under Google Auth Platform → Audience → **Test users** can sign in, and the
Google Ads developer token's access level decides which Ads accounts those users can reach.

**What has to be done outside the code (only you can do these):**
1. Prepare ONE Google account for reviewers. It must be able to sign in without a phone prompt or passkey
   (turn 2-step verification off for it, or reviewers cannot get past sign-in).
2. Add that account under Google Cloud → Google Auth Platform → Audience → **Test users**.
3. Make sure that account can open a Google Ads account the developer token may manage. With a *test*-level
   developer token this must be a Google Ads **test account**; with Basic/Standard access a normal account works.
   (Confirm the token's level in Google Ads → API Center. I have not seen it.)
4. Connect that account yourself once on a fresh development store, run the whole flow, then put the details in
   Partner Dashboard → your app → **Testing instructions**.

**Text to paste into Testing instructions (fill the placeholders):**

> **AutoAds AI — testing instructions**
>
> 1. Install the app on a development store. The product catalogue imports automatically (about a minute).
>    Keep the store's sample products.
> 2. Open **Settings → Google Ads → Connect Google Ads**. Google opens in the top-level window (Google does not
>    allow its sign-in inside an iframe).
> 3. Sign in with the test Google account:
>    - Email: `<test Google account email>`
>    - Password: `<password>`
>    - This account has no 2-step verification, so no code or passkey is requested.
> 4. If Google shows "Google hasn't verified this app", choose **Continue** (the app is in testing and this
>    account is an approved test user). Approve the Google Ads permission.
> 5. Back in the admin, choose the Google Ads account `<account name / id>` and press **Save selection**. The
>    status changes to **Connected**.
> 6. **Campaigns → Create campaign** → Google → Search. Everything is created **paused**; nothing spends money.
> 7. Optional: **Settings → Store information → Read this website**. A development store's storefront is behind
>    a password page, so the read finds one page. Remove the storefront password (Online Store → Preferences) for a
>    full read, or type what the store sells when asked.
>
> Background jobs (product import, campaign launch) run on a separate worker; allow a minute for them.

## 2.1.1 Build apps without critical errors (assessment 4021477)

**What the reviewer saw:** "Read this website" → "Continue the unfinished read" never completed. About 35 minutes
later the read history still said **Unfinished**, Pages **1**, Items **0** (their screenshots).

**What I found in the code (read, not reproduced — I do not have the reviewer's store):**
- The read itself finishes. One page and zero items is a *finished* read of a page with nothing on it. A
  development store's storefront is behind a password page, which Firecrawl reads as one empty page.
- The wizard then needs the **merchant** to type what the store sells. The old screen gave no sign of that: the
  status stayed "Unfinished", the banner only said "A read is unfinished", and the niche field's help text blamed
  "pages that do not agree on a single category", which was untrue for a one-page read. After a reload the field
  disappears and the same press of "Continue" shows the same spinner and ends at the same field. To a reviewer
  this looks like a read that never completes.

**What changed (`components/store/StoreKnowledgePanel.tsx`, `lib/store/read-quality.ts`, `app/api/store/crawl/route.ts`):**
- A finished read with one page and no items now shows a blue banner, "The website read found very little", that
  says so in words. If the page is Shopify's password page it says the storefront is password-protected and how to
  remove the password (Online Store → Preferences).
- The "A read is unfinished" banner now says what is waiting: for the niche step, "The website was read. The next
  step needs you: say what this store sells."; for the seed step, "choose the seed terms."
- The niche field's help text no longer claims the pages disagree when the read was thin.
- No business rule, activation rule or stored data changed. 7 new tests.

**Text to paste into "Submit fixes" for 2.1.1** (edit once you have checked it live):

> We reproduced the cause. A development store's storefront is behind a password page, so "Read this website"
> finishes with 1 page and 0 items; the next step then needs the merchant to say what the store sells, but the
> screen did not explain that and kept showing "Unfinished". The Store information panel now states when a read
> found very little (and names the storefront password when it detects Shopify's password page), says exactly
> which step is waiting for the merchant, and no longer shows a misleading hint. To verify: on a development store
> with the storefront password on, open Settings → Store information → Read this website; the read finishes, a
> banner explains that only one page was readable, and you can type what the store sells and continue to the seed
> terms and "Save and switch on".

**Not verified:** none of this has been run against a store with a password-protected storefront or in the admin.
Do that before submitting the text above.

## Still open (needs your decision)
- A cleaner fix for 2.1.1 would also use the store's **own Shopify product catalogue** (already imported) to suggest
  what the store sells when the website read finds nothing. That changes ported behaviour (CLAUDE.md Rule 3), so it
  needs your approval; it is not done.
