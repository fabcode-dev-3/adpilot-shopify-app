# Privacy Policy — DRAFT (SUPERSEDED 2026-12-10 by the page at `/privacy`: `components/landing/PrivacyPolicy.tsx`)

> Kept for reference only. Edit the page, not this file.

> **Before publishing:** replace every `[PLACEHOLDER]`, have it reviewed by someone qualified, and make sure each statement is still true on the day you publish. The data and retention statements below describe how the app is built (see `CLAUDE.md`). Items marked **(confirm)** describe production settings that do not exist yet, and items marked **Commitment** are promises you must be willing to keep.

**AutoAds AI** ("the app") is provided by **[COMPANY NAME]** ("we"). Contact: **[PRIVACY CONTACT EMAIL]**. Effective: **[DATE]**.

## 1. What the app does
AutoAds AI helps a Shopify merchant plan, create and manage Google Ads and Meta (Facebook/Instagram) ad campaigns for their own store. It runs inside the Shopify admin. Each store that installs the app is kept completely separate from every other store.

## 2. What we collect and why

| Data | Source | Why |
|---|---|---|
| Shop domain, shop name, primary domain, currency | Shopify | To identify the store and show its details |
| Product information (titles, descriptions, images, prices, status) — the scope is `read_products` | Shopify | To build ads from the merchant's own products |
| Text read from the merchant's **own storefront** pages | The store's public website | To understand the business and ground ad copy in real claims |
| Shopify access token | Shopify | To read the catalogue (stored encrypted) |
| Google Ads connection: a refresh token (stored encrypted), the chosen account id, account name, currency, time zone; ad, keyword and campaign data for that account | Google, with the merchant's consent | To create and manage the merchant's Google Ads campaigns |
| Meta connection: an access token (stored encrypted), the chosen ad account, Page and Pixel ids and names; campaign and performance data | Meta, with the merchant's consent | To create and manage the merchant's Meta campaigns |
| Campaigns, keywords, ad copy, images and reports the merchant builds in the app | The merchant, the AI, the ad platforms | To run the product |
| Assistant conversations and the page text the merchant chooses to send with a question | The merchant | To answer questions; kept 13 months, then deleted |
| Security audit records (what was connected, launched, changed) | The app | Security and accountability |

**We do not collect or store Shopify customer or order data**, and the app does not ask for access to it. The mandatory Shopify customer-data webhooks are answered without storing anything.
We do not collect Google or Meta user profile information (name, email, picture): connecting an ad account does not request it.

## 3. Google user data
The app's use and transfer of information received from Google APIs adheres to the **Google API Services User Data Policy, including the Limited Use requirements**. Google data is used only to provide the Google Ads features the merchant asked for, is not sold, and is not used for advertising, profiling or AI model training. **[Commitment to confirm — this is a promise about people, not something the code enforces: "Our staff do not read a merchant's Google account data except where the merchant asks us for support, or where required by law or for security."]**

## 4. Meta platform data
Data received from Meta is used only to provide the Meta Ads features the merchant asked for, is not sold, and is handled under Meta's Platform Terms.

## 5. AI processing
To write ad copy, review it, generate images and answer questions, the app sends the merchant's own store and campaign information to AI providers (Anthropic for text; Replicate for images). That information is not used to benefit any other store. **[Confirm each provider's data-use terms before publishing.]**

## 6. Who else handles data (service providers)
Hosting and storage: **Vercel** (the app), **Render** (background worker), **MongoDB Atlas** (database), **[REDIS PROVIDER]** (job queue), **Cloudinary** (images). Processing: **Anthropic**, **Replicate**, **Firecrawl** (reading the store's own website), **DataForSEO** (keyword research). Platforms the merchant connects: **Google** and **Meta**. **(confirm the final list and regions at deployment)**

## 7. Security
Connection tokens are encrypted at rest with versioned keys, bound to the store and field. All traffic uses HTTPS. A store's data is only ever read in that store's own session, and tokens are never sent to the browser or written to logs.

## 8. Retention and deletion
- **When the app is uninstalled:** the Shopify, Google and Meta credentials are destroyed immediately (Google and Meta tokens are also revoked where possible), and background work for the store stops.
- **Within the period Shopify requires** (48 hours after uninstall, via Shopify's data-erasure request): all of the store's data is deleted, including images and audit records. We keep only a **non-identifying deletion receipt**. If the request does not arrive, our daily job deletes the data of any store uninstalled more than **25 days** ago.
- **Backups:** database backups are kept for up to **[30] days** and then expire **(confirm the production setting; it must not exceed the deletion period promised here)**.
- Assistant conversations: 13 months. Campaign performance snapshots: 13 months.
- **Ads already running keep running** on the merchant's Google and Meta accounts after uninstall; once credentials are deleted the app can no longer pause or change them. The merchant can manage them in Google Ads and Meta Ads Manager.

## 9. Your rights
You can ask us to access, correct or delete data we hold about your store by writing to **[PRIVACY CONTACT EMAIL]**; uninstalling the app starts deletion automatically. **[Add the rights and the complaint route that apply in the places you operate — GDPR, CCPA, etc.]**

## 10. Changes and contact
We will post changes here and update the effective date. Questions: **[PRIVACY CONTACT EMAIL]**, **[POSTAL ADDRESS]**.
