import Link from "next/link";
import styles from "./landing.module.css";

// The public pages' shared header and footer (the landing page and the privacy policy), so the
// two look and navigate as one site. Custom-styled: components/landing/** is the one place that is
// allowed (eslint-rules/polaris-only.mjs).

/** Inter, from Shopify's own font CDN (the same file the Shopify admin uses). */
export function SiteFonts() {
  return <link rel="stylesheet" href="https://cdn.shopify.com/static/fonts/inter/v4/styles.css" precedence="default" />;
}

/**
 * `onLanding`: the in-page anchors (`#features`) work as they are on the landing page; from any
 * other page they have to go through `/`.
 */
export function SiteHeader({ onLanding }: { onLanding: boolean }) {
  const prefix = onLanding ? "" : "/";
  return (
    <header className={styles.nav}>
      <div className={`${styles.container} ${styles.navInner}`}>
        <Link href="/" className={styles.brand} aria-label="AutoAds AI home">
          {/* The real app icon (public/autoads-ai-icon.png, a 128px copy of video/icon/autoads-ai-icon-1200.png). */}
          <img src="/autoads-ai-icon.png" alt="" width={34} height={34} className={styles.brandLogo} />
          AutoAds AI
        </Link>
        <nav className={styles.navLinks} aria-label="Sections">
          <a href={`${prefix}#features`}>Features</a>
          <a href={`${prefix}#how-it-works`}>How it works</a>
          <a href={`${prefix}#safety`}>Safety</a>
          <Link href="/privacy">Privacy</Link>
        </nav>
        <a href={`${prefix}#get-started`} className={`${styles.btn} ${styles.btnPrimary}`}>
          Get started
        </a>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className={styles.footer}>
      <div className={`${styles.container} ${styles.footerInner}`}>
        <span>© {new Date().getFullYear()} AutoAds AI</span>
        <Link href="/privacy">Privacy Policy</Link>
        <span>An independent app for Shopify merchants. Not affiliated with Shopify, Google or Meta.</span>
      </div>
    </footer>
  );
}
