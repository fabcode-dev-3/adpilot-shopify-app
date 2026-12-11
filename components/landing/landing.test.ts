import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readSourceText } from "../../lib/testing/source-scan";

const ROOT = join(import.meta.dirname, "..", "..");
const read = (rel: string) => readSourceText(join(ROOT, rel));

test("the landing page links to the privacy policy from the header and the footer, through shared chrome", () => {
  const chrome = read("components/landing/SiteChrome.tsx");
  assert.equal((chrome.match(/href="\/privacy"/g) ?? []).length, 2, "one link in the header, one in the footer");
  assert.match(chrome, /Privacy Policy/);
  const landing = read("components/landing/LandingPage.tsx");
  assert.match(landing, /<SiteHeader onLanding \/>/);
  assert.match(landing, /<SiteFooter \/>/);
  // The privacy page reaches the landing sections through `/`, not through dead in-page anchors.
  assert.match(read("components/landing/PrivacyPolicy.tsx"), /<SiteHeader onLanding=\{false\} \/>/);
  assert.match(chrome, /const prefix = onLanding \? "" : "\/"/);
});

test("the policy page invents nothing about the publisher: name, address and date are settings, and the contact address is the owner's", () => {
  const page = read("app/privacy/page.tsx");
  // The one address in the code is the public contact address the owner chose (2026-12-10); the env var overrides it.
  assert.match(page, /DEFAULT_CONTACT_EMAIL = "fabdevteam\.qa@gmail\.com"/);
  assert.match(page, /setting\("PRIVACY_CONTACT_EMAIL"\) \?\? DEFAULT_CONTACT_EMAIL/);
  for (const name of ["PRIVACY_COMPANY_NAME", "PRIVACY_CONTACT_EMAIL", "PRIVACY_POSTAL_ADDRESS", "PRIVACY_POLICY_EFFECTIVE_DATE"]) {
    assert.match(page, new RegExp(name), name);
  }
  const policy = read("components/landing/PrivacyPolicy.tsx");
  // The COMPONENT hard-codes no address (it renders what the page gives it; the only `@` is the mailto template and the regex).
  const withoutComments = policy.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  assert.deepEqual(
    (withoutComments.match(/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/g) ?? []).filter((m) => !/^\^?\[/.test(m)),
    [],
  );
  // Until the email AND the date are set, the page says it is a draft rather than looking final,
  // and names only what is still missing.
  assert.match(policy, /const draft = !email \|\| !facts\.effectiveDate/);
  assert.match(policy, /<strong>Draft\.<\/strong>/);
  assert.match(policy, /function missing\(/);
});

test("the policy states what the app really does (each line is checked against the code in review)", () => {
  const policy = read("components/landing/PrivacyPolicy.tsx");
  for (const fact of [
    "read_products", // the one Shopify permission
    "does not request access to it", // no customer or order data
    "Limited Use", // Google API Services User Data Policy
    "Anthropic",
    "Replicate",
    "Firecrawl",
    "DataForSEO",
    "Cloudinary",
    "13 months",
    "24 months",
    "90 days",
    "No more than 30 days",
    "about 48 hours", // Shopify's erasure request
    "25 days", // the backstop
    "keep running", // ads outlive uninstall
    "use no analytics", // no trackers
    "about 10 minutes", // the one cookie
  ]) {
    assert.ok(policy.includes(fact), `the policy should say: ${fact}`);
  }
});

test("icons inside pills and chips are sized, so they cannot fill their container (found in review)", () => {
  const css = read("components/landing/landing.module.css");
  for (const selector of [".chip svg", ".stepPill svg", ".tick svg", ".iconBox svg", ".brandMark svg"]) {
    const rule = new RegExp(`${selector.replace(/\./g, "\\.")}\\s*\\{[^}]*width:\\s*\\d+px`).test(css);
    assert.ok(rule, `${selector} needs a pixel width`);
  }
  assert.match(css, /\.chip\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.stepPill\s*\{\s*white-space:\s*nowrap/);
});
