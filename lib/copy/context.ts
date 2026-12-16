import type { BusinessKind, CampaignObjective, CampaignType } from "../domain/vocabulary";
import { buildCopyFacts, renderFactsBlock, type CopyFacts, type CopyFactsInput } from "./facts";
import { buildStoreVocabulary, storeForeignNegatives, type StoreVocabulary } from "./asset-vocabulary";
import { RSA_TARGET_DESCRIPTIONS, RSA_TARGET_HEADLINES } from "./draft";
import { MAX_DESCRIPTION_CHARS, MAX_HEADLINE_CHARS } from "./rsa";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT THE COPY WRITER IS ALLOWED TO KNOW. **PURE.**
//
// One assembled context, built once, read by the drafter, the repair pass, the
// asset generators and the policy reviewer. One context is the point: a
// reviewer that judges copy against different evidence than the drafter was
// given produces the failure the reference recorded — a true figure printed on
// the campaign's own landing page, blocked as "fabricated", because only one of
// the two had seen the page.
//
// ── EVERY INPUT IS THE WORKSPACE'S OWN ──
//
// The catalogue block the store crawl already computed, the keywords a human
// enabled, the ad groups the classifier named, the campaign's landing page, the
// campaign's own negatives. Nothing is fetched here and nothing is inferred
// about a business from its name.
//
// ── THE KEYWORDS ARE CONTEXT, NOT A LIST TO COPY ──
//
// A headline that is a keyword phrase is a search query with no persuasive
// value. The prompt says so, and `stripKeywordVerbatim` enforces it afterwards,
// because a prompt rule is something a model can ignore.
// ─────────────────────────────────────────────────────────────────────────────

/** Keywords shown to the writer. Enough to cover the launch set, not the pool. */
export const MAX_PROMPT_KEYWORDS = 25;
/** Keywords short enough to sit inside a 30-character headline. */
const EMBEDDABLE_MAX = MAX_HEADLINE_CHARS - 2;

export interface ContextKeyword {
  text: string;
  funnelStage?: string | null;
  priorityLabel?: string | null;
  adGroupName?: string | null;
}

export interface ContextAdGroup {
  name: string;
  keywordCount?: number;
  finalUrl?: string | null;
}

export interface CopyContextInput extends Omit<CopyFactsInput, "landingPageText"> {
  businessKind: BusinessKind;
  campaignType: CampaignType;
  objective: CampaignObjective;
  /** The business, named from its own URL. Never a hardcoded brand. */
  storeLabel: string;
  storeName?: string | null;
  brandTone?: string | null;
  brandVoice?: string | null;
  targetAudience?: string | null;
  /** Only the keywords a human enabled. The ones the campaign will actually run. */
  keywords?: readonly ContextKeyword[] | null;
  adGroups?: readonly ContextAdGroup[] | null;
  /** The campaign's own negative keywords, as plain terms. */
  negatives?: readonly string[] | null;
  landingPage?: { url: string; title: string | null; text: string } | null;
}

export interface CopyContext {
  businessKind: BusinessKind;
  objective: CampaignObjective;
  storeLabel: string;
  facts: CopyFacts;
  vocabulary: StoreVocabulary;
  /** Every enabled keyword's text, for the verbatim-headline guard. */
  keywordPhrases: string[];
  keywordCount: number;
  adGroupNames: string[];
  /** Negatives this business's own words never use — safe to forbid outright. */
  excludedTerms: string[];
  landingPage: { url: string; title: string | null; text: string } | null;
  /** Rendered prompt sections, so every caller shows the writer the same thing. */
  blocks: {
    business: string;
    facts: string;
    keywords: string;
    landingPage: string;
    excludedTerms: string;
  };
}

function clean(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Dedupe keywords by text, keep the enabled order, cap for the prompt.
 *
 * A pipeline holds several match-type rows per keyword; showing the writer the
 * same phrase three times spends tokens saying nothing.
 */
function uniqueKeywords(keywords: readonly ContextKeyword[]): ContextKeyword[] {
  const seen = new Set<string>();
  const out: ContextKeyword[] = [];
  for (const keyword of keywords) {
    const text = clean(keyword.text);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...keyword, text });
  }
  return out;
}

/** What the writer is told about the searches it has to match. */
export interface KeywordSection {
  /** Every unique keyword's text, for the verbatim-headline guard. */
  phrases: string[];
  count: number;
  /** The rendered prompt block, built from the capped set. */
  block: string;
}

/**
 * Dedupe, cap and render one set of keywords.
 *
 * Extracted so the CAMPAIGN context and an AD GROUP's narrowed context render
 * this section identically — `scopeContextToAdGroup` calls it with that group's
 * own keywords. Two spellings of this block would mean a per-group prompt that
 * describes intent differently from the campaign prompt for no reason anyone
 * chose.
 */
export function buildKeywordSection(keywords: readonly ContextKeyword[]): KeywordSection {
  const unique = uniqueKeywords(keywords);
  const shown = unique.slice(0, MAX_PROMPT_KEYWORDS);

  const byStage = (stage: string) =>
    shown
      .filter((k) => (k.funnelStage ?? "").toUpperCase() === stage)
      .slice(0, 3)
      .map((k) => k.text);

  const funnel = [
    byStage("BOFU").length ? `BOFU (buy intent): ${byStage("BOFU").join(", ")}` : "",
    byStage("MOFU").length ? `MOFU (consideration): ${byStage("MOFU").join(", ")}` : "",
    byStage("TOFU").length ? `TOFU (awareness): ${byStage("TOFU").join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n  ");

  const embeddable = shown.filter((k) => [...k.text].length <= EMBEDDABLE_MAX).slice(0, 8);

  const block = [
    shown.length > 0
      ? `WHAT PEOPLE SEARCH TO REACH THIS AD (context for the reader's intent — NOT a list to copy):\n  ${shown
          .map(
            (k) =>
              `${k.text}${k.priorityLabel ? ` [${k.priorityLabel}]` : ""}${k.funnelStage ? ` (${k.funnelStage})` : ""}`,
          )
          .join("\n  ")}`
      : "WHAT PEOPLE SEARCH TO REACH THIS AD: no keywords have been enabled yet.",
    funnel ? `\nFUNNEL STAGE BREAKDOWN:\n  ${funnel}` : "",
    embeddable.length > 0
      ? `\nKeywords short enough to weave into a headline if it reads naturally (reference only — never use one as a standalone headline):\n  ${embeddable
          .map((k) => k.text)
          .join("\n  ")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  return { phrases: unique.map((k) => k.text), count: unique.length, block };
}

export function buildCopyContext(input: CopyContextInput): CopyContext {
  const keywordSection = buildKeywordSection(input.keywords ?? []);

  const facts = buildCopyFacts({
    businessKind: input.businessKind,
    promptBlock: input.promptBlock,
    niche: input.niche,
    products: input.products,
    pages: input.pages,
    landingPageText: input.landingPage?.text ?? null,
    currencyCode: input.currencyCode,
  });

  const vocabulary = buildStoreVocabulary(
    (input.products ?? []).map((product) => ({
      name: product.name,
      description: product.description,
      category: null,
    })),
    [
      ...(clean(input.niche) ? [clean(input.niche)] : []),
      // The classifier's own ad group names are categories this business has in
      // its structure — the merchant's grouping of their own keywords.
      ...(input.adGroups ?? []).map((group) => clean(group.name)).filter(Boolean),
    ],
  );

  const excludedTerms = storeForeignNegatives(
    (input.negatives ?? []).map(clean).filter(Boolean),
    vocabulary,
    facts.policy.join(" "),
  );

  const adGroupNames = [...new Set((input.adGroups ?? []).map((g) => clean(g.name)).filter(Boolean))];

  const identity = [
    `Business: ${clean(input.storeName) || input.storeLabel} (${input.storeLabel})`,
    clean(input.niche) ? `What it does: ${clean(input.niche)}` : "",
    input.businessKind === "ecommerce"
      ? "This is an E-COMMERCE campaign: the searcher can buy a product."
      : input.businessKind === "services"
        ? "This is a SERVICES / LEAD-GENERATION campaign: the searcher is looking to hire, enquire or book — there is no basket and no checkout."
        : "How this business sells has not been determined, so write as though the searcher is enquiring rather than buying.",
    clean(input.brandTone) ? `Brand tone: ${clean(input.brandTone)}` : "",
    clean(input.brandVoice) ? `Brand voice: ${clean(input.brandVoice)}` : "",
    clean(input.targetAudience) ? `Who it serves: ${clean(input.targetAudience)}` : "",
    adGroupNames.length > 0 ? `Themes in this campaign: ${adGroupNames.slice(0, 8).join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const landingPageBlock = input.landingPage
    ? `THIS CAMPAIGN'S LANDING PAGE — READ THIS BEFORE ANYTHING ELSE
URL: ${input.landingPage.url}
${input.landingPage.title ? `Page title: ${input.landingPage.title}\n` : ""}What the page says: ${input.landingPage.text}

THE PAGE ABOVE IS WHAT THIS CAMPAIGN SELLS. Every ad here opens it, so it — not the business's wider offer — is the subject. Anything listed elsewhere that this page does not cover is NOT what the visitor will land on, so do not advertise it. Draw your specifics from this page: the deliverables it names, the problems it says it solves, the kind of customer it serves. That detail is what makes ${RSA_TARGET_HEADLINES} headlines genuinely different from one another rather than ${RSA_TARGET_HEADLINES} rewordings of the page title.

Figures this business states about ITSELF — projects completed, years in business, team size — are yours to use freely. Anything it attributes to one client is that client's; see the claim rules above.`
    : "";

  const excludedBlock =
    excludedTerms.length > 0
      ? `EXCLUDED TERMS (this campaign's negative keywords, none of which this business's own text uses — never write any of these, in any form):\n  ${excludedTerms
          .slice(0, 30)
          .join(", ")}`
      : "";

  return {
    businessKind: input.businessKind,
    objective: input.objective,
    storeLabel: input.storeLabel,
    facts,
    vocabulary,
    keywordPhrases: keywordSection.phrases,
    keywordCount: keywordSection.count,
    adGroupNames,
    excludedTerms,
    landingPage: input.landingPage ?? null,
    blocks: {
      business: identity,
      facts: renderFactsBlock(facts),
      keywords: keywordSection.block,
      landingPage: landingPageBlock,
      excludedTerms: excludedBlock,
    },
  };
}

/**
 * Which angles the headline set has to cover, by campaign objective.
 *
 * The objective picks the EMPHASIS and nothing else — it never touches bidding,
 * which is decided at launch. A lead-gen set that is fifteen variations of "Get
 * a Quote" is a worse ad than one that also says who the business is and why it
 * can be trusted, and the same is true the other way for sales.
 */
/**
 * The angle briefs a headline set has to cover, as a LIST rather than a block.
 *
 * A list because the drafter now works in batches: each batch is handed a
 * DISJOINT slice of these angles, which is what keeps thirty candidates varied
 * when the batches are written in parallel and cannot see each other's output.
 * One shared "cover these angles" block would have every batch reaching for the
 * same two.
 */
/**
 * THE EVIDENCE IS TOO SMALL TO SUPPORT ANY CLAIM ABOUT WHAT THIS BUSINESS SELLS.
 *
 * Found live (2026-12-16): a store whose crawl held only a niche ("canvas prints") got
 * descriptions like "browse styles and sizes … suited to different rooms and tastes". The
 * writer was not careless: its angles ("range, choice or availability", "a concrete
 * benefit", "compare options", "the problem this solves") ASKED for material the evidence
 * does not contain, so it invented it, the groundedness check rightly failed, and the
 * copy could not clear the policy review however often it was regenerated.
 *
 * So when the facts are this thin the writer is given only angles it can satisfy
 * truthfully. Nothing is invented to pass: the copy is plainer, and the review's
 * differentiation check may still call it generic — which is a warning, not a blocker.
 * Real, specific copy needs real storefront content and a re-crawl.
 *
 * "Thin" = fewer than three fact lines (the niche counts as one), no trust signal, no
 * published policy and no readable landing page. A store with a real catalogue has dozens.
 */
export function hasThinEvidence(context: Pick<CopyContext, "facts" | "landingPage">): boolean {
  return (
    context.facts.product.length < 3 &&
    context.facts.trustSignals.length === 0 &&
    context.facts.policy.length === 0 &&
    !context.landingPage
  );
}

/** Angles a writer can satisfy with NO facts: they vary the action, never assert anything. */
const THIN_EVIDENCE_ANGLES = [
  "name the subject plainly, in the searcher's own words, as something they can ask about",
  "invite a question — one specific way to ask (ask, enquire, check, find out)",
  "invite the reader to describe what they have in mind and send it over",
  "point to the first step: send a message, get in touch, talk to the team",
  "say what happens after they reach out, in plain terms and promising nothing about speed or outcome",
];

function headlineAngles(objective: CampaignObjective, kind: BusinessKind, thin = false): string[] {
  if (thin) return [...THIN_EVIDENCE_ANGLES];
  const commercial =
    kind === "ecommerce"
      ? [
          "a clear buying call to action (a DIFFERENT phrase in each)",
          "range, choice or availability",
        ]
      : [
          "a clear enquiry call to action — talk to, book, request, get a plan (a DIFFERENT phrase in each)",
          "how the engagement works: who you deal with, how fast, what the first step is",
        ];

  return [
    "name the specific thing being offered, in the searcher's own words",
    "state a concrete benefit or outcome the reader gets",
    "carry a trust signal — but ONLY one that appears in the evidence above",
    "differentiate: what this business does that a competitor's ad would not claim",
    "address an objection or a hesitation the reader plausibly has",
    ...commercial,
  ].concat(
    objective === "leads"
      ? ["make acting feel like a small, clear step rather than a purchase"]
      : objective === "sales"
        ? ["speak to the decision to buy"]
        : ["lead with what the business is and what it offers"],
  );
}

/**
 * Splits the angles into `count` disjoint, deterministic slices.
 *
 * Round-robin rather than contiguous chunks, so every batch gets a mix of
 * "what it is" and "why act" angles instead of one batch owning all the calls
 * to action. Deterministic so two runs of the same campaign ask for the same
 * spread — a random partition would make a regeneration's variety a matter of
 * luck.
 */
export function splitAngles(angles: readonly string[], count: number): string[][] {
  const slices: string[][] = Array.from({ length: Math.max(1, count) }, () => []);
  angles.forEach((angle, index) => {
    slices[index % slices.length].push(angle);
  });
  return slices;
}

/** One batch of work: what to write, how many, and which angles to cover. */
export type DraftPart =
  | { kind: "headlines"; count: number; angles: readonly string[]; batch: number; batches: number }
  | { kind: "descriptions"; count: number };

/** Added to every prompt when `hasThinEvidence`. Ends with a blank line, so it can be spliced in. */
const THIN_EVIDENCE_RULES = `THIN EVIDENCE — READ THIS BEFORE WRITING (the evidence above is too small to support any claim about what this business sells, so the only copy that can clear the policy review is copy that asserts nothing checkable):
- Write plain ENQUIRY copy about the subject: ask, enquire, get in touch, send a message, tell us what you have in mind, talk to the team.
- NEVER imply a range or choice: no "styles", "sizes", "options", "designs", "collection", "range", "variety", "selection", "browse", "compare", "explore", "find the right fit", "suited to", "for every room or taste".
- NEVER claim quality, speed, price, materials, customisation ("custom", "your way", "tailored", "made to order"), experience or expertise ("expert", "experienced", "professional", "trusted"), or that the reader has a need.
- Do not describe what the product IS beyond the plain subject name. A description that sounds specific but is not in the evidence is exactly what fails.
- Be DIFFERENT through the action and the first step, never through invented facts: each line uses a different verb and a different way to get in touch, and no two lines open with the same word.

`;

/**
 * The evidence every batch shares, rendered once.
 *
 * Identical across batches on purpose: a headline written against different
 * evidence than its neighbours is a headline the reviewer will judge by rules
 * the writer never saw.
 */
function sharedBlocks(context: CopyContext): string {
  return `${context.blocks.business}

${context.blocks.facts}

${context.blocks.landingPage ? `${context.blocks.landingPage}\n\n` : ""}${context.blocks.keywords}

${context.blocks.excludedTerms ? `${context.blocks.excludedTerms}\n\n` : ""}CRITICAL RULE — READ FIRST:
A headline that is just a keyword phrase ("shopify development agency", "canvas wall art") is NOT valid ad copy — it is a search query with no persuasive value, and real advertisers never ship it. EVERY line must be a complete, persuasive phrase a human copywriter would write: a benefit, an action, a feature, a trust signal or a value proposition — never a noun phrase lifted from the keyword list.

GROUNDEDNESS RULE (equally critical — a false claim here is a legal and trust problem, not a style problem):
Every factual claim about what this business is, makes, holds or promises must already appear in the evidence above, or be a clear synonym of something there.
- Do NOT upgrade softer wording into a stronger claim. "Crafted" or "thoughtfully made" does NOT licence "handcrafted", "handmade" or "hand-painted" — those assert human manufacture, a different fact.
- Do NOT invent a guarantee, a return window, free shipping, a delivery time, a payment method or a discount code. If it is not in the evidence, this business has not published it.
- Do NOT invent a certification, an award, a client count, a rating or a percentage.
- When the evidence DOES list a trust signal, USE IT — it is verified, and it is the strongest material available.
- Descriptive, emotional and benefit language is NOT restricted by this rule. Only checkable factual claims are.

THREE CLAIMS THAT LOOK SAFE AND ARE NOT. Each of these has reached a live ad from this app, and each is refused automatically, so writing one costs you the line:
- A CLIENT'S RESULT IS NOT YOUR RESULT. Any outcome the evidence attributes to ONE named client or case study belongs to that client — a figure, a percentage, or a described improvement like a drop in checkout abandonment. You may quote it ONLY alongside that client's name. You may NEVER restate it as what this business generally delivers, as a capability, or as what a new customer can expect. "Cut Checkout Drop-Off Fast" is this mistake: it turns one client's measured result into a general promise.
- A GUARANTEE IS STILL A GUARANTEE WHEN PHRASED AS AN ABSENCE. "Without downtime", "zero data loss", "no disruption", "no hidden fees" are commitments about what will not go wrong. Write one only if the evidence states that exact promise. If the evidence says "without losing rankings", you may say THAT and nothing wider.
- HOW THE CUSTOMER IS SERVED IS A CLAIM. "Talk directly to senior devs", "direct access to", "a dedicated manager" describe the engagement, and a business that routes enquiries differently has just been mis-sold. Say it only if the evidence says it.

${hasThinEvidence(context) ? THIN_EVIDENCE_RULES : ""}WHAT THE POLICY REVIEW REFUSES (these are the exact categories a reviewer checks this copy against before it can launch — a line that trips one is sent back, so writing one costs you the line):
- A PROMISED OUTCOME IS A GUARANTEE. "Rank higher", "double your sales", "cut costs by half", "results in 30 days" all promise a result you cannot control. Describe what you DO, not what the customer will get, unless the evidence states that outcome as a commitment.
- NO RESTRICTED-CATEGORY PROMISES: nothing that reads as a health, medical, financial or income claim, and no before/after framing ("from struggling to selling out").
- DO NOT ADDRESS THE READER'S SITUATION, even indirectly. "Struggling with abandoned carts?", "Tired of slow themes?" and "Still on an outdated store?" all call out the reader's circumstances, which Google refuses however rhetorically it is phrased. Write about the service, not about the reader's problem as though you knew they had it.
- NO URGENCY THE EVIDENCE DOES NOT STATE, in headlines OR descriptions. No deadline, countdown, "limited", "ending soon" or scarcity unless the evidence names a real one.
- NO OTHER COMPANY'S NAME OR BRAND, unless the evidence shows this business is an authorised partner and says so.
- The copy must match the landing page shown above. Do not promise a product, offer or page that is not there.
- NO ALL-CAPS WORDS and no repeated punctuation ("!!", "???").

CHARACTERS (strict):
- Plain text only: letters, numbers and ordinary punctuation. Currency symbols, "+", "&", "%", ® ™ © ° are fine.
- NEVER use a decorative symbol or an emoji — no star, check, arrow, heart, bullet or pictograph. Google rejects the ENTIRE AD under its SYMBOLS policy for a single one, so this costs the whole set, not one line. In particular never render a rating with a symbol: write "Rated 4.8", never "4.8" followed by a star glyph.
- Never make an unsubstantiated superlative or absolute claim ("best", "#1", "guaranteed"), never fabricate urgency or scarcity, and never call out the reader's personal attributes or circumstances.`;
}

/**
 * The prompt for ONE batch.
 *
 * ── WHY THE DRAFTER WORKS IN BATCHES AT ALL ──
 *
 * It asked for thirty headlines and eight descriptions in a single reply. On a
 * reasoning model the thinking and the answer share one output ceiling, so the
 * JSON arrived cut off — `stop_reason: "max_tokens"` — and the client correctly
 * refused the whole run. The merchant saw "the reply was longer than this app
 * allows" and got nothing, every time, because the request was identical on each
 * retry. The project had already diagnosed exactly this for the keyword
 * classifier; the copy drafter simply had not learned it yet.
 *
 * Batching fixes it at the cause rather than by asking for less copy: the final
 * requirement is still 15 + 4 and the drafter still over-draws to 30 + 8. What
 * changed is that no single reply has to carry all of it.
 */
export function renderDrafterPrompt(
  context: CopyContext,
  part: DraftPart,
  feedback = "",
): string {
  if (part.kind === "descriptions") {
    return `You are a senior Google Ads copywriter writing the DESCRIPTIONS of a Responsive Search Ad. Write persuasive, human copy — not restated search queries.

${sharedBlocks(context)}

DESCRIPTION RULES (strict):
- Write ${part.count} unique descriptions. AIM FOR 70-85 CHARACTERS EACH; ${MAX_DESCRIPTION_CHARS} including spaces is a hard ceiling. Only the best ${RSA_TARGET_DESCRIPTIONS} are kept, so the extra are margin.
- COUNT THE CHARACTERS BEFORE YOU RETURN EACH ONE. One over ${MAX_DESCRIPTION_CHARS} is pulled back to its last COMPLETE SENTENCE and everything after it is LOST. Never end mid-thought, and never leave a phone number or a figure in the part that would be cut.
- That is ONE sentence, or two very short ones — roughly twelve words, not twenty-five.
${
  hasThinEvidence(context)
    ? `- Description 1: invite a question about the plain subject and say how to ask.
- Description 2: invite the reader to describe what they have in mind and send it.
- Description 3: point to the first step — get in touch or talk to the team.
- Description 4: say a reply follows, promising nothing about speed, price or outcome.
- The rest: spares in any of those angles. Each uses a different verb and a different opening word, and none implies a range, a style, a size, a choice or a comparison.`
    : `- Description 1: the strongest commercial angle — what the reader gets and what to do next.
- Description 2: comparison, capability or a verified trust signal.
- Description 3: the problem this solves, for the reader who is still deciding.
- Description 4: proof or reassurance, only where the evidence supports it — otherwise another benefit.
- The rest: spares in any of those angles, so a discarded line does not leave the set short.`
}
- DIVERSITY (strict): a DIFFERENT call to action in each, and a different opening structure in each.
- NO MANUFACTURED URGENCY: no "act now", "don't miss out", "limited time" or deadline unless the evidence states a real one. The headline rules carry this too — it applies to the whole ad.
- Weave keywords in only where they read naturally. Never force an exact match, and never stuff more than one keyword phrase into one description. The line should still read as a continuation of what the searcher typed, not as a sentence about a different subject.${feedback}

Return ONLY valid JSON — no markdown, no commentary:
{ "descriptions": [ ${part.count} strings ] }`;
  }

  return `You are a senior Google Ads copywriter writing HEADLINES for a Responsive Search Ad. Write persuasive, human copy — not restated search queries.

${sharedBlocks(context)}

THIS IS BATCH ${part.batch} OF ${part.batches}. Other batches are writing the rest of the set against the SAME evidence, so stick to the angles below — they are yours alone, and covering someone else's produces two headlines making the same point.

YOUR ANGLES FOR THIS BATCH (spread your ${part.count} headlines across them; do not label them in the output):
${part.angles.map((angle) => `- ${angle}`).join("\n")}

HEADLINE RULES (strict):
- Write ${part.count} unique headlines. AIM FOR 20-26 CHARACTERS EACH; ${MAX_HEADLINE_CHARS} including spaces is a hard ceiling you must never reach for.
- COUNT THE CHARACTERS OF EACH HEADLINE BEFORE YOU RETURN IT, one by one, spaces included. Anything over ${MAX_HEADLINE_CHARS} is DISCARDED WHOLE — never shortened for you, because cutting one leaves half a thought ("Transparent Pricing, No"). Four short words is usually the right size; five is usually too many.
- Every headline must be a COMPLETE thought. Never end on a preposition, article, conjunction or dangling adjective.
- DIVERSITY (strict): no two of your headlines may start with the same word.
- DIVERSITY (strict): no two may centre on the same core idea.
- CTA DIVERSITY (strict): each call-to-action phrase may be used in AT MOST ONE headline.
- NO MANUFACTURED URGENCY: do not end on "Now" or "Today", and do not use "Hurry" or "Limited time", unless the evidence states a real deadline or constraint.${feedback}

Return ONLY valid JSON — no markdown, no commentary:
{ "headlines": [ ${part.count} strings ] }`;
}

/** The angle slices each headline batch owns, for a given batch count. */
export function headlineBatchAngles(context: CopyContext, batches: number): string[][] {
  return splitAngles(
    headlineAngles(context.objective, context.businessKind, hasThinEvidence(context)),
    batches,
  );
}
