import { callAnthropicJson, parseJsonReply, type AiResult } from "../ai/anthropic";
import { hasProhibitedCharacters } from "./ad-text-policy";
import { clampPhrase } from "./phrase";
import { findGroundingDefects } from "./generate";
import { isStoreGroundedValue, matchesNegativeKeyword } from "./asset-vocabulary";
import type { CopyContext } from "./context";
import type { SitelinkCandidate } from "./sitelink-candidates";
import {
  isValidSnippetHeader,
  SNIPPET_HEADERS,
  MAX_CALLOUT,
  MAX_CALLOUTS,
  MAX_SITELINK_DESCRIPTION,
  MAX_SITELINK_TEXT,
  MAX_SITELINKS,
  MAX_SNIPPET_SETS,
  MAX_SNIPPET_VALUE,
  MAX_SNIPPET_VALUES,
  MIN_SNIPPET_VALUES,
  type Asset,
  type CalloutAsset,
  type SitelinkAsset,
  type SnippetAsset,
} from "./ad-assets";

// ─────────────────────────────────────────────────────────────────────────────
// SITELINKS, CALLOUTS AND STRUCTURED SNIPPETS, WRITTEN FROM REAL EVIDENCE.
//
// ── THE URL IS NEVER THE MODEL'S TO WRITE ──
//
// It is handed a NUMBERED list of URLs this Workspace's crawl actually found and
// answers with an INDEX. There is no URL field in the schema it replies with, so
// it cannot invent, rewrite or truncate a destination. Everything else in this
// file is a check on TEXT; this one is a structural impossibility, and it is the
// only guarantee here that a prompt change cannot weaken.
//
// ── A BAD ENTRY IS DROPPED, NEVER REPAIRED INTO SOMETHING ELSE ──
//
// Assets are OPTIONAL. A campaign with three sitelinks instead of four is fine;
// a campaign with a fourth sitelink promising a category the business does not
// have is not. So every failure here — an unusable clamp, a prohibited symbol, a
// fabricated claim, an invented snippet header, a duplicate — drops the entry.
// Nothing is padded to reach a count, because a value we invented would be a
// claim in front of a searcher that nobody wrote.
//
// ── THE COST GATE IS `reserve` HERE, UNLIKE THE COPY GENERATOR ──
//
// Every call in this file is a SINGLE call, so a refusal happens before anything
// is spent and nothing is half-built. `generate.ts` uses `"record"` because a
// copy run is six to eight calls and a ceiling tripping at attempt two would
// spend the merchant's allowance and deliver nothing. Same ledger either way;
// the difference is only whether a run can die in the middle, and here it cannot.
//
// ── NOTHING IS APPROVED BY BEING GENERATED ──
//
// This module returns proposals. `replaceGeneratedAssets` stores them
// `approved: false`, and only approved assets are ever sent. The reference
// generated and attached in one step, which is how a sitelink pointing at a page
// that had since been removed reached a live campaign.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Per-part output ceilings, sized to ONE kind of extension rather than to all
 * three at once.
 *
 * Each is many times the JSON it has to carry (four sitelinks are ~150 tokens,
 * eight callouts ~80, two snippet groups ~120), and that margin is what the
 * model's deliberation spends. Getting this wrong does not look like a limit —
 * it looks like the AI service failing, which is exactly how the single
 * combined call presented.
 */
export const ASSET_PART_MAX_OUTPUT_TOKENS: Record<AssetPart, number> = {
  sitelinks: 1_500,
  callouts: 1_000,
  snippets: 1_200,
};

/** Bounded deliberation, for the reason `DRAFT_EFFORT` is bounded. */
export const ASSET_EFFORT = "low" as const;

/** One extra asset is a handful of words; the margin is for the thinking. */
export const SINGLE_ASSET_MAX_OUTPUT_TOKENS = 800;
/** Callouts asked for, against the ten Google accepts. Margin for dropped ones. */
export const CALLOUT_DRAFT_COUNT = 8;
export const SNIPPET_GROUP_COUNT = 2;

/**
 * An asset phrase that stops mid-thought.
 *
 * These are the shapes a 25- or 35-character budget actually produced on live
 * runs: "Contemporary designs & modern", "Damaged in transit? We", "Free
 * replacement if damaged. 7-day". The shared dangling-tail rules cover the
 * coordinator cases; a trailing numeric qualifier is its own shape.
 *
 * ── THE SECOND GROUP WAS ADDED AFTER "Senior specialists, not" SHIPPED ──
 *
 * That callout reached a live review and was flagged. It ends on a NEGATOR,
 * and the original list had every coordinator except the negators and a
 * handful of prepositions — so the one shape that actually got through was
 * the one nobody had written down. This is the deterministic half of the fix;
 * the prompt rules below are the other half, and a prompt rule is something a
 * model can ignore.
 *
 * DELIBERATELY NOT LISTED: "off", "out" and "up". A callout legitimately ends
 * on those — "20% Off", "Sold Out", "Free Set Up" — and dropping a valid
 * asset is a worse failure than keeping an odd one, because the merchant
 * never learns which of their extensions went missing or why.
 *
 * ── THE THIRD GROUP IS TRANSITIVE GERUNDS, ADDED AFTER "Migration without
 *    losing" SHIPPED ──
 *
 * That one ends past the preposition, on the verb, so the word before it was
 * never the last word and the list above could not see it. These are gerunds
 * that REQUIRE an object — "without losing" what? — so a phrase ending on one
 * is always unfinished.
 *
 * NOT a general ban on "-ing": most gerunds are perfectly good nouns and end
 * a callout well — "Free Shipping", "24/7 Monitoring", "Same Day Dispatch".
 * A blanket rule would drop those, so this is an explicit list of the verbs
 * that cannot stand alone rather than a pattern over the suffix.
 */
const ASSET_DANGLING_TAIL =
  /(?:\s(?:and|or|plus|&|the|a|an|of|for|with|in|on|to|we|you|your|is|are|not|but|so|yet|nor|than|at|by|from|into|per|via|about|without|within|through|losing|sacrificing|compromising|risking|disrupting|affecting|breaking|hurting|needing|requiring|missing|leaving)|\s\d+-[a-z]+)$/i;

/**
 * Fits an asset value, or null when nothing usable survives.
 *
 * `minPhraseChars` is 1 rather than the shared default of 10: legitimate asset
 * values are genuinely short ("Rings", "Types", "Sale"), and that floor exists
 * for sentence-shaped copy. Completeness here is carried by the dangling-tail
 * check, not by a length floor.
 */
export function clampAsset(raw: string, max: number): string | null {
  const clamped = clampPhrase(raw ?? "", max, 1);
  if (!clamped.text || clamped.incomplete) return null;
  if (ASSET_DANGLING_TAIL.test(clamped.text)) return null;
  // Google's SYMBOLS policy applies to asset text exactly as it does to the ad.
  // Dropped rather than stripped — the same rule every other refusal here follows.
  if (hasProhibitedCharacters(clamped.text)) return null;
  return clamped.text;
}

/** Whether a piece of asset text makes a claim the evidence does not support. */
function grounded(text: string, field: string, context: CopyContext): boolean {
  return (
    findGroundingDefects(
      field === "description" ? { headlines: [], descriptions: [text] } : { headlines: [text], descriptions: [] },
      context,
    ).length === 0
  );
}

export interface GeneratedAssets {
  sitelinks: SitelinkAsset[];
  callouts: CalloutAsset[];
  snippets: SnippetAsset[];
  /** What was dropped and why, so a thin result is explained rather than bare. */
  warnings: string[];
}

interface RawSitelink {
  text?: unknown;
  description1?: unknown;
  description2?: unknown;
  urlIndex?: unknown;
}

interface RawAssets {
  sitelinks?: unknown;
  callouts?: unknown;
  structuredSnippets?: unknown;
}

export function parseAssets(text: string): RawAssets {
  const payload = parseJsonReply(text);
  // An ARRAY is rejected as well as a null. `typeof [] === "object"`, so a bare
  // array would pass a null check and then read every field as undefined —
  // producing an empty asset set that looks like "the model had nothing to
  // suggest" rather than "the reply was the wrong shape".
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("assets reply is not an object");
  }
  return payload as RawAssets;
}

function renderCandidateList(candidates: readonly SitelinkCandidate[]): string {
  return candidates.map((c, i) => `${i + 1}. ${c.url}${c.title ? ` — "${c.title}"` : ""}`).join("\n");
}

function renderCategoryBlock(context: CopyContext): string {
  const parts: string[] = [];
  if (context.vocabulary.labels.length > 0) {
    parts.push(
      `REAL CATEGORIES (this business's own service and product categories — the ONLY ones it actually has):\n${context.vocabulary.labels
        .slice(0, 25)
        .map((l) => `- ${l}`)
        .join("\n")}`,
    );
  }
  if (context.excludedTerms.length > 0) {
    parts.push(
      `EXCLUDED TERMS (this campaign's negative keywords — never use one in a value):\n${context.excludedTerms
        .slice(0, 30)
        .join(", ")}`,
    );
  }
  return parts.length > 0 ? `\n${parts.join("\n\n")}\n` : "";
}

/** One kind of extension. Each is its own call — see `generateCampaignAssets`. */
export type AssetPart = "sitelinks" | "callouts" | "snippets";

/** Only the field this part was asked for. See the call site for why. */
export function scopeToPart(raw: RawAssets, part: AssetPart): RawAssets {
  if (part === "sitelinks") return { sitelinks: raw.sitelinks };
  if (part === "callouts") return { callouts: raw.callouts };
  return { structuredSnippets: raw.structuredSnippets };
}

/** The evidence every part shares, rendered once. */
/**
 * THE POLICY GUIDANCE EVERY EXTENSION PROMPT CARRIES.
 *
 * One constant, used by the batch generator AND by each "add one with AI"
 * call, because those were four prompts written separately and only the batch
 * one carried any claim rules at all. An extension added later then had none
 * of the protection the first four had, and the review flagged it.
 *
 * ── IT INVENTS NOTHING ──
 *
 * Every category here is one the EXISTING reviewer already looks for — its
 * ROLE 1 list plus the claim rules the ad-copy drafter has carried for a
 * while. This adds no policy, no severity and no check; it tells the writer
 * up front what the reviewer is going to refuse, so the line is not written
 * in the first place. The reviewer, the rules and the gate are untouched.
 *
 * The three worked examples are real extensions this app produced and the
 * review then flagged, named here for the same reason the ad-copy prompt
 * names its own: a rule with the failing line beside it is followed, and an
 * abstract one is not.
 */
export const ASSET_POLICY_RULES = `WHAT THE POLICY REVIEW REFUSES (the same review runs over these extensions before launch — anything that trips it is flagged, so writing one wastes the slot):
- FINISH THE PHRASE. Every extension must be a complete, self-contained thought that reads properly on its own. Never stop mid-clause or end on "and", "or", "not", "with", "for", or a dangling adjective — "Senior specialists, not" is a BROKEN line, not a short one. If an idea will not fit the character limit, write a SHORTER COMPLETE idea instead of trimming a longer one.
- A CLIENT'S RESULT IS NOT YOUR RESULT. Any figure the evidence attributes to one client or case study — a percentage, an uplift, a drop in abandonment — belongs to that client. Never restate it as what this business generally delivers or as what a new customer can expect. A bare string of figures like "-12% checkout drop-off, +56%" does exactly that, and is not a phrase either.
- NO PROMISED OUTCOMES: nothing committing to a result you do not control ("rank higher", "double your sales", "results in 30 days"), and no health, medical, financial or before/after claims.
- NO GUARANTEE THE EVIDENCE DOES NOT STATE, including one phrased as an absence ("no hidden fees", "zero downtime", "no disruption").
- NO URGENCY OR SCARCITY unless the evidence names a real deadline or limit.
- DO NOT ADDRESS THE READER'S SITUATION, even as a question ("Struggling with abandoned carts?").
- NO OTHER COMPANY'S BRAND NAME unless the evidence shows an authorised partnership.
- WRITE FOR A CUSTOMER, NOT FOR AN INTERNAL CATALOGUE. Use the words a buyer would recognise and search for — never an internal category label, a system name, or a metadata-style dump of terms.
- NO ALL-CAPS WORDS, no repeated punctuation, and no decorative symbol or emoji — Google can reject the ENTIRE AD for one.`;

function assetPreamble(context: CopyContext): string {
  return `${context.blocks.business}

${context.blocks.facts}

${context.blocks.landingPage ? `${context.blocks.landingPage}\n\n` : ""}${context.blocks.keywords}

${ASSET_POLICY_RULES}`;
}

/**
 * The prompt for ONE kind of extension.
 *
 * ── WHY THIS IS SPLIT ──
 *
 * It asked for four sitelinks (each a link text, two descriptions and an index),
 * eight callouts AND two snippet groups in a single reply, against a 2,000-token
 * ceiling, with the model's deliberation drawn from that same budget. The JSON
 * arrived cut off, the client refused it on `stop_reason: "max_tokens"`, and the
 * merchant got a 502 saying the reply "was longer than this app allows" — on
 * every retry, because each attempt sent the identical request.
 *
 * This is the same failure the ad-copy drafter had and the same fix: ask for
 * less per reply. The OUTPUT is unchanged — still up to 4 sitelinks, 8 callouts
 * and 2 snippet groups — but no single reply has to carry all three.
 */
export function buildAssetsPrompt(
  context: CopyContext,
  candidates: readonly SitelinkCandidate[],
  part: AssetPart,
): string {
  if (part === "sitelinks") {
    const scarce = candidates.length < MAX_SITELINKS;
    return `Write the SITELINKS for this Google Ads campaign. Follow every character limit exactly.

${assetPreamble(context)}

REAL URLS AVAILABLE (numbered — these are the ONLY URLs that exist for this advertiser):
${renderCandidateList(candidates)}

RULES (up to ${MAX_SITELINKS} sitelinks — never invent, modify or rewrite a URL):
- text: ≤ ${MAX_SITELINK_TEXT} characters, action-oriented, naming what the visitor finds on THAT page
- description1 / description2: ≤ ${MAX_SITELINK_DESCRIPTION} characters each, a benefit or a verified trust signal
- urlIndex: the NUMBER of the entry above this sitelink points at. Copy the number exactly. Never output a URL string, never a number outside the list.
- CHOOSE THE URL FIRST, then write text describing that page. A sitelink is a shortcut to a specific page, so trust-signal wording belongs in the descriptions, not in the link text.
- GROUNDEDNESS (strict): assert nothing checkable that the evidence above does not state.
- If fewer than ${MAX_SITELINKS} entries are genuinely relevant to a DISTINCT topic, return fewer — do not pad with duplicates.${
      scarce
        ? `\n- THERE ${candidates.length === 1 ? "IS ONLY 1 URL" : `ARE ONLY ${candidates.length} URLs`} AVAILABLE, because this campaign lands on a page with no other linkable sections. Still return ${MAX_SITELINKS} sitelinks reusing ${candidates.length === 1 ? "that number" : "those numbers"} — each with DIFFERENT text describing a different aspect of that page (its offer, its proof, its process, its contact route), since the link text is what the reader chooses between.`
        : "\n- Do not reuse the same number twice."
    }

Return ONLY valid JSON, no markdown:
{ "sitelinks": [ { "text": "...", "description1": "...", "description2": "...", "urlIndex": 1 } ] }`;
  }

  if (part === "callouts") {
    return `Write the CALLOUTS for this Google Ads campaign. Follow every character limit exactly.

${assetPreamble(context)}

RULES (exactly ${CALLOUT_DRAFT_COUNT} callouts, each ≤ ${MAX_CALLOUT} characters):
- Short punchy phrases: trust signals, capabilities, differentiators. Fragments, not sentences.
- GROUNDEDNESS (strict): never assert anything checkable — a material, a credential, a guarantee, a return window, a shipping cost, a delivery time, a payment method, a discount — unless it appears in the evidence above. Write a different callout instead.
- DIVERSITY (strict): each covers a DIFFERENT theme, and no two share a leading word.

Return ONLY valid JSON, no markdown:
{ "callouts": [ ${CALLOUT_DRAFT_COUNT} strings ] }`;
  }

  return `Write the STRUCTURED SNIPPETS for this Google Ads campaign. Follow every character limit exactly.

${assetPreamble(context)}
${renderCategoryBlock(context)}
RULES (exactly ${SNIPPET_GROUP_COUNT} groups):
- Pick ${SNIPPET_GROUP_COUNT} headers from THIS EXACT LIST, copied character for character. Google accepts no others and rejects the whole ad for one it does not recognise: ${SNIPPET_HEADERS.join(", ")}
- Each group: ${MIN_SNIPPET_VALUES}-6 values, each ≤ ${MAX_SNIPPET_VALUE} characters.
- A VALUE IS A SHORT NOUN PHRASE NAMING ONE THING THIS BUSINESS OFFERS — "Checkout Optimisation", "Theme Development", "Shopify Migrations". Two or three words, in the terms a customer would browse or search for. It is NOT a sentence, NOT a benefit claim and NOT a headline: a structured snippet is a list, and it should read like one.
- NOT A METRIC AND NOT AN INTERNAL LABEL. "Conversion Rate" is something you measure, not a service you sell; "Developer Hiring" is how the business staffs itself, not what a customer buys. Name the service as the customer would ask for it.
- Values must be built from the REAL CATEGORIES above. Rewording is fine, but every WORD must be one this business itself uses — a value naming something it does not offer is dropped, so a padded group simply becomes a shorter one.
- The ${SNIPPET_GROUP_COUNT} headers must be genuinely different facets; do not pick two that would list the same values.

Return ONLY valid JSON, no markdown:
{ "structuredSnippets": [ { "header": "...", "values": ["...", "...", "..."] } ] }`;
}

/** Google's exact spelling of a header, or null when it has no such header. */
export function canonicalSnippetHeader(raw: unknown): string | null {
  const key = String(raw ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  if (!key) return null;
  // Case- and space-tolerant on INPUT, because that is a transcription slip
  // rather than an invented category. What is stored is always Google's own
  // casing, which is what the launch validator and the API compare against.
  return SNIPPET_HEADERS.find((header) => header.toLowerCase() === key) ?? null;
}

/**
 * Turns a model reply into assets, dropping everything that cannot be trusted.
 *
 * PURE, so every refusal below is unit-tested without a network call.
 */
export function assetsFromReply(
  raw: RawAssets,
  context: CopyContext,
  candidates: readonly SitelinkCandidate[],
): GeneratedAssets {
  const warnings: string[] = [];
  const sitelinks: SitelinkAsset[] = [];
  const usedUrls = new Set<string>();
  const usedTexts = new Set<string>();

  for (const entry of Array.isArray(raw.sitelinks) ? raw.sitelinks.slice(0, MAX_SITELINKS) : []) {
    if (entry === null || typeof entry !== "object") continue;
    const row = entry as RawSitelink;

    const index = typeof row.urlIndex === "number" ? Math.trunc(row.urlIndex) : NaN;
    const candidate = index >= 1 && index <= candidates.length ? candidates[index - 1] : undefined;
    if (!candidate) {
      warnings.push("A sitelink named a destination that is not one of your real pages, so it was dropped.");
      continue;
    }

    const linkText = clampAsset(String(row.text ?? ""), MAX_SITELINK_TEXT);
    if (!linkText || !grounded(linkText, "headline", context)) continue;

    const textKey = linkText.toLowerCase();
    // Link TEXT is unique unconditionally: two sitelinks reading the same thing
    // are one sitelink to a reader, however many destinations exist.
    if (usedTexts.has(textKey)) continue;
    // A repeated URL is refused only while an UNUSED candidate remains. Enforcing
    // it unconditionally is what gave a single-page landing site exactly one
    // sitelink; once every page is spoken for, another sitelink on the best page
    // beats no sitelink at all, and Google accepts repeated sitelink URLs.
    const everyCandidateUsed = usedUrls.size >= candidates.length;
    if (!everyCandidateUsed && usedUrls.has(candidate.url)) continue;

    usedUrls.add(candidate.url);
    usedTexts.add(textKey);

    const describe = (value: unknown): string | null => {
      const clamped = clampAsset(String(value ?? ""), MAX_SITELINK_DESCRIPTION);
      if (!clamped || !grounded(clamped, "description", context)) return null;
      return clamped;
    };
    const first = describe(row.description1);
    sitelinks.push({
      kind: "sitelink",
      linkText,
      description1: first,
      // A second description with no first is dropped rather than promoted —
      // Google shows them in order, and promoting it silently reorders text
      // somebody wrote in an order.
      description2: first ? describe(row.description2) : null,
      finalUrl: candidate.url,
    });
  }

  const callouts: CalloutAsset[] = [];
  const seenCallouts = new Set<string>();
  for (const entry of Array.isArray(raw.callouts) ? raw.callouts : []) {
    if (callouts.length >= MAX_CALLOUTS) break;
    const text = clampAsset(String(entry ?? ""), MAX_CALLOUT);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seenCallouts.has(key)) continue;
    if (!grounded(text, "headline", context)) continue;
    seenCallouts.add(key);
    callouts.push({ kind: "callout", calloutText: text });
  }

  const snippets: SnippetAsset[] = [];
  const usedHeaders = new Set<string>();
  const usedValues = new Set<string>();
  for (const entry of Array.isArray(raw.structuredSnippets)
    ? raw.structuredSnippets.slice(0, MAX_SNIPPET_SETS)
    : []) {
    if (entry === null || typeof entry !== "object") continue;
    const row = entry as { header?: unknown; values?: unknown };

    // THE HEADER IS CHECKED, NOT COERCED. Defaulting an unrecognised header to
    // "Types" relabels values under a header they were not written for, which
    // advertises a facet the click may not deliver. The reference did exactly
    // that and shipped an invented "Specialties" header to a launch blocker.
    const header = canonicalSnippetHeader(row.header);
    if (!header) {
      warnings.push(
        `"${String(row.header ?? "")}" is not one of Google's snippet headers, so that group was dropped rather than relabelled.`,
      );
      continue;
    }
    if (usedHeaders.has(header)) continue;

    const values: string[] = [];
    for (const value of Array.isArray(row.values) ? row.values : []) {
      if (values.length >= MAX_SNIPPET_VALUES) break;
      const clamped = clampAsset(String(value ?? ""), MAX_SNIPPET_VALUE);
      if (!clamped) continue;
      const key = clamped.toLowerCase();
      // Deduped across ALL groups: the same category under two headers is a
      // duplicate to the shopper whichever one it sits under.
      if (usedValues.has(key)) continue;
      if (!isStoreGroundedValue(clamped, context.vocabulary)) continue;
      if (matchesNegativeKeyword(clamped, context.excludedTerms) !== null) continue;
      usedValues.add(key);
      values.push(clamped);
    }

    if (values.length < MIN_SNIPPET_VALUES) {
      warnings.push(
        `A "${header}" snippet came back with ${values.length} usable value(s) and Google needs ${MIN_SNIPPET_VALUES}. Nothing was added to make it up.`,
      );
      continue;
    }
    usedHeaders.add(header);
    snippets.push({ kind: "structured_snippet", snippetHeader: header, snippetValues: values });
  }

  return { sitelinks, callouts, snippets, warnings };
}

export interface AssetPorts {
  callAi: typeof callAnthropicJson;
}

export function defaultAssetPorts(): AssetPorts {
  return { callAi: callAnthropicJson };
}

/**
 * All three asset groups in one call.
 *
 * Returns the transport's `AiResult`, so a caller can tell "nothing was
 * generated because we could not ask" from "we asked and this is what survived".
 */
export async function generateCampaignAssets(
  input: { workspaceId: string; context: CopyContext; candidates: readonly SitelinkCandidate[] },
  ports: AssetPorts = defaultAssetPorts(),
): Promise<AiResult<GeneratedAssets>> {
  if (input.candidates.length === 0) {
    // Nothing real to point at. Said here rather than after a model call, so an
    // uncrawled Workspace costs nothing to refuse.
    return {
      ok: true,
      value: {
        sitelinks: [],
        callouts: [],
        snippets: [],
        warnings: [
          "No sitelinks were written because this workspace has no crawled pages to point them at. Re-crawl your site, then generate again.",
        ],
      },
    };
  }

  // THREE CALLS, CONCURRENTLY. Sequentially they would cost three times the
  // wall-clock on a path the merchant is waiting on; together they cost about
  // what the single oversized call did, and none of them can overrun.
  const parts: AssetPart[] = ["sitelinks", "callouts", "snippets"];
  const results = await Promise.all(
    parts.map((part) =>
      ports.callAi(
        {
          workspaceId: input.workspaceId,
          units: 1,
          subject: "ad assets",
          maxOutputTokens: ASSET_PART_MAX_OUTPUT_TOKENS[part],
          // Thinking is drawn from the same ceiling as the answer, so leaving it
          // unbounded is what turned a small reply into a truncated one.
          effort: ASSET_EFFORT,
        },
        buildAssetsPrompt(input.context, input.candidates, part),
        // SCOPED TO ITS OWN FIELD. Each call is asked for one kind, but a model
        // that volunteered all three would otherwise have them counted once per
        // call and merged into triplicates. A part contributes what it was asked
        // for and nothing else.
        (text) => assetsFromReply(scopeToPart(parseAssets(text), part), input.context, input.candidates),
      ),
    ),
  );

  const merged: GeneratedAssets = { sitelinks: [], callouts: [], snippets: [], warnings: [] };
  const failures: string[] = [];

  results.forEach((result, index) => {
    if (!result.ok) {
      // A FAILED PART DEGRADES THE RUN, IT DOES NOT FAIL IT. Callouts that came
      // back are worth saving even if the snippets did not, and the merchant is
      // told which kind is missing rather than losing all three.
      failures.push(parts[index]);
      return;
    }
    merged.sitelinks.push(...result.value.sitelinks);
    merged.callouts.push(...result.value.callouts);
    merged.snippets.push(...result.value.snippets);
    merged.warnings.push(...result.value.warnings);
  });

  // Every part failed: there is nothing to save and nothing to explain, so the
  // transport's own refusal is returned rather than an empty success.
  if (failures.length === parts.length) {
    const firstFailure = results.find((result) => !result.ok);
    return firstFailure as AiResult<GeneratedAssets>;
  }

  if (failures.length > 0) {
    merged.warnings.push(
      `The ${failures.join(" and ")} could not be written this time. Everything else was saved — run Generate again to retry just those.`,
    );
  }

  return { ok: true, value: merged };
}

// ── "+ Add with AI": ONE more of one kind ───────────────────────────────────
//
// `generateCampaignAssets` rewrites all three groups, so a merchant who has
// curated their assets and wants one more had to type it or lose their work.
// Each function below returns null — never a placeholder — when nothing usable
// could be written, and the caller says so rather than inventing filler.

export async function generateExtraSitelink(
  input: {
    workspaceId: string;
    context: CopyContext;
    candidates: readonly SitelinkCandidate[];
    existing: readonly { linkText: string; finalUrl: string }[];
  },
  ports: AssetPorts = defaultAssetPorts(),
): Promise<AiResult<SitelinkAsset | null>> {
  const usedUrls = new Set(input.existing.map((s) => s.finalUrl.trim()).filter(Boolean));
  const usedTexts = new Set(input.existing.map((s) => s.linkText.trim().toLowerCase()).filter(Boolean));

  // Prefer a page not already linked; fall back to the full list when every one
  // is spoken for. Filtering unconditionally made this refuse outright on a
  // single-page landing site, where another sitelink on the one real page is the
  // honest answer.
  const unused = input.candidates.filter((c) => !usedUrls.has(c.url));
  const candidates = unused.length > 0 ? unused : input.candidates;
  if (candidates.length === 0) return { ok: true, value: null };

  return ports.callAi(
    {
      workspaceId: input.workspaceId,
      units: 1,
      subject: "sitelink",
      maxOutputTokens: SINGLE_ASSET_MAX_OUTPUT_TOKENS,
      effort: ASSET_EFFORT,
    },
    `Write ONE additional Google Ads sitelink for this campaign.

${input.context.blocks.business}

${input.context.blocks.facts}

${ASSET_POLICY_RULES}

SITELINKS THAT ALREADY EXIST (do not repeat their topic or wording):
${input.existing.length > 0 ? input.existing.map((s, i) => `${i + 1}. "${s.linkText}" → ${s.finalUrl}`).join("\n") : "None yet."}

REAL URLS AVAILABLE (numbered — the ONLY URLs that exist for this advertiser):
${renderCandidateList(candidates)}

RULES:
- CHOOSE THE URL FIRST, then write text describing THAT page. "7-Day Returns" pointing at a collection page is wrong even if both are true — the text must name what the visitor finds on arrival.
- text: ≤ ${MAX_SITELINK_TEXT} characters, action-oriented, on a DIFFERENT topic from every sitelink above
- description1 / description2: ≤ ${MAX_SITELINK_DESCRIPTION} characters each — a returns or delivery fact belongs here, not in the link text
- urlIndex: the NUMBER of an entry above. Never output a URL string, never a number outside the list.
- GROUNDEDNESS (strict): assert nothing checkable that the evidence above does not state.

Return ONLY valid JSON, no markdown: { "text": "...", "description1": "...", "description2": "...", "urlIndex": 1 }`,
    (text) => {
      const payload = parseJsonReply(text);
      if (payload === null || typeof payload !== "object") throw new Error("not an object");
      const [built] = assetsFromReply({ sitelinks: [payload] }, input.context, candidates).sitelinks;
      if (!built) return null;
      // The wording is the model's to choose, so a repeat is checked after the
      // fact and dropped rather than reworded.
      if (usedTexts.has(built.linkText.toLowerCase())) return null;
      return built;
    },
  );
}

export async function generateExtraCallout(
  input: { workspaceId: string; context: CopyContext; existing: readonly string[] },
  ports: AssetPorts = defaultAssetPorts(),
): Promise<AiResult<string | null>> {
  const used = new Set(input.existing.map((c) => c.trim().toLowerCase()).filter(Boolean));

  return ports.callAi(
    {
      workspaceId: input.workspaceId,
      units: 1,
      subject: "callout",
      maxOutputTokens: SINGLE_ASSET_MAX_OUTPUT_TOKENS,
      effort: ASSET_EFFORT,
    },
    `Write ONE additional Google Ads callout for this campaign.

${input.context.blocks.business}

${input.context.blocks.facts}

${ASSET_POLICY_RULES}

CALLOUTS THAT ALREADY EXIST (cover a DIFFERENT theme, and do not reuse a leading word):
${input.existing.length > 0 ? input.existing.map((c, i) => `${i + 1}. ${c}`).join("\n") : "None yet."}

RULES:
- ≤ ${MAX_CALLOUT} characters, a short punchy phrase — a trust signal, a capability or a differentiator
- GROUNDEDNESS (strict): assert nothing checkable that the evidence above does not state. If the evidence lists a verified trust signal not already used above, PREFER it.

Return ONLY valid JSON, no markdown: { "callout": "..." }`,
    (text) => {
      const payload = parseJsonReply(text);
      const raw = (payload as { callout?: unknown } | null)?.callout;
      const callout = clampAsset(String(raw ?? ""), MAX_CALLOUT);
      if (!callout) return null;
      if (used.has(callout.toLowerCase())) return null;
      if (!grounded(callout, "headline", input.context)) return null;
      return callout;
    },
  );
}

/**
 * ── THE WRITER IS SHOWN THE EVIDENCE IT IS JUDGED AGAINST ──
 *
 * This was the one "add with AI" prompt of the three that carried neither
 * `blocks.business` nor `blocks.facts`, while its OWN grounding check —
 * `isStoreGroundedValue` against `vocabulary.words` — is built from exactly that
 * evidence: the crawl's product names and their descriptions. So the model was
 * shown a handful of category LABELS, told they were "the ONLY ones it actually
 * has", and its answer was then measured against a hundred words of catalogue
 * text it had never seen. Anything specific enough to be new was ungrounded;
 * anything built from the labels alone was already listed. The result was a
 * refusal on a business with plenty left to offer.
 *
 * The check is unchanged. `context.ts` states the rule this restores: one
 * assembled context, because a check that judges against different evidence
 * than the writer was given produces exactly this failure.
 */
export async function generateExtraSnippetValue(
  input: {
    workspaceId: string;
    context: CopyContext;
    header: string;
    /** Values across EVERY group, not just this one. */
    existing: readonly string[];
  },
  ports: AssetPorts = defaultAssetPorts(),
): Promise<AiResult<string | null>> {
  if (!isValidSnippetHeader(input.header)) {
    return { ok: true, value: null };
  }
  const used = new Set(input.existing.map((v) => v.trim().toLowerCase()).filter(Boolean));

  // Nothing real left to offer: every category this business has is listed.
  // Answered here rather than after a model call, so an exhausted list is free.
  const unusedLabels = input.context.vocabulary.labels.filter(
    (label) =>
      !used.has(label.toLowerCase()) &&
      matchesNegativeKeyword(label, input.context.excludedTerms) === null,
  );
  if (input.context.vocabulary.labels.length > 0 && unusedLabels.length === 0) {
    return { ok: true, value: null };
  }

  return ports.callAi(
    {
      workspaceId: input.workspaceId,
      units: 1,
      subject: "snippet value",
      maxOutputTokens: SINGLE_ASSET_MAX_OUTPUT_TOKENS,
      effort: ASSET_EFFORT,
    },
    `Write ONE additional value for a Google Ads structured snippet.

${input.context.blocks.business}

${input.context.blocks.facts}

${ASSET_POLICY_RULES}

HEADER: ${input.header}

VALUES THAT ALREADY EXIST (across every group — do not repeat or near-repeat any):
${input.existing.length > 0 ? input.existing.map((v, i) => `${i + 1}. ${v}`).join("\n") : "None yet."}

REAL CATEGORIES not already listed above (this business's own — start here, and draw the specifics from the evidence above):
${unusedLabels.slice(0, 25).map((l) => `- ${l}`).join("\n") || "(none recorded)"}
${
  input.context.excludedTerms.length > 0
    ? `\nEXCLUDED TERMS (never use any of these):\n${input.context.excludedTerms.slice(0, 30).join(", ")}`
    : ""
}

RULES:
- ≤ ${MAX_SNIPPET_VALUE} characters
- It must fit the header "${input.header}" and read as something a searcher would browse
- A VALUE IS A SHORT NOUN PHRASE NAMING ONE THING THIS BUSINESS OFFERS — "Checkout Optimisation", "Theme Development", "Shopify Migrations". Two or three words, in the terms a customer would browse or search for. It is NOT a sentence, NOT a benefit claim and NOT a headline: a structured snippet is a list, and it should read like one.
- NOT A METRIC AND NOT AN INTERNAL LABEL. "Conversion Rate" is something you measure, not a service you sell; "Developer Hiring" is how the business staffs itself, not what a customer buys. Name the service as the customer would ask for it.
- Build it from the CATEGORIES and the EVIDENCE above. Rewording is fine, but every WORD must be one this business's own text uses — a value naming something it does not offer is dropped, not shown.

Return ONLY valid JSON, no markdown: { "value": "..." }`,
    (text) => {
      const payload = parseJsonReply(text);
      const raw = (payload as { value?: unknown } | null)?.value;
      const value = clampAsset(String(raw ?? ""), MAX_SNIPPET_VALUE);
      if (!value) return null;
      if (used.has(value.toLowerCase())) return null;
      if (!isStoreGroundedValue(value, input.context.vocabulary)) return null;
      if (matchesNegativeKeyword(value, input.context.excludedTerms) !== null) return null;
      return value;
    },
  );
}

export type { Asset, SitelinkAsset, CalloutAsset, SnippetAsset };
