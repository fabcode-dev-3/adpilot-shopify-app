import type { ReactNode } from "react";
import { SiteFonts, SiteFooter, SiteHeader } from "./SiteChrome";
import styles from "./landing.module.css";
import { META_ADS_ENABLED } from "@/lib/ui/features";

// ─────────────────────────────────────────────────────────────────────────────
// THE PRIVACY POLICY PAGE (`/privacy`), in the landing page's design (custom CSS is allowed in
// components/landing/** only; eslint-rules/polaris-only.mjs).
//
// EVERY STATEMENT DESCRIBES THE APP AS BUILT (verified against the code on 2026-12-10, and against
// CLAUDE.md §5 S5, §6 and the data-retention tables): what is stored (the models), what is sent to
// which provider (lib/**), the one cookie (/oauth/launch), the retention windows
// (lib/queue/retention.ts) and the uninstall/erasure behaviour (S5). When the app changes, change
// this page in the same commit.
//
// WHAT THIS PAGE DOES NOT INVENT: the publisher's name, contact email, postal address and effective
// date come from settings (PRIVACY_COMPANY_NAME, PRIVACY_CONTACT_EMAIL, PRIVACY_POSTAL_ADDRESS,
// PRIVACY_POLICY_EFFECTIVE_DATE). Until the email and date are set, the page says plainly that it is
// a draft. A few statements are COMMITMENTS rather than code facts (staff access, the 30-day backup
// limit, the AI providers' terms): they are listed in RELEASE.md and must be true before this is
// published. Not legal advice; have it reviewed.
// ─────────────────────────────────────────────────────────────────────────────

export interface PrivacyFacts {
  /** The publisher's name, or null when not configured. */
  companyName: string | null;
  /** The privacy contact address, or null when not configured. */
  contactEmail: string | null;
  /** A postal address, if the publisher wants one shown. */
  postalAddress: string | null;
  /** The date the policy takes effect, as written, or null when not configured. */
  effectiveDate: string | null;
}

const ALL_SECTIONS = [
  ["who", "Who we are"],
  ["collect", "What we collect and why"],
  ["not-collected", "What we do not collect"],
  ["use", "How we use information"],
  ["google", "Google user data"],
  ["meta", "Meta platform data"],
  ["share", "Who we share it with"],
  ["cookies", "Cookies and browser storage"],
  ["retention", "How long we keep it"],
  ["deletion", "Uninstalling and deleting your data"],
  ["security", "Security"],
  ["rights", "Your rights"],
  ["children", "Children"],
  ["changes", "Changes to this policy"],
  ["contact", "Contact"],
] as const;

// Meta Ads is switched off (lib/ui/features.ts): its section is left out of the policy and the numbering.
const SECTIONS = ALL_SECTIONS.filter(([id]) => META_ADS_ENABLED || id !== "meta");

function Section({ id, children }: { id: (typeof ALL_SECTIONS)[number][0]; children: ReactNode }) {
  const index = SECTIONS.findIndex(([key]) => key === id);
  return (
    <section id={id} className={styles.policySection}>
      <h2 className={styles.policyH2}>
        <span className={styles.policyNum}>{index + 1}</span>
        {SECTIONS[index][1]}
      </h2>
      {children}
    </section>
  );
}

function Rows({ items }: { items: ReadonlyArray<readonly [string, string]> }) {
  return (
    <dl className={styles.rows}>
      {items.map(([term, text]) => (
        <div key={term} className={styles.row}>
          <dt className={styles.rowTerm}>{term}</dt>
          <dd className={styles.rowDesc}>{text}</dd>
        </div>
      ))}
    </dl>
  );
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** "The effective date has", "The contact address has" or "The contact address and the effective date have". */
function missing(email: string | null, date: string | null): string {
  if (!email && !date) return "The contact address and the effective date have";
  return email ? "The effective date has" : "The contact address has";
}

export function PrivacyPolicy({ facts }: { facts: PrivacyFacts }) {
  const email = facts.contactEmail && EMAIL.test(facts.contactEmail) ? facts.contactEmail : null;
  const who = facts.companyName ?? "the AutoAds AI team";
  const draft = !email || !facts.effectiveDate;
  const contact = email ? <a href={`mailto:${email}`}>{email}</a> : <strong>the contact address, to be added before this policy takes effect</strong>;

  return (
    <div className={styles.page}>
      <SiteFonts />
      <SiteHeader onLanding={false} />

      <main>
        <section className={styles.policyHero}>
          <div className={styles.container}>
            <span className={styles.eyebrow}>
              <span className={styles.dot} />
              Privacy Policy
            </span>
            <h1 className={styles.policyTitle}>How AutoAds AI handles your information</h1>
            <p className={styles.policyMeta}>
              What the app collects from your store and your {META_ADS_ENABLED ? "Google and Meta accounts" : "Google account"}, why, who it is shared with, how
              long it is kept, and how to have it deleted.
              {facts.effectiveDate ? ` Effective ${facts.effectiveDate}.` : ""}
            </p>
            {draft ? (
              <p className={styles.draftNote} role="note">
                <strong>Draft.</strong> {missing(email, facts.effectiveDate)} not been added yet, so this policy is not in
                force.
              </p>
            ) : null}

            <div className={styles.glance}>
              <div className={styles.glanceCard}>
                <p className={styles.glanceTitle}>Products only</p>
                <p className={styles.glanceText}>AutoAds AI reads your products. It never asks for customer or order data.</p>
              </div>
              <div className={styles.glanceCard}>
                <p className={styles.glanceTitle}>Your accounts, encrypted</p>
                <p className={styles.glanceText}>
                  {META_ADS_ENABLED ? "Google and Meta connections are" : "Your Google connection is"} encrypted and belong
                  {META_ADS_ENABLED ? "" : "s"} to your store alone.
                </p>
              </div>
              <div className={styles.glanceCard}>
                <p className={styles.glanceTitle}>Nothing sold, no trackers</p>
                <p className={styles.glanceText}>We do not sell information, and use no analytics or advertising trackers.</p>
              </div>
              <div className={styles.glanceCard}>
                <p className={styles.glanceTitle}>Deleted when you leave</p>
                <p className={styles.glanceText}>Uninstalling removes the connections at once and your data afterwards.</p>
              </div>
            </div>
          </div>
        </section>

        <div className={`${styles.container} ${styles.policyLayout}`}>
          <aside className={styles.toc}>
            <p className={styles.tocTitle}>On this page</p>
            <nav aria-label="On this page">
              <ol className={styles.tocList}>
                {SECTIONS.map(([id, title], index) => (
                  <li key={id}>
                    <a href={`#${id}`}>
                      {index + 1}. {title}
                    </a>
                  </li>
                ))}
              </ol>
            </nav>
          </aside>

          <div className={styles.policyBody}>
            <Section id="who">
              <p>
                AutoAds AI (&ldquo;the app&rdquo;, &ldquo;we&rdquo;) is an app for Shopify merchants that helps them plan, check,
                launch and follow {META_ADS_ENABLED ? "Google Ads and Meta Ads" : "Google Ads"} campaigns. It is provided by {who}.
              </p>
              <p>
                This policy covers the app when it is used inside the Shopify admin and this website. Each store that
                installs the app is kept completely separate from every other store.
              </p>
            </Section>

            <Section id="collect">
              <p>The app handles the following information, only to provide the features you use.</p>
              <Rows
                items={[
                  [
                    "Store details",
                    "Your shop's Shopify address, name, public website address and currency, provided by Shopify. Used to identify your store and show its details.",
                  ],
                  [
                    "Product catalogue",
                    "Product titles, descriptions, handles and links, prices, images (links and alt text), status and stock counts, read through Shopify's read_products permission. Used to build ads from your own products.",
                  ],
                  [
                    "Your storefront",
                    "Text from the public pages of your own online store. Used to learn what you sell, so keywords and ad copy match the real thing.",
                  ],
                  [
                    "Connection credentials",
                    META_ADS_ENABLED
                      ? "A Shopify access token, a Google refresh token and a Meta access token, stored encrypted, plus the ad account, Page and Pixel you choose (names, ids, currency, time zone). Used to act on your behalf, only for your store."
                      : "A Shopify access token and a Google refresh token, stored encrypted, plus the Google Ads account and Merchant Center account you choose (names, ids, currency, time zone). Used to act on your behalf, only for your store.",
                  ],
                  [
                    "What you build",
                    META_ADS_ENABLED
                      ? "Campaigns, keywords, ad copy, images, settings and launch records, and the results of your campaigns that we read from Google and Meta for your connected accounts."
                      : "Campaigns, keywords, ad copy, images, settings and launch records, and the results of your campaigns that we read from Google for your connected account.",
                  ],
                  [
                    "Assistant conversations",
                    "Your questions and the answers, and, only when you allow it, the text of the page you asked from.",
                  ],
                  [
                    "Security and usage records",
                    "Records of connecting, disconnecting, launching and changing things (with an opaque Shopify user identifier, not your name or email), background-job records, and usage counters for fair-use limits and cost caps.",
                  ],
                ]}
              />
            </Section>

            <Section id="not-collected">
              <ul>
                <li>
                  <strong>Shopify customer or order data.</strong> The app does not request access to it, and Shopify&apos;s
                  mandatory customer-data requests are answered without storing anything.
                </li>
                <li>
                  <strong>Profile details from {META_ADS_ENABLED ? "Google or Meta" : "Google"}</strong> (name, email address, profile picture). Connecting an
                  ad account does not ask for them.
                </li>
                <li>
                  <strong>Payment card details.</strong>
                </li>
                <li>
                  <strong>Information about your store&apos;s visitors.</strong> This website and the app use no analytics,
                  advertising or tracking tools.
                </li>
              </ul>
            </Section>

            <Section id="use">
              <p>
                We use the information to provide the features you ask for, to keep the service secure and within fair-use
                limits, and to help you if you contact us. We do not sell your information, and we never use one store&apos;s
                information to benefit another.
              </p>
              <p>
                <strong>AI processing.</strong> To write copy, review it, generate images and answer your questions, the
                app sends the relevant parts of your own store and campaign information to AI providers: Anthropic for
                text, and Replicate for images (the description of the picture wanted and, if you choose one, the product
                photo it starts from). The information is used only to produce the result you asked for.
              </p>
            </Section>

            <Section id="google">
              <p>
                AutoAds AI&apos;s use and transfer to any other app of information received from Google APIs adheres to the{" "}
                <a href="https://developers.google.com/terms/api-services-user-data-policy" target="_blank" rel="noopener noreferrer">
                  Google API Services User Data Policy
                </a>
                , including the Limited Use requirements.
              </p>
              <ul>
                <li>
                  Access is requested for Google Ads, and for Google Merchant Center only if you turn on Shopping or
                  Performance Max campaigns.
                </li>
                <li>
                  Google user data is used only to provide the Google Ads features you request. It is not sold, not used for
                  advertising or profiling, and not used to develop, improve or train generalised AI or machine-learning
                  models.
                </li>
                <li>
                  Our staff do not read your Google account data, except where you ask us for support or where required by
                  law or for security.
                </li>
              </ul>
            </Section>

            {META_ADS_ENABLED ? (
              <Section id="meta">
                <p>
                  Information received from Meta is used only to provide the Meta Ads features you request and is handled in
                  line with Meta&apos;s Platform Terms. The permissions requested are used to create and manage your ads, to list
                  the ad accounts and Pages you can use, and to attach an ad to your Page. It is not sold or used for
                  advertising or profiling.
                </p>
              </Section>
            ) : null}

            <Section id="share">
              <p>These providers process information only to run the service for us:</p>
              <Rows
                items={[
                  [
                    "Hosting and storage",
                    "Vercel (the app), Render (background processing), MongoDB Atlas (database), a managed Redis service (job queue) and Cloudinary (images).",
                  ],
                  [
                    "AI and data services",
                    "Anthropic (text), Replicate (images), Firecrawl (reading your own storefront) and DataForSEO (keyword data; only keyword phrases are sent).",
                  ],
                  [
                    "Platforms you connect",
                    META_ADS_ENABLED
                      ? "Google and Meta, to create and manage your campaigns, and Shopify, to read your products."
                      : "Google, to create and manage your campaigns, and Shopify, to read your products.",
                  ],
                ]}
              />
              <p>
                We may also disclose information where the law requires it, or to protect the service and its users. We do
                not sell personal information.
              </p>
            </Section>

            <Section id="cookies">
              <p>
                This website and the app set no advertising or analytics cookies. When you connect {META_ADS_ENABLED ? "Google or Meta" : "Google"}, one
                short-lived security cookie (about 10 minutes) is set on our domain to make sure the connection is completed
                in the browser that started it. It holds only a one-way hash and is removed when the connection finishes.
              </p>
              <p>
                Inside the Shopify admin the app may keep small, non-personal preferences in your browser&apos;s session or
                local storage, such as whether the assistant may read the page. If you type your store address on the
                landing page, it is used only in your browser to open your Shopify admin; it is not sent to us. Our hosting
                provider records standard technical request logs (such as IP address and time) to run and secure the
                service.
              </p>
            </Section>

            <Section id="retention">
              <Rows
                items={[
                  ["Connection credentials", "Until you disconnect or uninstall. Then destroyed immediately."],
                  ["Your store's data and builds", "While AutoAds AI is installed on your store."],
                  ["Assistant conversations and campaign result snapshots", "13 months."],
                  ["Change history (what the app changed on your accounts)", "24 months, while installed."],
                  ["Settled recommendations", "90 days."],
                  ["Background-job records and usage counters", "30 days and 13 months."],
                  ["Database backups", "No more than 30 days."],
                ]}
              />
              <p>After you uninstall, the next section applies.</p>
            </Section>

            <Section id="deletion">
              <ul>
                <li>
                  <strong>On uninstall,</strong> your {META_ADS_ENABLED ? "Shopify, Google and Meta" : "Shopify and Google"} credentials are destroyed immediately ({META_ADS_ENABLED ? "Google and Meta tokens are" : "the Google token is"}{" "}
                  also revoked where possible) and background work for your store stops.
                </li>
                <li>
                  <strong>When Shopify sends its data-erasure request</strong> (about 48 hours after uninstall), all of your
                  store&apos;s data is deleted, including images and security records. We keep only a non-identifying deletion
                  receipt.
                </li>
                <li>
                  <strong>If that request never arrives,</strong> a daily job deletes the data of any store uninstalled more
                  than 25 days ago.
                </li>
                <li>
                  <strong>If you reinstall first,</strong> your data is kept, but you must connect {META_ADS_ENABLED ? "Google and Meta" : "Google"} again.
                </li>
              </ul>
              <p className={styles.callout}>
                Ads that are already running keep running on your {META_ADS_ENABLED ? "Google and Meta accounts" : "Google account"}. Without credentials AutoAds AI can
                no longer pause or change them, so manage them in {META_ADS_ENABLED ? "Google Ads or Meta Ads Manager" : "Google Ads"}.
              </p>
              <p>You can also ask us to delete your data at any time by contacting {contact}.</p>
            </Section>

            <Section id="security">
              <p>
                Connection tokens are encrypted at rest with versioned keys, bound to your store and to the specific field.
                Traffic uses HTTPS. Every request is checked against your Shopify session, a store&apos;s data is only read inside
                that store&apos;s own session, and credentials are never sent to the browser or written to logs. No system is
                perfectly secure: if you find a problem, please tell us.
              </p>
            </Section>

            <Section id="rights">
              <p>
                Depending on where you live, you may have the right to access, correct, delete, restrict or object to the use
                of information about you, and to receive a copy. The app holds business information about your store, so
                requests are made by the store&apos;s owner or staff. Contact us and we will respond within the time the law
                allows. You may also complain to your local data-protection authority.
              </p>
            </Section>

            <Section id="children">
              <p>AutoAds AI is a business tool for merchants. It is not directed at children.</p>
            </Section>

            <Section id="changes">
              <p>
                We will post changes on this page and update the effective date, and take reasonable steps to tell merchants
                about significant changes.
              </p>
            </Section>

            <Section id="contact">
              <p>
                Questions about this policy or your information: {contact}.
                {facts.postalAddress ? ` Postal address: ${facts.postalAddress}.` : ""}
              </p>
              <p>Provided by {who}.</p>
            </Section>
          </div>
        </div>
      </main>

      <SiteFooter />
    </div>
  );
}
