import { Icon, type IconName } from "./icons";
import { SiteFonts, SiteFooter, SiteHeader } from "./SiteChrome";
import { META_ADS_ENABLED } from "@/lib/ui/features";
import styles from "./landing.module.css";

// ─────────────────────────────────────────────────────────────────────────────
// THE PUBLIC LANDING PAGE, shown at `/` to anyone who is NOT being loaded by the Shopify admin
// (the entry page forwards the admin's own loads to /app).
//
// STYLE (user decision, 2026-12-10): a modern marketing page in the look of the reference the user
// pointed to (light, Shopify green, Inter, soft glows, rounded shadowed cards, a mockup, a dark closing
// banner). That needs custom CSS, so this folder is the ONE exception to the Polaris-only rule
// (eslint-rules/polaris-only.mjs): its own CSS module (`landing.module.css`), `className`, plain
// <svg> / <img> / <button> / <input>. Nothing in the admin is affected. It reads no store data,
// no session and does not use App Bridge.
//
// COPY: every statement is a FACT ABOUT THE APP AS BUILT (CLAUDE.md), written for a store owner:
// what it does, how it works, what it will and will not do. No statistics, no testimonials, no
// "official"/"partner" wording and no promised results (Shopify's listing rules, requirement 1.1.4):
// keep it that way when editing. The mockup is labelled as an example and shows no numbers. Anything
// not yet true (the App Store listing) shows as "coming soon", never as available. The header and the
// footer (SiteChrome.tsx) link to the privacy policy at /privacy.
// ─────────────────────────────────────────────────────────────────────────────

const FEATURES: ReadonlyArray<{ icon: IconName; title: string; text: string }> = [
  {
    icon: "search",
    title: "Google Ads campaigns",
    text:
      "Build Search campaigns for any store. Shopping and Performance Max are offered when a Google Merchant Center " +
      "account is linked, and App, Local store visits and YouTube campaigns are available as objectives.",
  },
  // Meta Ads is switched off (lib/ui/features.ts): this card is filtered out at render below.
  {
    icon: "megaphone",
    title: "Meta Ads campaigns",
    text:
      "Set up the campaign, audience, placements, schedule and ad for Facebook and Instagram, with single-image or " +
      "carousel ads built from your own products.",
  },
  {
    icon: "list",
    title: "Keyword research",
    text:
      "Combine your own Keyword Planner export, keyword data and ideas drawn from your own store, then choose what " +
      "to bid on and how to group it.",
  },
  {
    icon: "sparkle",
    title: "AI-written copy, grounded in your store",
    text:
      "Headlines, descriptions and ad variants are written from your real products and pages. A claim your site " +
      "does not support, such as a discount, a guarantee or a deadline, is blocked rather than invented.",
  },
  {
    icon: "shield",
    title: "Checks before anything launches",
    text:
      "Each ad group's copy is policy-reviewed before it can launch, and Google validates the whole campaign " +
      "before it is created.",
  },
  {
    icon: "image",
    title: "Images in the right shapes",
    text: "Generate images, upload your own or pick product photos, in the sizes each platform needs.",
  },
  {
    icon: "chart",
    title: "Track and improve",
    text:
      "Daily results, recommendations you can apply, approve or dismiss, and reports. AutoAds AI never pauses a " +
      "campaign for you: you decide.",
  },
  {
    icon: "chat",
    title: "An assistant that knows your campaigns",
    text:
      "Ask what a message means or how a campaign is doing. It works from the page you were on, and any change " +
      "needs your confirmation.",
  },
];

const STEPS: ReadonlyArray<{ title: string; text: string }> = [
  {
    title: "Install from Shopify",
    text: "AutoAds AI asks only to read your products. It does not ask for customer or order data.",
  },
  {
    title: "Connect your ad accounts",
    text:
      (META_ADS_ENABLED
        ? "Sign in to Google and Meta with your own accounts and choose the ad account (and, for Meta, the Page). "
        : "Sign in to Google with your own account and choose the ad account. ") +
      "Connections are encrypted and belong to your store only.",
  },
  {
    title: "Let AutoAds AI read your store",
    text: "Your products and storefront are read to learn what you sell, so keywords and copy match the real thing.",
  },
  {
    title: "Build and review",
    text: "Pick a campaign type, choose keywords, edit the copy and images, and fix anything the checks flag.",
  },
  {
    title: "Launch it paused",
    text:
      "Google validates the campaign and it is created paused. Nothing spends until you turn it on, in the app or " +
      (META_ADS_ENABLED ? "in Google Ads or Meta Ads Manager." : "in Google Ads."),
  },
  {
    title: "Watch and adjust",
    text: "Follow the results, act on recommendations when you agree with them, and ask the assistant when unsure.",
  },
];

const TRUST: ReadonlyArray<{ icon: IconName; title: string; text: string }> = [
  {
    icon: "pause",
    title: "Nothing spends until you say so",
    text:
      "Every campaign is created paused. AutoAds AI never pauses or changes a campaign on its own: it recommends, and " +
      "you apply, approve or dismiss.",
  },
  {
    icon: "shield",
    title: "AI that cannot invent claims",
    text:
      "Copy is written from your real products and pages. A discount, guarantee or deadline your site does not " +
      "support is blocked, and every ad group's copy is policy-reviewed before it can launch.",
  },
  {
    icon: "lock",
    title: "Your data stays yours",
    text:
      "AutoAds AI reads your products only, with no customer or order data. Each store is kept separate, " + (META_ADS_ENABLED ? "Google and Meta " : "Google ") +
      "connections are encrypted, and uninstalling removes the connections immediately and your data afterwards.",
  },
];

const MOCK_STEPS = ["Keywords", "Ad copy", "Images"] as const;
const MOCK_CHECKS = ["Copy matches your store pages", "Policy review passed", "Google accepted it in a validation pass"] as const;

function Tick() {
  return (
    <span className={styles.tick}>
      <Icon name="check" strokeWidth={3.2} />
    </span>
  );
}

export function LandingPage({
  appStoreUrl,
}: {
  /** The App Store listing, once it exists. */
  appStoreUrl: string | null;
}) {
  return (
    <div className={styles.page}>
      <SiteFonts />
      <SiteHeader onLanding />

      <main id="top">
        {/* ── hero ──────────────────────────────────────────────────────── */}
        <section className={styles.hero}>
          <div className={`${styles.container} ${styles.heroInner}`}>
            <div>
              <span className={styles.eyebrow}>
                <span className={styles.dot} />
                Built for Shopify merchants
              </span>
              <h1 className={styles.h1}>
                Create, check and launch {META_ADS_ENABLED ? "Google and Meta" : "Google"} ads <span className={styles.accent}>from your Shopify admin</span>
              </h1>
              <p className={styles.lead}>
                AutoAds AI reads your products and storefront, helps you build {META_ADS_ENABLED ? "Google Ads and Meta Ads" : "Google Ads"} campaigns, checks the
                copy before anything goes live, and creates every campaign paused, so nothing spends until you say so.
              </p>

              <div className={styles.ctaRow} id="get-started">
                {appStoreUrl ? (
                  <a href={appStoreUrl} target="_blank" rel="noopener noreferrer" className={`${styles.btn} ${styles.btnPrimary}`}>
                    Install from the Shopify App Store
                  </a>
                ) : (
                  <span className={styles.comingSoon}>
                    <span className={styles.dot} />
                    Shopify App Store listing coming soon
                  </span>
                )}
              </div>

              <ul className={styles.trust}>
                <li>
                  <Tick />
                  Every campaign starts paused
                </li>
                <li>
                  <Tick />
                  No customer or order data
                </li>
                <li>
                  <Tick />
                  Nothing changes without your approval
                </li>
              </ul>

              {/* No store-address field (App Store requirement 2.3.1): one button to the listing, where the
                  app is installed or, once installed, opened from the merchant's own Shopify admin. */}
              {appStoreUrl ? (
                <div className={styles.openCard}>
                  <p className={styles.openTitle}>Already installed? Open AutoAds AI in your store</p>
                  <p className={styles.openText}>
                    AutoAds AI is on the Shopify App Store. Open the listing to install it, or to open it from your own Shopify
                    admin.
                  </p>
                  <a href={appStoreUrl} target="_blank" rel="noopener noreferrer" className={`${styles.btn} ${styles.btnPrimary}`}>
                    Open AutoAds AI on the Shopify App Store
                  </a>
                </div>
              ) : null}
            </div>

            {/* the hero mockup: an illustration of the campaign builder, labelled as an example */}
            <div className={styles.mockWrap} aria-hidden="true">
              <span className={`${styles.chip} ${styles.chipTop}`}>
                <Icon name="pause" /> Created paused
              </span>
              <div className={styles.mock}>
                <div className={styles.mockBar}>
                  <span className={styles.mockDots}>
                    <span />
                    <span />
                    <span />
                  </span>
                  AutoAds AI · Campaign builder
                </div>
                <div className={styles.mockBody}>
                  <div className={styles.steps}>
                    {MOCK_STEPS.map((step) => (
                      <span key={step} className={styles.stepPill}>
                        <Icon name="check" strokeWidth={3} /> {step}
                      </span>
                    ))}
                    <span className={`${styles.stepPill} ${styles.stepPillActive}`}>Review and launch</span>
                  </div>

                  <div className={styles.adCard}>
                    <div className={styles.adMeta}>
                      <span className={styles.adBadge}>Ad</span>
                      yourstore.com
                    </div>
                    <p className={styles.adHeadline}>Handmade soy candles | Small-batch scents</p>
                    <p className={styles.adText}>Browse the full candle collection, written from your own product pages.</p>
                  </div>

                  <ul className={styles.checks}>
                    {MOCK_CHECKS.map((check) => (
                      <li key={check}>
                        <Tick />
                        {check}
                      </li>
                    ))}
                  </ul>
                  <p className={styles.exampleNote}>Illustration. Example only.</p>
                </div>
              </div>
              <span className={`${styles.chip} ${styles.chipBottom}`}>
                <Icon name="sparkle" /> Written from your store
              </span>
            </div>
          </div>
        </section>

        {/* ── features ──────────────────────────────────────────────────── */}
        <section className={styles.section} id="features">
          <div className={styles.container}>
            <div className={styles.sectionHead}>
              <p className={styles.kicker}>What AutoAds AI does</p>
              <h2 className={styles.h2}>Everything you need to run your ads from one place</h2>
              <p className={styles.sub}>
                Plan, write, check, launch and follow your campaigns, using what is already in your store.
              </p>
            </div>
            <div className={styles.grid}>
              {FEATURES.filter((feature) => META_ADS_ENABLED || feature.title !== "Meta Ads campaigns").map((feature) => (
                <article key={feature.title} className={styles.card}>
                  <span className={styles.iconBox}>
                    <Icon name={feature.icon} />
                  </span>
                  <h3 className={styles.cardTitle}>{feature.title}</h3>
                  <p className={styles.cardText}>{feature.text}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* ── how it works ──────────────────────────────────────────────── */}
        <section className={`${styles.section} ${styles.sectionAlt}`} id="how-it-works">
          <div className={styles.container}>
            <div className={styles.sectionHead}>
              <p className={styles.kicker}>How it works</p>
              <h2 className={styles.h2}>From install to a live campaign in six steps</h2>
              <p className={styles.sub}>You review every step, and nothing goes live until you choose.</p>
            </div>
            <div className={styles.grid}>
              {STEPS.map((step, index) => (
                <article key={step.title} className={styles.stepCard}>
                  <span className={styles.stepNum}>{index + 1}</span>
                  <h3 className={styles.cardTitle}>{step.title}</h3>
                  <p className={styles.cardText}>{step.text}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* ── control and privacy ───────────────────────────────────────── */}
        <section className={styles.section} id="safety">
          <div className={styles.container}>
            <div className={styles.sectionHead}>
              <p className={styles.kicker}>Safe by design</p>
              <h2 className={styles.h2}>You stay in control, and your data stays yours</h2>
            </div>
            <div className={styles.trustGrid}>
              {TRUST.map((item) => (
                <article key={item.title} className={styles.trustCard}>
                  <span className={styles.iconBox}>
                    <Icon name={item.icon} />
                  </span>
                  <h3 className={styles.cardTitle}>{item.title}</h3>
                  <p className={styles.cardText}>{item.text}</p>
                </article>
              ))}
            </div>

            <div className={styles.good}>
              <h3 className={styles.goodTitle}>Good to know</h3>
              <ul className={styles.goodList}>
                <li>
                  {META_ADS_ENABLED
                    ? "You need your own Google Ads account, a Meta ad account (with a Facebook Page for Meta ads), or both. Your ad spend is paid directly to Google and Meta."
                    : "You need your own Google Ads account. Your ad spend is paid directly to Google."}
                </li>
                <li>
                  AI-written copy is a draft: read it before you launch. {META_ADS_ENABLED ? "Google and Meta still apply their own ad policies." : "Google still applies its own ad policies."}
                </li>
                <li>AutoAds AI is an independent app and is not affiliated with Shopify, Google or Meta.</li>
              </ul>
            </div>
          </div>
        </section>

        {/* ── closing banner ────────────────────────────────────────────── */}
        <div className={styles.ctaBandWrap}>
          <section className={styles.ctaBand}>
            <h2 className={styles.ctaTitle}>Ready to run your {META_ADS_ENABLED ? "Google and Meta" : "Google"} ads from Shopify?</h2>
            <p className={styles.ctaSub}>
              Connect your accounts, let AutoAds AI read your store, and launch a campaign that starts paused.
            </p>
            {appStoreUrl ? (
              <a href={appStoreUrl} target="_blank" rel="noopener noreferrer" className={`${styles.btn} ${styles.btnLight}`}>
                Install from the Shopify App Store
              </a>
            ) : (
              <span className={`${styles.comingSoon} ${styles.comingSoonDark}`}>
                <span className={styles.dot} />
                Shopify App Store listing coming soon
              </span>
            )}
          </section>
        </div>
      </main>

      <SiteFooter />
    </div>
  );
}
