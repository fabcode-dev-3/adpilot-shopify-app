// ─────────────────────────────────────────────────────────────────────────────
// PLAIN-LANGUAGE MEANINGS for the terms advertising uses.
//
// Written for someone who has never run an ad. Rules the tests enforce: every term has
// a meaning in plain words and an example, and neither is long. Examples use generic
// amounts, never a currency symbol, because the workspace's currency is not known here.
// These explain WORDS; they never state a number about the merchant's own account.
// Pure, so it can be imported from client and server alike.
// ─────────────────────────────────────────────────────────────────────────────

export interface GlossaryEntry {
  /** The term as shown on screen. */
  term: string;
  /** What it means, in plain words. */
  meaning: string;
  /** A concrete example. */
  example: string;
}

export const GLOSSARY = {
  search_campaign: {
    term: "Search campaign",
    meaning: "Text ads that appear on Google when someone searches for something you sell. You choose the searches; you pay when someone clicks.",
    example: "Someone searches “buy teak dining table” and your ad shows above the results.",
  },
  shopping_campaign: {
    term: "Shopping campaign",
    meaning: "Ads that show your products with a picture and price right in Google's results. It needs your product list (Merchant Center).",
    example: "Searching “running shoes” shows your shoe photo, name and price.",
  },
  performance_max: {
    term: "Performance Max",
    meaning: "One campaign that runs your ads across all of Google (search, YouTube, Gmail, maps) and lets Google decide where each one goes.",
    example: "You give it pictures, text and a budget; Google picks the places most likely to get sales.",
  },
  objective: {
    term: "Objective",
    meaning: "What you want the ad to achieve. The platform shows your ad to the people most likely to do that.",
    example: "Traffic = visits to your website. Sales = purchases. Leads = enquiries or form fills.",
  },
  daily_budget: {
    term: "Daily budget",
    meaning: "The most you are happy to spend on this campaign in a day. Some days it spends a little less or more, but it averages out to this.",
    example: "A daily budget of 500 means roughly 15,000 over a 30-day month.",
  },
  bid_cap: {
    term: "Bid cap",
    meaning: "The most you will pay for a single click. Every time someone could click your ad, the platform competes for the spot on price. A cap stops one click costing too much.",
    example: "With a cap of 20, you never pay more than 20 for one click, even if competitors bid higher (you may then lose that click).",
  },
  bid: {
    term: "Bid",
    meaning: "How much you offer to pay when someone clicks your ad. Higher bids win better positions but cost more.",
    example: "You bid 15 for “teak table”. If a competitor bids more, their ad may show above yours.",
  },
  roas: {
    term: "ROAS (return on ad spend)",
    meaning: "How much sales you get back for each unit you spend on ads. 3.0 means 3 in sales for every 1 spent.",
    example: "Spend 1,000 on ads and sell 4,000 of products: ROAS is 4.0.",
  },
  target_roas: {
    term: "Target ROAS",
    meaning: "The return you want. The platform adjusts bids to try to reach it. Higher targets are stricter and can mean fewer sales.",
    example: "A target of 3.0 tells it to aim for about 3 in sales for each 1 spent.",
  },
  cpa: {
    term: "CPA (cost per action)",
    meaning: "What you pay, on average, each time someone does the thing you wanted, such as buying.",
    example: "Spend 1,000 and get 20 purchases: CPA is 50.",
  },
  target_cpl: {
    term: "Target cost per lead",
    meaning: "What you can afford to pay to get one enquiry. AutoAds AI uses it to suggest a sensible budget. It is your number; nothing works it out for you.",
    example: "If a lead is worth 2,000 to you and you want to spend at most a quarter of it, enter 500.",
  },
  value_per_lead: {
    term: "Value per lead",
    meaning: "About how much one enquiry is worth to your business, on average.",
    example: "If 1 in 5 enquiries buys something worth 10,000, a lead is worth about 2,000.",
  },
  cpc: {
    term: "CPC (cost per click)",
    meaning: "What one click on your ad costs on average.",
    example: "Spend 500 and get 100 clicks: CPC is 5.",
  },
  ctr: {
    term: "CTR (click-through rate)",
    meaning: "Out of everyone who saw your ad, the share who clicked it. A higher number means the ad is catching attention.",
    example: "Shown 1,000 times and clicked 30 times: CTR is 3%.",
  },
  cpm: {
    term: "CPM (cost per thousand views)",
    meaning: "What it costs for your ad to be shown 1,000 times. It is how you compare how pricey an audience is.",
    example: "Spend 200 to be shown 4,000 times: CPM is 50.",
  },
  impressions: {
    term: "Impressions",
    meaning: "How many times your ad was shown. Someone seeing it twice counts twice, and it counts even if nobody clicked.",
    example: "100 people each see your ad 3 times: 300 impressions.",
  },
  clicks: {
    term: "Clicks",
    meaning: "How many times someone clicked your ad. You normally pay per click on Google.",
    example: "30 clicks means 30 visits to your page from the ad.",
  },
  conversions: {
    term: "Conversions",
    meaning: "How many times someone did what you wanted after the ad, such as buying or sending an enquiry. It only counts if tracking is set up.",
    example: "12 people bought after clicking: 12 conversions.",
  },
  reach: {
    term: "Reach",
    meaning: "How many different people saw your ad at least once.",
    example: "Shown 300 times to 100 people: reach is 100.",
  },
  frequency: {
    term: "Frequency",
    meaning: "How many times, on average, each person saw your ad. Too high and people get tired of it.",
    example: "300 impressions to 100 people: frequency is 3.",
  },
  keyword: {
    term: "Keyword",
    meaning: "A word or phrase a person types into Google. You pick the ones that should show your ad.",
    example: "“wooden dining table” or “shopify developer”.",
  },
  match_type: {
    term: "Match type",
    meaning: "How closely a search must match your keyword for your ad to show. Exact is strictest, broad is loosest.",
    example: "Exact “red shoes” shows for “red shoes”. Broad may also show for “sneakers sale”.",
  },
  negative_keyword: {
    term: "Negative keyword",
    meaning: "A word that stops your ad showing. Use it to avoid searches that will not become customers.",
    example: "Selling new laptops? Add “free” and “repair” so you do not pay for those clicks.",
  },
  ad_group: {
    term: "Ad group",
    meaning: "A bundle of related keywords that share one set of ads, so each ad matches what people searched for.",
    example: "An ad group for “dining tables” and another for “office chairs”.",
  },
  rsa: {
    term: "Responsive search ad",
    meaning: "An ad you build from several headlines and descriptions. Google mixes them to find the combinations that work best.",
    example: "You write 15 headlines and 4 descriptions; Google shows different mixes to different people.",
  },
  extensions: {
    term: "Extensions (assets)",
    meaning: "Extra lines that make your ad bigger, like links to other pages, short selling points or your phone number. They are free to add.",
    example: "Sitelinks to “Delivery”, “Returns” and “Contact” under the main ad.",
  },
  landing_page: {
    term: "Landing page",
    meaning: "The page people arrive on when they click your ad.",
    example: "The page for the exact product, not your homepage.",
  },
  target_market: {
    term: "Target market",
    meaning: "The country whose people you want to show the ad to.",
    example: "Choose India to show the ad only to people in India.",
  },
  ad_set: {
    term: "Ad set (Meta)",
    meaning: "On Meta (Facebook and Instagram), the group of settings that decides who sees your ad, where, and when.",
    example: "Women aged 25–45 in India, on Facebook and Instagram feeds, running for 2 weeks.",
  },
  placements: {
    term: "Placements",
    meaning: "The spots where your ad can appear, such as the Facebook feed, Instagram Stories or Reels.",
    example: "Choose automatic and Meta places the ad where it expects the best results.",
  },
  advantage_audience: {
    term: "Advantage+ audience",
    meaning: "Lets Meta show your ad to people beyond the ones you described if it thinks they will respond. Off means it sticks to your choices.",
    example: "You chose ages 25–45; with it on, Meta may also show it to a 24-year-old.",
  },
  pixel: {
    term: "Meta Pixel",
    meaning: "A small tracker on your website that tells Meta when someone buys or enquires after seeing your ad. Meta needs it to aim a Sales campaign.",
    example: "Without it, Meta cannot tell which ads led to purchases.",
  },
  merchant_center: {
    term: "Merchant Center",
    meaning: "Google's tool where your product list lives. Shopping ads read your products from it. Search ads do not need it.",
    example: "Upload your products once; Google then shows them with photo and price.",
  },
  product_category: {
    term: "Product category",
    meaning: "A short description of what you sell. It helps AutoAds AI pick the right keywords and write fitting ads.",
    example: "“handmade ceramic mugs”.",
  },
} as const satisfies Record<string, GlossaryEntry>;

export type GlossaryId = keyof typeof GLOSSARY;

export function glossaryEntry(id: GlossaryId): GlossaryEntry {
  return GLOSSARY[id];
}
