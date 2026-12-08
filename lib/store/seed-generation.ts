import { callAnthropicJson, parseJsonReply, type AiResult } from "../ai/anthropic";
import {
  MIN_SEEDS,
  normalizeAiCategory,
  normalizeSeeds,
  type SeedContext,
} from "../keywords/seed-context";

// ─────────────────────────────────────────────────────────────────────────────
// SEED TERMS: the short head terms every later keyword expansion starts from.
//
// Ported from `google-adsPilot/lib/keywords/ai-seeds.ts`'s generator. The PROMPT
// is the valuable part and it is reproduced with its reasoning intact, because
// every paragraph in it is there for a measured failure:
//
//   · BREADTH. A seed's whole job is to fan out into a thousand related
//     keywords, so a seed that is ALREADY specific has nothing left to fan out
//     into and that product line ends up with almost no keywords. Measured
//     against the live research API: "anime wall art" returned 1,134 ideas,
//     "anime posters buy" returned 22, and "god wall art frames" returned
//     exactly 1. Same themes, a 50x-to-1000x difference in what the campaign
//     gets. So purchase intent is filtered LATER, over the expanded set, and
//     adding it here does not improve intent — it destroys the expansion.
//
//   · THE SERVICES FAILURE, which is the opposite one. A bare umbrella term is
//     broad enough to expand and expands into an ocean of keywords for work the
//     business does not do. "digital marketing" is not anyone's offering;
//     "shopify development" is.
//
//   · COVERAGE. Two seeds that differ only by wording expand into the same pool
//     and cost a whole product line its keywords. The model is told to spend its
//     budget on the widest spread of themes, in priority order.
//
// A JSON reply rather than the reference's `json_schema` output config: this
// project's metered Anthropic door takes a prompt and a parser and deliberately
// exposes no way to smuggle a different endpoint, model or output config through
// it (D43's escape-hatch rule). The parser is where validation happens, and
// `normalizeSeeds` / `normalizeAiCategory` are the same validators the reference
// applies after its schema.
// ─────────────────────────────────────────────────────────────────────────────

const SEED_SYSTEM =
  "You choose seed search terms for a Google Ads Search campaign, from a description of " +
  'one business\'s own catalogue. You answer with JSON only, shaped {"seeds": [...], ' +
  '"category": "..."}.';

export interface GeneratedSeeds {
  seeds: string[];
  /**
   * The category the model read off the catalogue.
   *
   * Reported but NEVER stored as the niche when a human has already confirmed
   * one — their answer outranks a model's reading of the same products. It is
   * surfaced so a mismatch is visible rather than silent, and it is the input to
   * the niche ladder's fourth tier when no human answer exists.
   */
  category: string | null;
}

export interface SeedGenerationOptions {
  /**
   * How many seeds to ask for.
   *
   * Deliberately MORE than will be researched: this is a CANDIDATE list for the
   * merchant to narrow, and the merchant knows which of their product lines they
   * want to advertise first while the model does not.
   */
  count: number;
}

export function seedPrompt(context: SeedContext, count: number): string {
  return `Generate ${count} seed search terms for a Google Ads Search campaign targeting ${context.targetMarket}.

${context.promptBlock}

Each seed is expanded into roughly a thousand real keyword ideas by a keyword research API, so you are choosing a handful of broad, commonly-searched entry points — not writing the keyword list itself. Write them the way a buyer in ${context.targetMarket} would actually type them, using local terminology and spelling.

BREADTH IS THE ONLY THING THAT MATTERS IN A SEED. A seed's whole job is to fan out into a thousand related keywords, so a seed that is already specific has nothing left to fan out into and that product line ends up with almost no keywords. Measured on this exact API: "anime wall art" returned 1134 ideas, while "anime posters buy" returned 22 — and "god wall art frames" returned exactly 1. Those are the same themes and a 50x-to-1000x difference in what the campaign gets.

So every seed must be a SHORT HEAD TERM — 2 or 3 words, the plainest way to name the line:
- GOOD: "anime wall art", "abstract wall art", "madhubani painting", "religious wall art"
- BAD: "anime posters buy", "god wall art frames", "best madhubani painting online" — these are already-narrow queries, not entry points.

Do NOT add buying words ("buy", "shop", "online", "price", "for sale", "near me", "best") to a seed, and do not exceed 3 words. Purchase intent is filtered in a LATER step that scores the thousand expanded keywords — adding it here does not improve intent, it only destroys the expansion. Name the line and stop.

NOT EVERY BUSINESS SELLS PRODUCTS. If the list above is SERVICES rather than physical products — development, design, marketing, consulting, legal, medical, education, repair — then treat each service as a line and seed it exactly the same way. Everything above still applies; only the noun changes.

BUT A SEED MUST NAME WHAT THIS BUSINESS ACTUALLY DOES, NOT THE INDUSTRY IT SITS IN. This is the one failure mode specific to a service business, and it is the opposite of the narrow-seed failure above: a bare umbrella term is broad enough to expand, and expands into an ocean of keywords for work this business does not do.
- GOOD: "shopify development", "seo services", "ecommerce development", "wordpress development", "software testing services"
- BAD: "digital marketing", "web development", "design services", "software company" — too broad to be anyone's actual offering. Each of these would fill the campaign with keywords for services the list above does not mention.
- WORSE: "marketing", "development", "services", "agency", "company", "business", "online", "software" — a single umbrella word is never a seed. It names a whole industry.

The test to apply to each seed: would a reader of the list above recognise this as one of THESE specific offerings, rather than as the name of the sector? If it names the sector, add the qualifier that makes it this business's own — the technology, the specialism or the deliverable, whichever the list above actually says.

COVERAGE IS THE POINT, AND IT IS WHERE THIS USUALLY GOES WRONG.${
    context.themes.length > 0
      ? ` The themes listed above are DISTINCT PRODUCT LINES, and a shopper looking for one of them would never type a phrase from another. Spend your ${count} seeds on the WIDEST SPREAD of those themes you can, at most one seed per theme, starting with the largest. A seed that only differs from another by wording wastes one of the ${count}: both expand into the same generic pool, and the themes you skipped then get no keywords at all. List them in priority order, largest theme first, because only the first few may end up being researched.`
      : ` Spend your ${count} seeds on visibly DIFFERENT kinds of product or service from the list above, not several wordings of the same one — two seeds that expand into the same pool cost a whole line its keywords. List them in priority order, most important first, because only the first few may end up being researched.`
  } Avoid generic category-only seeds unless the business really has just one line.

Also name the product category this business sells, in 1-3 lower-case words, based only on the list above.

Reply with JSON only: {"seeds": ["...", "..."], "category": "..."}`;
}

/**
 * Asks the model for seed search terms.
 *
 * A context with `hasContext: false` is answered LOCALLY with an empty list
 * rather than by spending a metered call: the caller treats that as a REFUSAL,
 * not an empty result, because seeds invented from nothing would flow into real
 * research and a real campaign and arrive at the far end indistinguishable from
 * evidence.
 */
export async function generateSeedKeywords(
  workspaceId: string,
  context: SeedContext,
  options: SeedGenerationOptions,
): Promise<AiResult<GeneratedSeeds>> {
  if (!context.hasContext) {
    return { ok: true, value: { seeds: [], category: null } };
  }

  // `count` replaces the cap throughout the prompt, INCLUDING the coverage
  // paragraph, which tells the model how many themes it is spending. Leaving
  // that number at a different value from the ask would have it spread a few
  // seeds across the themes and pad the rest with wordings of the same lines —
  // exactly the failure the coverage paragraph exists to prevent.
  const count = Math.max(MIN_SEEDS, Math.round(options.count));

  return callAnthropicJson(
    { workspaceId, system: SEED_SYSTEM },
    seedPrompt(context, count),
    (text) => {
      const parsed = parseJsonReply(text) as { seeds?: unknown; category?: unknown };
      return {
        seeds: normalizeSeeds(parsed?.seeds, count),
        category: normalizeAiCategory(parsed?.category),
      };
    },
  );
}
