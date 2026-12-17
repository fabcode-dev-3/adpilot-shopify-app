import type { Metadata } from "next";
import { PrivacyPolicy } from "@/components/landing/PrivacyPolicy";
import { META_ADS_ENABLED } from "@/lib/ui/features";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Privacy Policy | AutoAds AI",
  description:
    "How AutoAds AI handles information about your Shopify store and your " +
    (META_ADS_ENABLED ? "Google and Meta accounts" : "Google account") +
    ": what it collects, " +
    "why, who it is shared with, how long it is kept, and how to delete it.",
};

// THE PUBLIC PRIVACY POLICY (`/privacy`): no session, no store data. The publisher's details are
// SETTINGS, not code, so nothing about the company is invented and no personal address is
// published without the owner choosing to: see components/landing/PrivacyPolicy.tsx.
const setting = (name: string) => process.env[name]?.trim() || null;

// The privacy contact address the owner chose (2026-12-10). It is a PUBLIC contact address, not a
// secret, so it lives here and reaches production without environment setup; `PRIVACY_CONTACT_EMAIL`
// overrides it (for example when a company mailbox replaces this one).
const DEFAULT_CONTACT_EMAIL = "info@thefabcode.org";

export default function PrivacyPage() {
  return (
    <PrivacyPolicy
      facts={{
        companyName: setting("PRIVACY_COMPANY_NAME"),
        contactEmail: setting("PRIVACY_CONTACT_EMAIL") ?? DEFAULT_CONTACT_EMAIL,
        postalAddress: setting("PRIVACY_POSTAL_ADDRESS"),
        effectiveDate: setting("PRIVACY_POLICY_EFFECTIVE_DATE"),
      }}
    />
  );
}
