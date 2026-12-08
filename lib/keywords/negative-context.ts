import type { CampaignObjective, CampaignType, KeywordMatchType } from "../domain/vocabulary";
import { normalizeTerm } from "./term-text";

// ─────────────────────────────────────────────────────────────────────────────
// THE EVIDENCE ONE CAMPAIGN'S NEGATIVES MAY BE REASONED FROM. **PURE.**
//
// ── EVERY FIELD HERE BELONGS TO ONE PIPELINE, AND THAT IS THE POINT ──
//
// A negative keyword is a decision to stop showing ads for a search. Generated
// from the wrong campaign's evidence it blocks traffic the merchant wanted, and
// nothing reports it — the keyword stays enabled and simply never serves. So
// this module takes ONE pipeline's rows and builds ONE prompt context: there is
// no parameter here that could carry another campaign's keywords, another
// workspace's store, or an account-level list, because every caller passes rows
// a `workspaceId`-scoped repository returned.
//
// It is PURE for the same reason `campaign-presence.ts` is: the interesting
// decisions — what counts as evidence, which keywords are protected, when to
// return nothing — are all testable against literals rather than by arranging a
// crawl, a classifier run and an ad account.
//
// ── "EXCLUDED" IS EVIDENCE, NOT A VERDICT ──
//
// The instruction this module exists to honour: do NOT turn a keyword into a
// negative because it was classified `exclude`. The classifier excludes for
// reasons that have nothing to do with wrong intent — too expensive, too
// competitive, too little volume — and blocking those is blocking traffic the
// merchant might well want later at a different bid. So the exclusion REASON
// travels to the model as evidence about what this catalogue attracts, and the
// model is asked to reason from it; the keyword itself is never promoted.
//
// `protectedTerms` is the other half and it is a hard refusal downstream:
// `filterSelfBlocking` drops anything matching the campaign's own keywords,
// products or category, whatever the model says.
// ─────────────────────────────────────────────────────────────────────────────

export interface NegativeAdGroupContext {
  name: string;
  /** What this group is actually bidding on — the intent it represents. */
  keywords: string[];
}

export interface NegativeCampaignContext {
  campaignType: CampaignType;
  objective: CampaignObjective;
  /** The store's own words. Null when nothing has been crawled. */
  businessSummary: string | null;
  niche: string | null;
  landingPageUrl: string | null;
  /** Names only, capped. Grounding for what the merchant actually sells. */
  productNames: string[];
  /** The keywords this campaign is bidding on. NEVER suggestable as negatives. */
  activeKeywords: string[];
  /** Excluded keywords WITH their reasons. Evidence, never promoted directly. */
  excluded: { keyword: string; reason: string }[];
  /** Classified but not enabled. Blocking these is usually premature. */
  reservedKeywords: string[];
  adGroups: NegativeAdGroupContext[];
  /** Already on this campaign, so the model is not asked to repeat them. */
  existingNegatives: { text: string; matchType: KeywordMatchType }[];
  /** Headlines the merchant approved — the promise the campaign is making. */
  adCopyThemes: string[];
}

/** Caps, so one enormous campaign cannot push the prompt past its ceiling. */
export const MAX_CONTEXT_KEYWORDS = 150;
export const MAX_CONTEXT_EXCLUDED = 60;
export const MAX_CONTEXT_PRODUCTS = 25;
export const MAX_CONTEXT_AD_GROUP_KEYWORDS = 12;
export const MAX_CONTEXT_COPY = 8;

export interface NegativeContextInput {
  campaignType: CampaignType;
  objective: CampaignObjective;
  businessSummary?: string | null;
  niche?: string | null;
  landingPageUrl?: string | null;
  productNames?: readonly string[];
  /** Every keyword row this pipeline holds, with its classification. */
  keywords: readonly {
    text: string;
    enabled: boolean;
    isSeed?: boolean;
    verdict?: string | null;
    excludeReason?: string | null;
    adGroupName?: string | null;
  }[];
  adGroups: readonly { name: string }[];
  existingNegatives: readonly { text: string; matchType: KeywordMatchType }[];
  headlines?: readonly string[];
}

/**
 * Assembles one campaign's context. **PURE.**
 *
 * The ad groups come from the PLAN, and their keyword membership from the
 * keyword rows' own `adGroupName` — the same field the grouping rule reads, so
 * what the model is told a group contains is what the launch will actually put
 * in it.
 */
export function buildNegativeContext(input: NegativeContextInput): NegativeCampaignContext {
  const real = input.keywords.filter((row) => !row.isSeed);

  const activeKeywords = real
    .filter((row) => row.enabled)
    .map((row) => row.text.trim())
    .filter(Boolean)
    .slice(0, MAX_CONTEXT_KEYWORDS);

  // THE REASON IS REQUIRED, not the verdict. A row excluded with no recorded
  // reason is not evidence about intent — it is a row nobody can reason from,
  // and passing it would invite the model to infer a reason of its own.
  const excluded = real
    .filter((row) => row.verdict === "exclude" && (row.excludeReason ?? "").trim().length > 0)
    .map((row) => ({ keyword: row.text.trim(), reason: (row.excludeReason ?? "").trim() }))
    .filter((row) => row.keyword)
    .slice(0, MAX_CONTEXT_EXCLUDED);

  const reservedKeywords = real
    .filter((row) => !row.enabled && row.verdict === "review")
    .map((row) => row.text.trim())
    .filter(Boolean)
    .slice(0, MAX_CONTEXT_KEYWORDS);

  // Membership from the rows themselves. A planned group with no enabled
  // keywords is still listed — "this group exists and is empty" is information
  // the model can use, and inventing members for it would not be.
  const byGroup = new Map<string, string[]>();
  for (const group of input.adGroups) byGroup.set(group.name, []);
  for (const row of real) {
    if (!row.enabled) continue;
    const name = row.adGroupName?.trim();
    if (!name) continue;
    const bucket = byGroup.get(name);
    if (bucket) bucket.push(row.text.trim());
    else byGroup.set(name, [row.text.trim()]);
  }

  return {
    campaignType: input.campaignType,
    objective: input.objective,
    businessSummary: text(input.businessSummary),
    niche: text(input.niche),
    landingPageUrl: text(input.landingPageUrl),
    productNames: (input.productNames ?? [])
      .map((name) => name.trim())
      .filter(Boolean)
      .slice(0, MAX_CONTEXT_PRODUCTS),
    activeKeywords,
    excluded,
    reservedKeywords,
    adGroups: [...byGroup.entries()].map(([name, keywords]) => ({
      name,
      keywords: keywords.slice(0, MAX_CONTEXT_AD_GROUP_KEYWORDS),
    })),
    existingNegatives: input.existingNegatives.map((negative) => ({
      text: negative.text,
      matchType: negative.matchType,
    })),
    adCopyThemes: (input.headlines ?? [])
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, MAX_CONTEXT_COPY),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// THE EVIDENCE GATE
// ─────────────────────────────────────────────────────────────────────────────

export type MissingEvidence =
  /** No keywords are enabled, so there is no campaign to reason about. */
  | "no_active_keywords"
  /** Nothing about what this business actually is. */
  | "no_business_context"
  /** No exclusion reasons and no ad-group structure to reason from. */
  | "no_intent_evidence";

export interface EvidenceVerdict {
  sufficient: boolean;
  missing: MissingEvidence[];
  /** One sentence naming what is missing. Null when it is sufficient. */
  message: string | null;
}

/**
 * Is there enough of THIS campaign to reason from?
 *
 * ── WHY A GATE AT ALL ──
 *
 * The instruction is explicit: *"If there is not enough campaign-specific
 * evidence, return fewer recommendations or none. Do NOT fill the UI with
 * generic negatives just to reach a number."*
 *
 * A model asked for twenty negatives with nothing to go on will produce twenty —
 * `free`, `cheap`, `diy`, `jobs`, `how to` — and they will look plausible. That
 * is the exact failure the reference recorded: a hard-coded list of `free, diy,
 * tutorial, course, template, download` that deleted good traffic for a store
 * selling precisely those things. Generic negatives are not a weaker version of
 * campaign-specific ones; they are a different and worse thing, and the honest
 * output when the evidence is absent is NONE.
 *
 * So the call is refused BEFORE it is made — which also means an evidence-less
 * campaign never spends the merchant's metered allowance to be told nothing.
 *
 * ── THE THREE REQUIREMENTS ──
 *
 * 1. ACTIVE KEYWORDS. Without them there is no campaign: nothing to protect,
 *    and nothing that says what the ads are for.
 * 2. BUSINESS CONTEXT — a niche, a summary, products or a landing page. Without
 *    it the model cannot tell a wrong-intent term from the merchant's own
 *    product, which is the one mistake that is silent and expensive.
 * 3. INTENT EVIDENCE — exclusion reasons, or more than one ad group. Either
 *    tells the model something about what this campaign attracts and does not
 *    want. With neither, anything it produces is a guess about a generic
 *    advertiser.
 */
export function negativeEvidence(context: NegativeCampaignContext): EvidenceVerdict {
  const missing: MissingEvidence[] = [];

  if (context.activeKeywords.length === 0) missing.push("no_active_keywords");

  const hasBusiness =
    Boolean(context.niche) ||
    Boolean(context.businessSummary) ||
    Boolean(context.landingPageUrl) ||
    context.productNames.length > 0;
  if (!hasBusiness) missing.push("no_business_context");

  const hasIntent = context.excluded.length > 0 || context.adGroups.length > 1;
  if (!hasIntent) missing.push("no_intent_evidence");

  if (missing.length === 0) {
    return { sufficient: true, missing: [], message: null };
  }

  return {
    sufficient: false,
    missing,
    message: `${missing.map((code) => EVIDENCE_MESSAGES[code]).join(" ")} Rather than fill this list with generic terms that could block traffic you want, nothing was suggested.`,
  };
}

const EVIDENCE_MESSAGES: Record<MissingEvidence, string> = {
  no_active_keywords:
    "No keywords are selected for this campaign yet, so there is nothing to reason about or to protect.",
  no_business_context:
    "Nothing is known about what this business sells — read the website on the Setup step first.",
  no_intent_evidence:
    "The keyword analysis has not produced exclusion reasons or more than one ad group, which is the evidence a negative is reasoned from.",
};

/**
 * The terms a negative must never block, for this campaign only.
 *
 * Active keywords AND the niche. Reserved keywords are deliberately NOT here:
 * blocking one is a warning rather than a refusal (see the negatives route), and
 * making it a refusal would stop a merchant excluding an intent they have
 * already decided against.
 */
export function protectedTerms(context: NegativeCampaignContext): string[] {
  return [...context.activeKeywords, ...(context.niche ? [context.niche] : [])]
    .map(normalizeTerm)
    .filter(Boolean);
}

function text(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}
