import { callAnthropicJson, parseJsonReply, type AiResult } from "../ai/anthropic";
import { normalizeGeneratedNiche, MAX_GENERATED_NICHE_WORDS } from "./niche";
import type { CompactCrawlSnapshot } from "../crawl/types";

// ─────────────────────────────────────────────────────────────────────────────
// "Work it out with AI" for the niche — the OPT-IN fourth tier.
//
// WHY THIS IS NOT A CONTRADICTION of the niche route's automatic path, which
// deliberately runs only the three deterministic tiers: that reasoning is about
// running a model AUTOMATICALLY. Asking a model what a business sells while its
// owner is sitting there waiting to be asked would be the wrong way round. A
// BUTTON THE OWNER PRESSES is the owner asking — so the tier stays out of the
// automatic path and becomes available on demand.
//
// NOTHING IS PERSISTED HERE. The answer lands in the input field and the human
// still confirms it, which is what keeps `nicheSource` honest: a value written
// without the user seeing it would later be captioned as their own answer.
//
// WHAT IT READS, and what it does not:
//   • the site's own URL
//   • the business name, WHEN branding was derived (often absent — Firecrawl
//     omits the format for many sites, which is why branding is advisory)
//   • crawled PAGE TITLES — the strongest signal on a services site, where the
//     titles say "Digital Marketing Company, Web Design & Development" outright
//   • extracted item names, and a few descriptions
//
//   • NOT the logo. A logo URL is a string; the model cannot see the image, and
//     passing the URL would add nothing while implying the picture was considered.
//
// The answer is validated by `normalizeGeneratedNiche` — a complete phrase, at
// most MAX_GENERATED_NICHE_WORDS words, never an industry umbrella — because the
// value is stored and reused as this Workspace's product category everywhere
// later. A bad answer is REFUSED, not repaired.
// ─────────────────────────────────────────────────────────────────────────────

/** How much of the crawl to show. Enough to be representative, small enough to be cheap. */
export const MAX_NICHE_PAGE_TITLES = 12;
export const MAX_NICHE_ITEMS = 20;
export const MAX_NICHE_DESCRIPTIONS = 4;

export interface NicheGenerationInput {
  storeUrl: string;
  storeName?: string | null;
  snapshot: CompactCrawlSnapshot | null | undefined;
}

/** The context block, extracted so it is inspectable without making a model call. */
export function buildNichePrompt(input: NicheGenerationInput): string {
  const pages = (input.snapshot?.pages ?? [])
    .map((p) => (typeof p.title === "string" ? p.title.trim() : ""))
    .filter((t) => t.length > 0)
    .slice(0, MAX_NICHE_PAGE_TITLES);

  const items = (input.snapshot?.extractedProducts ?? [])
    .map((p) => (typeof p.name === "string" ? p.name.trim() : ""))
    .filter((n) => n.length > 0)
    .slice(0, MAX_NICHE_ITEMS);

  const descriptions = (input.snapshot?.extractedProducts ?? [])
    .map((p) => (typeof p.description === "string" ? p.description.trim() : ""))
    .filter((d) => d.length > 20)
    .slice(0, MAX_NICHE_DESCRIPTIONS)
    .map((d) => d.slice(0, 240));

  return [
    `Website: ${input.storeUrl}`,
    input.storeName ? `Business name: ${input.storeName}` : null,
    pages.length > 0
      ? `\nPage titles read from the site:\n${pages.map((t) => `- ${t}`).join("\n")}`
      : null,
    items.length > 0
      ? `\nProducts or services listed on the site:\n${items.map((n) => `- ${n}`).join("\n")}`
      : null,
    descriptions.length > 0
      ? `\nSome descriptions from those listings:\n${descriptions.map((d) => `- ${d}`).join("\n")}`
      : null,
  ]
    .filter(Boolean)
    .join("\n");
}

/** True when there is enough read material to ask at all. */
export function hasNicheContext(input: NicheGenerationInput): boolean {
  const pages = (input.snapshot?.pages ?? []).filter(
    (p) => typeof p.title === "string" && p.title.trim().length > 0,
  ).length;
  const items = (input.snapshot?.extractedProducts ?? []).filter(
    (p) => typeof p.name === "string" && p.name.trim().length > 0,
  ).length;
  return pages + items > 0;
}

const NICHE_SYSTEM =
  "You read what was crawled from a business's own website and name what that business " +
  'sells. You answer with JSON only, shaped {"niche": "..."}.';

export function nicheInstruction(): string {
  return `Answer with a COMPLETE lower-case noun phrase of at most ${MAX_GENERATED_NICHE_WORDS} words — the plainest description of what this business actually offers. It is stored and reused as this business's product category in later steps, so it must read as a finished phrase on its own.

NAME WHAT THIS BUSINESS DOES, NOT THE INDUSTRY IT SITS IN. An umbrella term matches almost anything and would later let keywords through for work this business does not do.
- GOOD: "shopify and web development services", "handmade ceramic tableware", "seo and paid marketing services", "canvas wall art prints"
- BAD: "digital marketing", "web development", "design services" — too broad to be anyone's actual offering.
- WORSE: "services", "marketing", "development", "agency", "software", "products" — a bare umbrella word names a whole industry, not a business.

If the site clearly does several related things, join the main ones ("shopify development and digital marketing"). Do not end on "and", and do not write a sentence — no verb, no full stop.

Reply with JSON only: {"niche": "your answer"}`;
}

export interface GeneratedNiche {
  /** The validated niche, or null when the model did not produce something usable. */
  niche: string | null;
  /**
   * The raw answer, WHEN it was rejected. Reported so a refusal is explainable
   * rather than looking like a failed call — "it named an industry rather than
   * what you do" is actionable; "we could not work it out" is not.
   */
  refusedAnswer: string | null;
}

/**
 * Asks the model what this business sells.
 *
 * Returns the metered `AiResult` unchanged on a provider failure, so the caller
 * can tell "not configured" and "cost ceiling" apart from "the model answered
 * and the answer was unusable" — three different things a merchant needs
 * different sentences for.
 */
export async function generateNiche(
  workspaceId: string,
  input: NicheGenerationInput,
): Promise<AiResult<GeneratedNiche>> {
  // Nothing was read, so there is nothing to ask about. Answered locally rather
  // than by spending a metered call to be told the same thing.
  if (!hasNicheContext(input)) {
    return { ok: true, value: { niche: null, refusedAnswer: null } };
  }

  return callAnthropicJson(
    { workspaceId, system: NICHE_SYSTEM },
    `Read what was crawled from this website and say what the business sells.

${buildNichePrompt(input)}

${nicheInstruction()}`,
    (text) => {
      const parsed = parseJsonReply(text) as { niche?: unknown };
      const raw = typeof parsed?.niche === "string" ? parsed.niche : null;
      const niche = normalizeGeneratedNiche(raw);
      // A parse failure throws (the metered door turns that into
      // `malformed_response`); an answer that parsed but did not VALIDATE is a
      // finding about the answer, not a transport failure, so it comes back as a
      // successful call with a null niche and the rejected text.
      return { niche, refusedAnswer: niche === null ? raw : null };
    },
  );
}
