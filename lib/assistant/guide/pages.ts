import { META_ADS_ENABLED } from "../../ui/features";
// ─────────────────────────────────────────────────────────────────────────────
// THE ASSISTANT'S PAGE GUIDE — what each campaign-building page is for and what
// each field on it means. **PURE**: no I/O, relative imports only.
//
// When a merchant opens the assistant on a build page and asks "what should I put
// here?", the answer has to be about THAT page's fields, not about their
// performance figures. This is the static half: the page's purpose and its fields,
// in the app's own words. `guide/sources.ts` adds the other half — what the build
// already holds — and both go into the fact sheet, so a guided answer is grounded
// like any other.
//
// WHAT THIS DOES NOT DO: it states no rule the app does not enforce. Where a limit
// is the app's (character counts, the age floor), it is the app's own number;
// where it is only good practice, it says "a good starting point", never a
// requirement.
// ─────────────────────────────────────────────────────────────────────────────

export type GuideStep =
  | "create_campaign"
  | "google_overview"
  | "google_keywords"
  | "google_ad_copy"
  | "meta_campaign"
  | "meta_ad_set"
  | "meta_ad"
  | "meta_ad_images"
  | "meta_review"
  | "meta_preview"
  | "settings";

export interface PageGuideRef {
  step: GuideStep;
  /** The build named in the path (a Google pipeline or a Meta pipeline), if any. */
  buildId: string | null;
  platform: "google" | "meta" | null;
}

/** Which guide a (normalised, in-workspace) page path belongs to. */
export function guideRefForPath(path: string | null | undefined): PageGuideRef | null {
  if (!path) return null;
  // Phase 3 (S3): pages live under `/app`; there is no workspace segment.
  const rest = path.replace(/^\/app(?=\/|$)/, "");
  if (rest === "/campaigns/new") return { step: "create_campaign", buildId: null, platform: null };
  // The business's settings and its connection pages (the Google and Meta account pickers).
  if (/^\/(settings|connections(\/.*)?)$/.test(rest.replace(/\/$/, ""))) return { step: "settings", buildId: null, platform: null };

  const google = /^\/pipelines\/([^/]+)(?:\/(keywords|ad-copy))?$/.exec(rest);
  if (google) {
    const step: GuideStep =
      google[2] === "keywords" ? "google_keywords" : google[2] === "ad-copy" ? "google_ad_copy" : "google_overview";
    return { step, buildId: google[1], platform: "google" };
  }

  const meta = /^\/meta-pipelines\/([^/]+)(?:\/(ad-set|ad|ad-images|review|preview))?$/.exec(rest);
  // Meta Ads is switched off (lib/ui/features.ts): its pages have no guide.
  if (meta && META_ADS_ENABLED) {
    const steps: Record<string, GuideStep> = {
      "ad-set": "meta_ad_set",
      ad: "meta_ad",
      "ad-images": "meta_ad_images",
      review: "meta_review",
      preview: "meta_preview",
    };
    return { step: meta[2] ? steps[meta[2]] : "meta_campaign", buildId: meta[1], platform: "meta" };
  }
  return null;
}

export interface GuideField {
  name: string;
  /** What it is, in the app's words. */
  what: string;
  /** How to choose a value — advice, never a requirement the app does not enforce. */
  how: string;
}

export interface PageGuide {
  title: string;
  purpose: string;
  fields: GuideField[];
  /** What comes next, so "what now?" has an answer. */
  next: string;
}

export const GUIDES: Record<GuideStep, PageGuide> = {
  create_campaign: {
    title: "Create a campaign",
    purpose:
      "Sets the basics of a new campaign. Nothing is sent to Google or Meta from this page; the campaign is a draft you build out step by step and launch later.",
    fields: [
      { name: "Campaign name", what: "Your own label for the campaign. It is the name the campaign is launched under.", how: "Use something you will recognise later, such as the product or offer and the month. A name left empty gets a default." },
      { name: "Objective", what: "What the campaign is for: Sales, Leads or Website traffic. Which ones are offered depends on what is connected.", how: "Pick Website traffic to bring visitors in with no conversion tracking needed. Pick Leads for enquiries and Sales for purchases only when conversion tracking is set up, because those objectives optimise for conversions." },
      { name: "Daily budget", what: "The most you are willing to spend per day on this campaign, in your account's currency.", how: "Choose an amount you can afford to run for at least a couple of weeks before judging results. The keywords step later shows whether the budget is realistic for the keywords you choose." },
      { name: "Landing page", what: "The page people reach when they click the ad.", how: "Use the page that matches the offer, not just the home page, when you have one. It must be a public web address." },
      { name: "Target market", what: "The country the campaign is shown in. It can be left for later, but a campaign cannot launch without one.", how: "Choose where you can actually deliver. AutoAds AI never picks a market for you." },
    ],
    next: "After you create the campaign you go to the keywords step (Google) or set up the ad set (Meta).",
  },
  google_overview: {
    title: "Google campaign overview",
    purpose: "A summary of the campaign being built, with a card for each step and the check that runs before launch.",
    fields: [
      { name: "Keywords step", what: "Where you add and analyze the search terms the campaign bids on.", how: "Do this first; the ad copy step is written against the ad groups the keywords produce." },
      { name: "Ad copy step", what: "The headlines and descriptions for each ad group.", how: "Write or generate copy after the keywords are final." },
      { name: "Review and launch", what: "A check of everything the launch will send, with each problem and where to fix it.", how: "Fix anything marked blocking; warnings do not stop a launch." },
    ],
    next: "Add keywords, then ad copy, then review and launch. The campaign is created paused.",
  },
  google_keywords: {
    title: "Keywords",
    purpose:
      "Choose the searches the campaign shows for. You add keywords (a Keyword Planner CSV or typed in), run the analysis, and tick the ones that should launch.",
    fields: [
      { name: "Daily Budget", what: "The same daily budget as the campaign.", how: "The analysis compares it to what your keywords are likely to cost per click and says whether it is realistic." },
      { name: "Bid Cap", what: "The highest you are willing to pay for one click.", how: "Optional. It is calculated for you once keywords with real bid data are in, and can be applied in one click." },
      { name: "Target Cost per Lead / Target ROAS", what: "What a lead should cost you (Leads) or the return you want per unit spent (Sales).", how: "Work backwards from what a customer is worth to you. Leave it empty if you do not know; it is never guessed." },
      { name: "Value per Lead / average order value", what: "What one lead or one order is worth.", how: "Use your real average. It feeds the budget check." },
      { name: "Target Market", what: "The country the keywords are judged for.", how: "Match the campaign's market." },
      { name: "Product Category", what: "What you sell, used to help classify keywords.", how: "One short phrase, such as 'stoneware mugs' or 'accounting software'." },
      { name: "Keyword Planner CSV", what: "A file exported from Google's Keyword Planner with search volume and bid ranges.", how: "Gives the analysis real volume and bid data. The file has no match type, so imported keywords start as Exact." },
      { name: "Add Keywords Manually", what: "Type or paste keywords, one per line or separated by commas.", how: "Think of what a customer would type when ready to buy or enquire. Include specific product or service terms and your location when you serve one area. Avoid single very broad words. Typed keywords start as Exact match." },
      { name: "Analyze", what: "Classifies each keyword as include, review or exclude, scores it and groups the included ones into ad groups.", how: "Run it after adding keywords. You can still tick or untick any keyword afterwards; only ticked keywords launch." },
    ],
    next: "When the selection is final, Continue saves the ad groups and opens the ad copy step.",
  },
  google_ad_copy: {
    title: "Ad copy",
    purpose: "Write the text of the ad for each ad group, check it against ad policy, and approve extensions.",
    fields: [
      { name: "Headlines", what: "Up to 15 short headlines, each at most 30 characters; at least 3 are needed.", how: "Cover different angles: what you offer, a benefit, a reason to act, your location if it matters. Do not repeat the same wording; Google mixes them." },
      { name: "Descriptions", what: "Up to 4 descriptions, each at most 90 characters; at least 2 are needed.", how: "Add detail the headlines cannot carry: how it works, what is included, a clear next step." },
      { name: "Generate", what: "Drafts copy from your store information and the ad group's keywords. It is a proposal you edit.", how: "Review every line. Claims the app cannot trace to your site are blocked." },
      { name: "Policy review", what: "A check run on request of the wording against ad policy. It is AutoAds AI's review, not Google's approval.", how: "Re-run it after editing; a review of older text is shown as out of date." },
      { name: "Extensions (sitelinks, callouts, snippets)", what: "Extra links and short phrases shown with the ad.", how: "Only approved ones are sent at launch." },
    ],
    next: "Then review and launch.",
  },
  meta_campaign: {
    title: "Meta campaign",
    purpose: "The campaign-level settings of a Meta ad: name, objective, budget and where the ad sends people.",
    fields: [
      { name: "Objective", what: "Website traffic works with any connected account. Sales needs a Meta Pixel chosen under connections. Leads is not supported yet.", how: "Start with Website traffic unless a Pixel is selected." },
      { name: "Daily budget", what: "Set once here; Meta applies it at the ad set.", how: "Meta enforces a minimum per ad set that depends on the account's currency. If a launch fails with 'budget too low', raise it." },
      { name: "Landing page", what: "Where the ad's button goes.", how: "Use the page that matches the ad." },
    ],
    next: "Next, the ad set (who sees it), then the ad.",
  },
  meta_ad_set: {
    title: "Ad set",
    purpose: "Who sees the ad, where it can appear and when it runs. The budget is not here; it is set on the campaign.",
    fields: [
      { name: "Countries", what: "Where the ad is shown.", how: "Choose markets you can actually deliver to." },
      { name: "Youngest age / Oldest age", what: "The age range. 18 is the lowest AutoAds AI will send; 65 means 65 and over.", how: "Use the range your customers fall in; a very narrow range limits reach." },
      { name: "Gender", what: "Who to show it to.", how: "All genders reaches the most people; narrow it only if the product is clearly for one." },
      { name: "Advantage+ audience", what: "Lets Meta show the ad beyond the audience you chose when it finds people likely to respond.", how: "Off by default here. Turn on to give Meta more room." },
      { name: "Placements", what: "Automatic (Advantage+) lets Meta choose; or pick specific platforms and positions.", how: "Automatic is the simplest start. Stories and Reels need a vertical image." },
      { name: "Start date / End date", what: "Optional. Empty means start when launched and run until stopped.", how: "Set an end date for a time-limited offer." },
    ],
    next: "Then write the ad.",
  },
  meta_ad: {
    title: "Ad and creative",
    purpose: "The words and button of the ad. Images are chosen on the next step.",
    fields: [
      { name: "Primary text", what: "The main text above the image.", how: "Lead with what you offer and why it matters. Meta may cut long text in the feed, but the app does not refuse it." },
      { name: "Headline", what: "The short line beside the button.", how: "Say the offer or the benefit plainly." },
      { name: "Description", what: "A line of extra detail, shown in some placements.", how: "Optional; use it for a detail the headline left out." },
      { name: "Button", what: "The call to action, such as Shop Now or Learn More.", how: "Match it to the offer; a Shop Now button on a service business reads oddly." },
      { name: "Copy angle and Concept", what: "Guide the AI writer. They do not change what the business offers.", how: "Pick the angle that fits the offer." },
      { name: "Write it with AI", what: "Proposes three variants from your store information. Anything that does not trace to your site is blocked and shown with the reason.", how: "Treat them as drafts and edit." },
    ],
    next: "Then choose the ad images, then review.",
  },
  meta_ad_images: {
    title: "Ad images",
    purpose: "Choose or create the picture the ad uses. The launch sends only an approved image that is stored in AutoAds AI.",
    fields: [
      { name: "Image", what: "Upload one, generate one, or use a product's own photo.", how: "Use a clear image of the real product or service with no text baked in. Match the shape to the placements: square for the feed, vertical for Stories and Reels." },
      { name: "Use this product photo", what: "Copies the product's photo into AutoAds AI and approves it for that product.", how: "Choosing it is the decision; there is no second approval." },
    ],
    next: "Then review.",
  },
  meta_review: {
    title: "Review",
    purpose: "AutoAds AI's check of the ad wording against its own ad-policy rules before launch, with a suggested fix for each finding.",
    fields: [
      { name: "Findings", what: "Each one names the field, the problem and a suggestion.", how: "Fix blocking findings; warnings do not stop a launch." },
    ],
    next: "Then preview and launch. This review is AutoAds AI's, not Meta's; Meta reviews the ad after it is submitted.",
  },
  meta_preview: {
    title: "Preview and launch",
    purpose: "See the ad as it will look, check the launch is ready, and launch it. The campaign is created paused.",
    fields: [
      { name: "Launch review", what: "Lists what blocks the launch and what only warns, each with a link to fix it.", how: "Resolve blockers first." },
    ],
    next: "After launch the campaign is paused; you resume it when ready.",
  },
  settings: {
    title: "Settings and connections",
    purpose:
      "This business's details and the ad accounts connected to it. Everything here belongs to this one business: another business in the same login has its own, and nothing is shared between them.",
    fields: [
      { name: "Business details", what: "The business name and the website address its ads send people to.", how: "Use the public https address of the real site. Ad copy and creative are grounded in it." },
      { name: "Store information", what: "What AutoAds AI read from the website: what the business sells, its tone and audience, and starting search terms. It needs no ad account.", how: "Press Recrawl store after the site changes. The old information stays in use until a new read finishes." },
      { name: "Google Ads: Connect Google Ads", what: "Signs in to Google and lets AutoAds AI manage Google Ads campaigns for this business. After signing in you choose which Ads account to use. Google's account chooser is shown first, so you can pick which Google account (for example another Gmail) to sign in with.", how: "Sign in with a Google account that already has access to the Ads account you want. Each business connects its own Google account." },
      { name: "Google Ads: Re-authenticate", what: "Signs in to Google again and asks you to approve access again. It appears once Google Ads is connected, next to Check connection and Disconnect, and shows Google's account chooser first. It replaces the current connection; it does not add a second one.", how: "Use it when you connected the wrong Google account, when access was changed or has stopped working, or to switch to another Google account. If you switch accounts, choose your Ads account again afterwards with Change Ads account, because the previous account may not be reachable from the new login." },
      { name: "Google Ads: Check connection", what: "Tests that the saved connection still works.", how: "Use it after fixing access, or when something stopped loading." },
      { name: "Google Ads: Change Ads account", what: "Picks a different Ads account under the same Google login, including accounts reached through a manager account.", how: "Use it when the Google login can see several Ads accounts." },
      { name: "Google Ads: more than one account", what: "A business holds one Google Ads connection at a time.", how: "To work with a second Google account or a second Ads account at the same time, add another business (Add a business) and connect it there. Re-authenticating changes which account this business uses; it does not add one." },
      { name: "Google Ads: sign-in blocked or showing a warning", what: "If Google shows a warning or refuses a sign-in, the Google account may not be allowed on AutoAds AI's Google app yet. Apps that Google has not verified can only be used by accounts added as test users.", how: "Ask whoever manages AutoAds AI's Google Cloud project to add that Google account as a test user, then try again. I cannot see or change that setting." },
      { name: "Google Ads: Disconnect", what: "Removes the saved Google connection for this business.", how: "A campaign that is already running keeps running and spending on Google; AutoAds AI can no longer pause it or change its budget until you connect again. Pause anything you want stopped first." },
      { name: "Merchant Center (optional)", what: "A separate, optional permission under the Google Ads card that lets Shopping and Performance Max campaigns use your product feed. Search campaigns never need it.", how: "Connect it only when you want Shopping or Performance Max. It asks for its own approval on top of Google Ads." },
      { name: "Meta Ads", what: "Connects a Facebook login to manage Meta campaigns: you choose the ad account, the Facebook Page the ads run from and, optionally, a Pixel.", how: "Meta is independent of Google. A Pixel is needed only for the Sales objective. Use Reconnect and approve every permission if Meta reports a missing permission. The ad account and Page should be usable together; the picker tells you when they are not." },
      { name: "Shopify (optional)", what: "Connects your Shopify store so AutoAds AI can use your real products in ads. It reads products only, never orders or customers.", how: "Enter your permanent .myshopify.com address, not your custom domain." },
      { name: "More than one person", what: "Each person signs in with their own AutoAds AI login and connects their own businesses. Sharing one business between several logins is not available yet.", how: "To let someone else manage a business today, they need their own login and their own connection, or they must use yours." },
      { name: "Danger zone: Delete this business", what: "Deletes the business and destroys its connected ad-account credentials immediately.", how: "Running campaigns keep spending on the ad platform; pause them there first." },
    ],
    next: "With Google Ads or Meta connected, create a campaign from Campaigns, or finish the Setup checklist.",
  },
};

/** Rules for a guided answer on the Settings / connections page, where there is nothing to "fill in". */
export const SETTINGS_ANSWER_FORMAT = [
  "The user is on the Settings page, which is about this business's details and connected accounts, not about building a campaign. Answer for THIS page using the PAGE GUIDE and what is currently connected (BUILD SO FAR).",
  "Lead with the direct answer, then the exact buttons to press, in order. Use the button names from the guide.",
  "Say what is connected right now when it matters, using only what BUILD SO FAR states. If the facts do not say, say so.",
  "You cannot connect, disconnect or change anything yourself; you can only explain what the user can do on this page.",
].join("\n");

/** The answer format for a guide step. */
export function guideFormatFor(step: GuideStep): string {
  return step === "settings" ? SETTINGS_ANSWER_FORMAT : GUIDE_ANSWER_FORMAT;
}

/** The static half of the guide, as fact-sheet text. */
export function renderGuideText(step: GuideStep): string {
  const guide = GUIDES[step];
  const out = [
    `## PAGE GUIDE — ${guide.title}`,
    "The user has this page open in AutoAds AI. This describes the page and its fields; use it when they ask what to enter or choose.",
    `Purpose: ${guide.purpose}`,
    "Fields:",
  ];
  for (const field of guide.fields) {
    out.push(`- ${field.name}: ${field.what} How to choose: ${field.how}`);
  }
  out.push(`Next: ${guide.next}`);
  return out.join("\n");
}

/** Rules for a guided answer, appended to the answer format. */
export const GUIDE_ANSWER_FORMAT = [
  "The user is on a campaign-building page and is asking for help filling it in. Answer for THIS page, using the PAGE GUIDE and what the campaign already holds (BUILD SO FAR) and the store information.",
  "Lead with a direct suggestion. Then give a short list of concrete options. Label ideas as suggestions, not as data AutoAds AI measured.",
  "You may suggest wording, keywords or an approach built from the business information in the facts. Do not state any number (search volume, price, cost, budget amount) that is not written in the facts.",
  "If the facts do not say enough about the business to suggest something specific, say what to add or connect, and ask one short question.",
].join("\n");
