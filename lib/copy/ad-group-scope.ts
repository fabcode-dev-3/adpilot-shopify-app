import { buildKeywordSection, type ContextKeyword, type CopyContext } from "./context";
import { RSA_TARGET_HEADLINES } from "./draft";

// ─────────────────────────────────────────────────────────────────────────────
// NARROWING THE CAMPAIGN'S COPY CONTEXT TO ONE AD GROUP. **PURE.**
//
// An ad group exists so the ad matches the search. Writing every group's ad from
// the campaign's whole keyword list produces the thing ad groups are meant to
// prevent: one ad, repeated, none of it specific to the theme that won the
// click. So the writer is given THIS GROUP's keywords, THIS GROUP's landing page
// and the lines its siblings already use — and nothing else changes.
//
// ── WHAT IS NARROWED, AND WHAT IS DELIBERATELY NOT ──
//
// NARROWED: the keyword section (phrases, count and the rendered block), the
// landing page when the group has its own, and the business block, which gains
// a header naming the group and a list of what the other groups already say.
//
// UNTOUCHED: `facts`, `vocabulary` and `excludedTerms`. A trust signal, a
// published policy or a price this business states is no less true for one ad
// group than another, and a negative keyword the CAMPAIGN excludes is excluded
// for every group in it. Narrowing those would not make the copy more specific,
// it would make some groups blind to evidence the others can use.
//
// ── WHY THE FACTS DO NOT NEED REBUILDING FOR A GROUP'S OWN LANDING PAGE ──
//
// This is the trap the reference records: replace the landing page block but
// forget the grounding pool, and the writer is shown a page it is then blocked
// from making claims about. It does not arise here, and the reason is
// structural rather than lucky. `buildCopyFacts` is given the WHOLE crawl
// (`pages: snapshot.pages`), so every crawled page — including each ad group's
// own landing page — has already contributed to `facts`. Swapping which page is
// QUOTED to the writer cannot take evidence away from the checker, because the
// checker was never reading the quoted page in the first place.
//
// A landing page outside the crawl contributes no evidence to either, which is
// the same honest gap `loadCopyContext` already reports campaign-wide.
// ─────────────────────────────────────────────────────────────────────────────

/** How many sibling groups' lines are shown. Enough to see the pattern. */
export const MAX_SIBLING_GROUPS = 8;
/** How many lines from each. The point is the shape, not the whole ad. */
export const MAX_SIBLING_LINES_PER_GROUP = 6;

export interface AdGroupSibling {
  name: string;
  headlines: readonly string[];
  descriptions: readonly string[];
}

export interface AdGroupScope {
  /** The group's name, as the merchant sees it and as Google will receive it. */
  groupName: string;
  /** This group's own keywords — the searches this one ad has to answer. */
  keywords: readonly ContextKeyword[];
  /** Its own landing page, when it has one AND the crawl holds it. */
  landingPage?: { url: string; title: string | null; text: string } | null;
  /** What the campaign's OTHER groups already say, so this one says something else. */
  siblings?: readonly AdGroupSibling[];
}

/** Who this ad is for, stated before anything else the writer reads. */
export function renderAdGroupThemeBlock(groupName: string, keywordCount: number): string {
  return `YOU ARE WRITING ONE AD GROUP'S AD — "${groupName}".

This campaign has several ad groups and each one gets its OWN ad. Yours serves ${
    keywordCount === 1 ? "the single search" : `the ${keywordCount} searches`
  } listed further down and nothing else: a reader who sees this ad searched for one of those, so every line should read as an answer to THAT, not to the business's whole offer. The group's name is a theme, not a headline — do not simply restate it.`;
}

/**
 * The lines the other groups already use.
 *
 * Bounded on purpose: a twenty-group campaign would otherwise put hundreds of
 * lines in front of the writer, which costs tokens and buries the evidence that
 * actually matters. Returns "" when there are no siblings, so a single-group
 * campaign's prompt is byte-identical to one built without this module.
 */
export function renderSiblingBlock(siblings: readonly AdGroupSibling[]): string {
  const withCopy = siblings
    .filter((sibling) => sibling.headlines.length > 0 || sibling.descriptions.length > 0)
    .slice(0, MAX_SIBLING_GROUPS);
  if (withCopy.length === 0) return "";

  const rendered = withCopy
    .map((sibling) => {
      const lines = [...sibling.headlines, ...sibling.descriptions]
        .slice(0, MAX_SIBLING_LINES_PER_GROUP)
        .map((line) => `    - ${line}`)
        .join("\n");
      return `  "${sibling.name}" already says:\n${lines}`;
    })
    .join("\n");

  return `WHAT THE OTHER AD GROUPS IN THIS CAMPAIGN ALREADY SAY:
${rendered}

Do NOT reuse any of those lines, and do not rewrite one into a near-identical phrase. They belong to a different search theme, and two ad groups running the same headline is the same ad twice on the same budget — the merchant gains nothing from the second. Say what is true of YOUR theme specifically.`;
}

/** This ad group's own destination, quoted in place of the campaign's. */
export function renderAdGroupLandingPageBlock(page: {
  url: string;
  title: string | null;
  text: string;
}): string {
  return `THIS AD GROUP'S LANDING PAGE — READ THIS BEFORE ANYTHING ELSE
URL: ${page.url}
${page.title ? `Page title: ${page.title}\n` : ""}What the page says: ${page.text}

THE PAGE ABOVE IS WHAT THIS AD GROUP SENDS PEOPLE TO. It is this group's own destination, not the campaign's general one, so it — not the business's wider offer — is the subject of every line you write. Draw your specifics from it: the deliverables it names, the problems it says it solves, the kind of customer it serves. That detail is what makes ${RSA_TARGET_HEADLINES} headlines genuinely different from one another rather than ${RSA_TARGET_HEADLINES} rewordings of the page title.

Figures this business states about ITSELF — projects completed, years in business, team size — are yours to use freely. Anything it attributes to one client is that client's; see the claim rules above.`;
}

/**
 * One ad group's view of the campaign's context.
 *
 * Returns a NEW context; `base` is never mutated, so the campaign context can be
 * built once and scoped per group in a loop without each group inheriting the
 * last one's narrowing.
 */
export function scopeContextToAdGroup(base: CopyContext, scope: AdGroupScope): CopyContext {
  const keywordSection = buildKeywordSection(scope.keywords);
  const siblingBlock = renderSiblingBlock(scope.siblings ?? []);

  const business = [
    renderAdGroupThemeBlock(scope.groupName, keywordSection.count),
    base.blocks.business,
    siblingBlock,
  ]
    .filter(Boolean)
    .join("\n\n");

  // REPLACED, not appended: two landing pages in one prompt is two destinations,
  // and the writer cannot know which one the reader will actually see.
  const landingPage = scope.landingPage ?? base.landingPage;
  const landingPageBlock = scope.landingPage
    ? renderAdGroupLandingPageBlock(scope.landingPage)
    : base.blocks.landingPage;

  return {
    ...base,
    keywordPhrases: keywordSection.phrases,
    keywordCount: keywordSection.count,
    landingPage,
    blocks: {
      ...base.blocks,
      business,
      keywords: keywordSection.block,
      landingPage: landingPageBlock,
    },
  };
}
