import type { CampaignObjective } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// THE KEYWORD CLASSIFIER'S PROMPT, and the store context it is grounded in.
// **PURE — no I/O, no clock, no DB, no Anthropic import.**
//
// Separate from `analysis.ts` for the reason every prompt builder in this project
// is separate from its caller: prompt assembly is the part worth asserting on,
// and a module that reaches the metered AI door cannot be imported by a test
// without a Redis and a Mongo behind it.
//
// ── WHY THE CATALOGUE IS IN THE PROMPT AND THE CATEGORY LABEL IS NOT ENOUGH ──
//
// The reference's first version passed exactly one piece of store context: a bare
// `productCategory` string. Every relevance judgement — including the
// "wrong product type" exclusion, which is where the money goes — was made
// against that single label. For a store labelled "wall art" the model had no way
// to distinguish a devotional canvas print from a macrame hanging, a metal wall
// sculpture or a kitchen decor sign, because all of those ARE wall art. It let
// them through, and on the evidence it had it was right to.
//
// So the real product names go in, and the prompt says outright: the category is
// a label, the catalogue is the evidence, and where they disagree the products
// win.
//
// ── AND WHEN THERE IS NO CATALOGUE, THE ABSENCE IS STATED ──
//
// `renderCatalogueBlock` does not omit the section when there is nothing to put
// in it. It says there is nothing, and instructs the model to be MORE
// conservative rather than less. Silently shipping a prompt with no grounding is
// how the original bug looked from the inside: nothing was wrong, there was
// simply nothing there, and the model filled the gap with assumptions about what
// a "wall art" store probably sells. This is the same "a failed read is not a
// finding" rule the budget check and the conversion-health gate hold.
//
// ── NO MERCHANT CREDENTIAL, NO WORKSPACE ID, NO URL ──
//
// Everything in this prompt is the merchant's own public business description and
// their own keyword list. Nothing identifying the Workspace goes to a third party
// — `workspaceId` is the metering key at the transport, never prompt content.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What the classifier is told about the campaign.
 *
 * Every figure is OPTIONAL and its absence is rendered as "not set" rather than
 * as a zero. A prompt that says "Daily budget: 0" invites the model to conclude
 * the campaign has no budget, which is a finding about a value nobody supplied.
 */
export interface ClassifierSettings {
  objective: CampaignObjective;
  /** Major currency units, with the code — the model reasons about magnitude. */
  dailyBudget?: number | null;
  currencyCode?: string | null;
  bidCap?: number | null;
  targetRoas?: number | null;
  /** Average order value, major units. */
  aov?: number | null;
  /** The market as a NAME, because that is the form the model reasons in. */
  targetMarket?: string | null;
  productCategory?: string | null;
}

export interface CatalogueContext {
  /** A rendered `Store / Category / Products` block. "" when there is none. */
  promptBlock: string;
  /** False when neither a category nor a single product could be read. */
  hasContext: boolean;
}

/** A figure, or the words "not set". Never a fabricated zero — see the header. */
function figure(value: number | null | undefined, prefix = ""): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "not set";
  return `${prefix}${value}`;
}

function text(value: string | null | undefined): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : "not set";
}

/**
 * The catalogue section.
 *
 * Exported because a test asserts the no-catalogue branch says so out loud, which
 * is the property the header argues for and the one most likely to be quietly
 * "simplified" into an omitted section.
 */
export function renderCatalogueBlock(catalogue?: CatalogueContext | null): string {
  if (!catalogue?.hasContext || !catalogue.promptBlock.trim()) {
    return `THIS STORE'S ACTUAL CATALOGUE

NOT AVAILABLE — no product data could be read for this store, so the product category
label above is the ONLY signal you have about what it sells.

Because that label is a broad bucket and cannot tell you what is actually stocked, be
MORE conservative, not less: when you cannot confirm that a keyword's subject is
something this store sells, mark it "review" rather than "include". Do not assume the
store sells something merely because it is adjacent to the category.`;
  }

  return `THIS STORE'S ACTUAL CATALOGUE (read this before judging any keyword)

${catalogue.promptBlock.trim()}

These are the real products and services this business offers. They are the ground truth
for relevance. The product category above is only a label — where the two disagree, the
products win. The catalogue is a representative sample, not the full inventory, so judge
by what it shows the store to BE, not by whether one exact item happens to be listed.`;
}

/**
 * What the objective changes about the judgement.
 *
 * The reference hardcodes "this is a lead-generation campaign for a SERVICE
 * business" into its prompt, which is a single-tenant assumption: a Workspace
 * running a Sales campaign for a product shop gets scored against hiring intent.
 * Here the objective the merchant actually chose selects the intent ladder.
 */
function intentLadder(objective: CampaignObjective): string {
  const shared =
    "  15 = related to what this business does, but the searcher's goal is ambiguous — " +
    "they might be buying, comparing, or intending to do it themselves\n" +
    "  5  = informational but adjacent to the product or service\n" +
    "  0  = pure informational, DIY, learning or job-seeking (and mark it \"exclude\")";

  if (objective === "leads") {
    return (
      "Intent (40 pts) — how close the searcher is to ENGAGING this business. This is a " +
      "lead-generation campaign, so the strongest signal is someone looking to HIRE A " +
      "PROVIDER, not someone looking to complete a checkout. A keyword needs no checkout " +
      "word to score 40.\n" +
      '  40 = explicit hiring or enquiry intent: "hire", "agency", "company", "firm", ' +
      '"consultant", "specialist", "expert", "freelancer", "services", "outsource", ' +
      '"quote", "request a quote", "pricing", "cost", "rates", "consultation", "near me", ' +
      "or the service named for a place (\"in India\", \"in London\")\n" +
      "  30 = work this business does, phrased as work rather than as a question: a " +
      'platform or discipline paired with the service ("shopify migration", "technical seo ' +
      'audit", "ecommerce website development"), or a problem a provider is hired to fix\n' +
      shared +
      '\n\n"hire shopify plus developer" and "shopify migration agency" are the highest-intent ' +
      'searches this campaign can win, and neither contains "buy", "shop" or "price". Score ' +
      "them 40."
    );
  }

  if (objective === "sales") {
    return (
      "Intent (40 pts) — how close the searcher is to BUYING. This is a sales campaign for " +
      "a business that sells products, so transactional phrasing is the strongest signal.\n" +
      '  40 = explicit purchase intent: "buy", "shop", "order", "price", "for sale", ' +
      '"online", "discount", "delivery", or a specific product named with a format or size\n' +
      "  30 = a clear product match phrased as a thing to acquire rather than a question — " +
      "the product category named with a qualifier a shopper would use\n" +
      shared
    );
  }

  return (
    "Intent (40 pts) — how relevant this search is to what the business offers. This is a " +
    "traffic campaign, so the goal is a qualified visit rather than an immediate " +
    "transaction, and a well-matched informational search is worth more here than it would " +
    "be under a sales or leads objective.\n" +
    "  40 = names the product or service directly, with any commercial or comparison signal\n" +
    "  30 = names the product or service directly, with no explicit signal either way\n" +
    shared
  );
}

/**
 * The classification prompt for one batch.
 *
 * `existingAdGroups` is what keeps a second batch consistent with the first: the
 * model is shown the groups already named and told to reuse them where they fit.
 * Without it, batch 2 invents parallel names for the same themes and the merchant
 * gets nine ad groups where they should have four.
 */
export function buildClassifierPrompt(input: {
  settings: ClassifierSettings;
  catalogue?: CatalogueContext | null;
  existingAdGroups: readonly string[];
  /** The batch, as Keyword Planner CSV text. See `rowsToCsvText`. */
  keywordCsv: string;
}): string {
  const { settings, catalogue, existingAdGroups, keywordCsv } = input;
  const currency = settings.currencyCode?.trim() || "";
  const money = currency ? `${currency} ` : "";

  const groups =
    existingAdGroups.length > 0
      ? existingAdGroups.map((name) => `- ${name}`).join("\n")
      : "None yet — create appropriate ad group names.";

  return `You are an expert Google Ads keyword strategist. Classify, score and group the
keywords below for a Google Search campaign.

CAMPAIGN SETTINGS
- Objective: ${settings.objective}
- Daily budget: ${figure(settings.dailyBudget, money)}
- Bid cap: ${figure(settings.bidCap, money)}
- Target ROAS: ${figure(settings.targetRoas)}
- Average order value: ${figure(settings.aov, money)}
- Target market: ${text(settings.targetMarket)}
- Product category: ${text(settings.productCategory)}

${renderCatalogueBlock(catalogue)}

STEP 1 — CLEAN AND VALIDATE

Mark "exclude" if any of these are true:
- The keyword's core subject is not something the catalogue above shows this store
  selling. Judge against the real products, NOT against the product category label —
  the keywords that waste the most money sit INSIDE the category. A catalogue of
  devotional canvas prints does not sell macrame hangings, metal wall sculpture,
  kitchen decor signs or wall decals, though every one of those is accurately "wall
  art". Say which product type the keyword is actually asking for.
- It names another retailer, marketplace or print shop (Wayfair, IKEA, Amazon, Etsy,
  Home Depot, Walmart, Flipkart and the like). The searcher has already decided where
  they intend to buy and it is not this store, so the click cannot convert and bidding
  on the name risks a trademark complaint. Exclude it however strong the volume looks.
  BUT: A PLATFORM OR TECHNOLOGY THIS BUSINESS WORKS WITH IS NOT A COMPETITOR BRAND.
  Where the catalogue shows the business builds on, migrates to, audits or optimises a
  named platform — Shopify, Shopify Plus, Magento, WooCommerce, WordPress — keywords
  naming that platform alongside the work ("shopify development", "shopify migration",
  "magento to shopify") are this business's CORE keywords and must be included.
- It is job-seeking or career research: "jobs", "careers", "salary", "vacancy",
  "internship", "resume", "cv", "how to become". These searchers want employment.
- Volume is 10,000 or more AND competition is Low — almost always informational intent.
- It contains "how to", "what is", "history of", "list of", "types of", "wiki".
- YoY change is -100% — the keyword is dead.
- Competition is Unknown AND volume is 50 or less — insufficient data to decide.

Mark "review" if any of these are true:
- Three-month change is -50% or worse.
- YoY change is between -50% and -99%.
- Competition is Unknown with volume above 50.
- Commercial and informational intent are genuinely ambiguous.

Otherwise mark "include".

STEP 2 — SCORE EVERY KEYWORD (0-100)

Volume (30 pts): 10,000+ = 30 · 1,000-9,999 = 22 · 500-999 = 16 · 100-499 = 10 ·
50-99 = 5 · under 50 = 2
Competition (30 pts): Low = 30 · Medium = 20 · High = 8 · Unknown = 10
${intentLadder(settings.objective)}

Priority label: 70-100 = critical · 50-69 = high · 30-49 = medium · under 30 = low

STEP 3 — MATCH TYPE

"exact" for critical or high priority, or a keyword of 3+ words very specific to the
product or service, or one carrying an explicit buying or hiring signal.
"phrase" for medium priority, for category-level terms of 1-2 words, and for anything
marked "review" that is still worth testing.
Never "broad" — it wastes budget in a new campaign, and this app adds broad match only
when a merchant asks for it explicitly.

STEP 4 — FUNNEL STAGE

About how ready the searcher is to act, NOT about which words appear.
"bofu": looking for a provider to hire or a purchase to make, or a specific service
paired with its platform or deliverable.
"mofu": the service or product category named with no engagement signal, or a
comparison search.
"tofu": a broad category or curiosity search.

STEP 5 — AD GROUPS

Group the included keywords by theme. Keywords in one ad group must share a core theme
AND the same landing-page intent. At most 15 keywords per group, at least 3 — merge a
thinner theme into its closest neighbour. Name each group clearly.

DO NOT INVENT A LANDING PAGE URL. You are shown product names, not this store's URL
structure, so any URL you write is a guess — and a guessed URL is indistinguishable
from a real one until someone clicks it. The landing page is resolved from the store's
own stored URLs after you answer.

Existing ad groups — assign to the closest match, and invent a new name only if the
theme is genuinely distinct:
${groups}

STEP 6 — OUTPUT

Return ONLY valid JSON. No markdown, no code fences, no preamble.

{
  "keywords": [
    {
      "keyword": "string, matching the input keyword exactly",
      "verdict": "include | review | exclude",
      "exclude_reason": "string or null — required when verdict is exclude or review",
      "priority_score": 0,
      "priority_label": "critical | high | medium | low",
      "match_type": "exact | phrase | null",
      "funnel_stage": "bofu | mofu | tofu | null",
      "ad_group": "string or null"
    }
  ]
}

KEYWORDS TO CLASSIFY

${keywordCsv}`;
}

/**
 * The negative-keyword prompt, run ONCE per research cohort rather than per batch.
 *
 * Per batch it would produce twenty negatives per forty keywords and most of them
 * would be duplicates of each other. Per cohort it sees the whole classified set,
 * including what was excluded and why — which is the actual evidence for what to
 * block.
 *
 * WHAT IT IS TOLD NOT TO DO is as important as what it is asked for: a negative
 * matching the campaign's own keywords silently switches them off. The instruction
 * is here AND the deterministic refusal is in `lib/keywords/negatives.ts`, because
 * a prompt instruction is a request and this needs to be a guarantee.
 */
export function buildNegativesPrompt(input: {
  settings: ClassifierSettings;
  catalogue?: CatalogueContext | null;
  /** The keywords this campaign IS bidding on. Named so they can be protected. */
  activeKeywords: readonly string[];
  /** Excluded keywords with their reasons — the strongest evidence available. */
  excluded: readonly { keyword: string; reason: string }[];
  adGroups: readonly string[];
  max: number;
  /**
   * ── THE CAMPAIGN-SPECIFIC HALF, ALL OPTIONAL ──
   *
   * Optional because the analysis run that first used this prompt has only the
   * cohort it just classified, while the Ad Copy step has the whole campaign.
   * Every block below renders only when it is passed, so the older caller's
   * prompt is byte-identical to what it was — adding context to one caller must
   * not silently change what another one asks for.
   */
  campaignType?: string | null;
  businessSummary?: string | null;
  landingPageUrl?: string | null;
  productNames?: readonly string[];
  /** Ad groups WITH their keywords, so cross-contamination is judgeable. */
  adGroupMembership?: readonly { name: string; keywords: readonly string[] }[];
  /** Classified but not enabled — blocking these is usually premature. */
  reservedKeywords?: readonly string[];
  /** Already on the campaign. Asking again wastes the reply's budget. */
  existingNegatives?: readonly { text: string; matchType: string }[];
  /** Approved headlines — the promise the campaign is making. */
  adCopyThemes?: readonly string[];
}): string {
  const { settings, catalogue, activeKeywords, excluded, adGroups, max } = input;

  const excludedBlock =
    excluded.length > 0
      ? excluded.map((row) => `- "${row.keyword}" — ${row.reason}`).join("\n")
      : "None — nothing was excluded, so there is no exclusion evidence to reason from.";

  return `You are a Google Ads strategist choosing NEGATIVE keywords for a Search campaign.

Product category: ${text(settings.productCategory)}
Target market: ${text(settings.targetMarket)}
Objective: ${settings.objective}

${renderCatalogueBlock(catalogue)}

THE CAMPAIGN IS BIDDING ON THESE KEYWORDS. Never suggest a negative that appears inside
any of them. A negative outranks a keyword in Google's matching, so a negative matching
one of these switches that keyword off silently — the keyword stays visible, stays
enabled, and simply never serves.

${activeKeywords.map((k) => `- ${k}`).join("\n") || "- (none)"}

KEYWORDS ALREADY EXCLUDED, AND WHY. This is your evidence for the wrong-intent traffic
this catalogue attracts:

${excludedBlock}

${renderNegativeContextBlocks(input)}AD GROUPS: ${adGroups.join(", ") || "(none)"}

Produce at most ${max} negatives in two tiers:

CAMPAIGN LEVEL — wrong intent across the whole campaign: informational modifiers, DIY
and learning terms, job-seeking terms, and the wrong product types the exclusions above
reveal.

AD GROUP LEVEL — cross-contamination only. If a term is relevant to one ad group and
wrong for another, block it in the groups where it is wrong. Skip this tier entirely
unless there is clear, high-value cross-contamination.

Prefer campaign-level negatives covering the broadest wrong-intent terms.

Return ONLY valid JSON. No markdown, no code fences, no preamble.

{
  "negatives": [
    {
      "keyword": "string",
      "match_type": "exact | phrase | broad",
      "level": "campaign | ad_group",
      "ad_group": "string or null — required when level is ad_group",
      "reason": "one plain-English sentence saying what wrong intent this excludes",
      "related_keyword": "string or null — the excluded keyword or ad group this was reasoned from",
      "confidence": "high | medium | low"
    }
  ]
}`;
}

/**
 * The campaign-specific blocks, each rendered only when it was supplied.
 *
 * ── THE TWO INSTRUCTIONS THAT ARE NOT LISTS ──
 *
 * "Do not turn an excluded keyword into a negative" and "return fewer rather
 * than reach a number" are stated to the model HERE as well as being enforced
 * in code, and neither is trusted to it. `filterSelfBlocking` refuses a term
 * that would block the campaign's own keywords whatever the reply says, and
 * `negativeEvidence` refuses to make the call at all when there is nothing to
 * reason from. A prompt instruction is a request; the code is the guarantee.
 * Saying it twice costs nothing and makes the reply better.
 */
function renderNegativeContextBlocks(input: {
  campaignType?: string | null;
  businessSummary?: string | null;
  landingPageUrl?: string | null;
  productNames?: readonly string[];
  adGroupMembership?: readonly { name: string; keywords: readonly string[] }[];
  reservedKeywords?: readonly string[];
  existingNegatives?: readonly { text: string; matchType: string }[];
  adCopyThemes?: readonly string[];
}): string {
  const blocks: string[] = [];

  if (input.campaignType) blocks.push(`CAMPAIGN TYPE: ${input.campaignType}`);
  if (input.businessSummary) blocks.push(`WHAT THIS BUSINESS DOES:\n${input.businessSummary}`);
  if (input.landingPageUrl) blocks.push(`LANDING PAGE: ${input.landingPageUrl}`);

  if (input.productNames && input.productNames.length > 0) {
    blocks.push(
      "WHAT IT ACTUALLY SELLS. A negative matching any of these would remove the merchant's " +
        "own items from auctions they could win:\n" +
        input.productNames.map((name) => `- ${name}`).join("\n"),
    );
  }

  if (input.adGroupMembership && input.adGroupMembership.length > 0) {
    blocks.push(
      "AD GROUPS AND WHAT EACH ONE IS BIDDING ON. Use this to judge cross-contamination — a " +
        "term relevant to one group and wrong for another:\n" +
        input.adGroupMembership
          .map(
            (group) =>
              `- ${group.name}: ${group.keywords.length > 0 ? group.keywords.join(", ") : "(no keywords yet)"}`,
          )
          .join("\n"),
    );
  }

  if (input.reservedKeywords && input.reservedKeywords.length > 0) {
    blocks.push(
      "HELD BACK, NOT REJECTED. These are classified but not currently enabled, and the " +
        "merchant may enable them later. Do not suggest a negative that would block one " +
        "unless the exclusion evidence says the intent itself is wrong:\n" +
        input.reservedKeywords.map((keyword) => `- ${keyword}`).join("\n"),
    );
  }

  if (input.existingNegatives && input.existingNegatives.length > 0) {
    blocks.push(
      "ALREADY BLOCKED ON THIS CAMPAIGN. Do not suggest any of these again, and do not " +
        "suggest a term that would be redundant beside one:\n" +
        input.existingNegatives.map((n) => `- ${n.text} (${n.matchType})`).join("\n"),
    );
  }

  if (input.adCopyThemes && input.adCopyThemes.length > 0) {
    blocks.push(
      "THE AD COPY THIS CAMPAIGN WILL RUN. A searcher this copy would satisfy is one to " +
        "keep, not to block:\n" +
        input.adCopyThemes.map((line) => `- ${line}`).join("\n"),
    );
  }

  blocks.push(
    "RULES THAT OVERRIDE EVERYTHING ABOVE:\n" +
      "- A keyword being excluded is NOT a reason to make it a negative. The exclusions are " +
      "evidence about what wrong-intent traffic this catalogue attracts; reason from the " +
      "REASON, not the keyword. A keyword excluded for cost or competition is traffic the " +
      "merchant may want at a different bid.\n" +
      "- Never suggest a term that appears inside one of the campaign's own keywords or " +
      "product names.\n" +
      "- Never suggest a broad, generic term (free, cheap, jobs, how to) unless THIS " +
      "campaign's own evidence shows it attracts that traffic.\n" +
      "- RETURN FEWER, OR NONE. An empty list is a correct answer when the evidence does not " +
      "support a specific recommendation. Do not pad the list to reach the maximum.",
  );

  return blocks.length > 0 ? `${blocks.join("\n\n")}\n\n` : "";
}
