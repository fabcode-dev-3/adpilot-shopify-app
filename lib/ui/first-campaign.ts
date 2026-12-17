import type { CampaignCapability } from "./setup-progress";
import type { GlossaryId } from "./glossary";

// ─────────────────────────────────────────────────────────────────────────────
// THE FIRST-VISIT WELCOME for a business that has no campaigns at all.
//
// A newcomer's real question is "what can I make, and which one for me?". This turns
// the SAME capability verdicts the rest of the app enforces (`setup.capabilities`) into
// plain choices. It decides nothing: an option is available because the API would
// accept it, and an unavailable one carries the API's own reason. Pure.
// ─────────────────────────────────────────────────────────────────────────────

export interface WelcomeOption {
  type: string;
  platform: "google" | "meta";
  title: string;
  /** One sentence, no jargon. */
  summary: string;
  /** Who it suits. */
  suits: string;
  available: boolean;
  /** Non-null exactly when unavailable (the same invariant the capability has). */
  reason: string | null;
  recommended: boolean;
  glossary: GlossaryId | null;
}

const COPY: Record<string, { title: string; summary: string; suits: string; glossary: GlossaryId | null }> = {
  rsa: {
    title: "Google Search ads",
    summary: "Text ads on Google when someone searches for what you sell.",
    suits: "Best first campaign for almost everyone, and it needs no product list.",
    glossary: "search_campaign",
  },
  shopping: {
    title: "Google Shopping ads",
    summary: "Your products with a photo and price in Google's results.",
    suits: "For online shops with a Merchant Center product list.",
    glossary: "shopping_campaign",
  },
  pmax: {
    title: "Google Performance Max",
    summary: "One campaign across all of Google, with Google choosing where each ad goes.",
    suits: "For shops that want maximum reach with less to set up.",
    glossary: "performance_max",
  },
  meta_ad: {
    title: "Facebook & Instagram ads",
    summary: "A picture or video ad shown to people on Facebook and Instagram.",
    suits: "Good for catching attention before someone starts searching.",
    glossary: null,
  },
};

export function welcomeOptions(capabilities: readonly CampaignCapability[]): WelcomeOption[] {
  // Recommend the first AVAILABLE option in this order: Search, then Meta. Never a
  // type that is unavailable, and never a guess about the business.
  const order = ["rsa", "meta_ad"];
  const recommendedType = order.find((type) => capabilities.some((c) => c.type === type && c.available)) ?? null;

  return capabilities
    .filter((c) => COPY[c.type])
    .map((c) => ({
      type: c.type,
      platform: c.platform,
      ...COPY[c.type],
      available: c.available,
      reason: c.reason,
      recommended: c.type === recommendedType,
    }));
}

/** The three steps, in plain words. The same for every business. */
export const HOW_IT_WORKS: readonly { title: string; body: string }[] = [
  { title: "Pick a type", body: "Choose where your ad should appear. If you are unsure, Search is a safe start." },
  { title: "Fill it in with help", body: "Add keywords and write the ad. AutoAds AI suggests, you review and edit anything." },
  {
    title: "Check and launch",
    body: "AutoAds AI checks it with the platform first. A new campaign starts paused, so nothing is charged until you turn it on.",
  },
];

/** Show the welcome only to a business that is ready to build and has built nothing. */
export function shouldShowWelcome(input: {
  ready: boolean;
  pipelines: number;
  metaPipelines: number;
  campaigns: number;
  metaCampaigns: number;
}): boolean {
  return input.ready && input.pipelines + input.metaPipelines + input.campaigns + input.metaCampaigns === 0;
}
