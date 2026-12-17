import {
  CAPS_MAX_RATIO,
  CAPS_MAX_WORD_LENGTH,
  CTA_INTENT,
  MAX_EXCLAMATIONS,
  reviewMetaCreative,
  type MetaCreativeUnderReview,
  type MetaPolicyField,
  type MetaPolicyFinding,
} from "./meta-policy";
import { CTA_OPTIONS, type CtaType } from "./concepts";
import type { CreativeFacts } from "./grounding";
import type { AdMediaWarning } from "../meta-ads/ad-media";
import {
  MAX_DESCRIPTION_CHARS,
  MAX_HEADLINE_CHARS,
  MAX_PRIMARY_TEXT_CHARS,
  describeCreativeProblem,
  validateCreative,
} from "../meta-ads/ad-creative";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT TO DO ABOUT EACH FINDING, IN THIS AD. **PURE — no network, no clock.**
//
// ── WHY THIS EXISTS ──
//
// The review said what was wrong and nothing useful about fixing it: a model
// note carried `fix: null` (the prompt forbade suggestions), media warnings
// were stored as the written reviewer's notes, and every deterministic finding
// got one generic sentence per code whatever the ad actually said. So a
// merchant was told "Specific claim nothing backs up" and left to guess.
//
// This runs AFTER the review, over the findings it produced, and adds to each
// one a `suggestion` (always) and a `replacement` (only when one is verified).
// It changes no severity, adds no finding and removes none — the review
// decides; this only speaks.
//
// ── A REPLACEMENT IS KEPT ONLY IF IT PROVABLY WORKS ──
//
// Every candidate — ours or the model's — is put back into the ad and the
// deterministic review is run again. It is kept only if that re-run has FEWER
// of this finding and NO new finding anywhere. So applying a suggested
// replacement and pressing Re-check clears what it was offered for, by
// construction rather than by hope. A candidate that fails is dropped and an
// instruction takes its place; nothing is repaired to make it pass.
//
// ── NOTHING IS INVENTED ──
//
// A replacement may only use words already in the ad, in the store's facts,
// the store's name, the destination's domain, or a short list of ordinary
// words (`COMMON_WORDS`). That is deliberately conservative: the grounding
// check catches an invented FIGURE or POLICY, but not an invented product noun,
// and a replacement naming something the shop does not sell is the worst thing
// this module could produce. When nothing survives, the instruction quotes the
// facts verbatim rather than writing copy from them.
//
// ── NOTHING IS APPLIED ──
//
// There is no writer here. The merchant pastes a replacement into the ad's own
// editor, where it is saved, fingerprinted and reviewed like anything they typed.
// ─────────────────────────────────────────────────────────────────────────────

export interface FixContext {
  creative: MetaCreativeUnderReview;
  facts: CreativeFacts;
  /** The store's name when the crawl read one. Null otherwise — never guessed. */
  storeName: string | null;
  /** What `checkAdMedia` produced, so a media finding's kind is known. */
  mediaWarnings: readonly AdMediaWarning[];
  /** The ratio the ad set's placements suit (`suggestedAspectRatio`). */
  suggestedRatio: string;
}

type TextField = "primaryText" | "headline" | "description";

const TEXT_FIELDS: readonly TextField[] = ["primaryText", "headline", "description"];

const MAX_CHARS: Readonly<Record<TextField, number>> = {
  primaryText: MAX_PRIMARY_TEXT_CHARS,
  headline: MAX_HEADLINE_CHARS,
  description: MAX_DESCRIPTION_CHARS,
};

const LABEL: Readonly<Record<MetaPolicyField, string>> = {
  primaryText: "primary text",
  headline: "headline",
  description: "description",
  callToAction: "button",
  media: "image",
};

/** How many facts an instruction quotes. Enough to act on, not a wall. */
const MAX_QUOTED_FACTS = 3;

/**
 * Ordinary words a replacement may use without the ad or the facts containing
 * them. Function words and a few neutral verbs — NO adjective that makes a
 * claim ("best", "premium", "guaranteed") and no noun that names a thing.
 */
const COMMON_WORDS = new Set(
  (
    "the a an and or but for from with without of to in on at by into onto over " +
    "your our you we us it its this that these those is are was be been being " +
    "can will may more less all any each every some other now today here there " +
    "see find get take make made discover explore browse shop order visit learn " +
    "read view meet choose pick try start book contact call ask about just " +
    "one two three new also only very what who how why which where when than " +
    "has have had do does did not no yes so as if up out off per via"
  ).split(" "),
);

export function suggestFixes(
  findings: readonly MetaPolicyFinding[],
  context: FixContext,
): MetaPolicyFinding[] {
  const baseline = keyCounts(runReview(context.creative, context.facts));
  return findings.map((finding) => {
    const fix = fixFor(finding, context, baseline);
    return { ...finding, suggestion: fix.suggestion, replacement: fix.replacement };
  });
}

interface Fix {
  suggestion: string;
  replacement: string | null;
}

function fixFor(
  finding: MetaPolicyFinding,
  context: FixContext,
  baseline: ReadonlyMap<string, number>,
): Fix {
  if (finding.field === "media") return mediaFix(finding, context);
  if (finding.field === "callToAction") return ctaFix(finding, context, baseline);

  const field = finding.field;
  const current = context.creative[field];
  const verified = (candidate: string | null | undefined): string | null =>
    candidate != null && verifies(finding, field, candidate, context, baseline)
      ? candidate.trim()
      : null;

  const host = hostOf(context.creative.linkUrl);
  const phrase = finding.phrase;
  const label = LABEL[field];

  switch (finding.code) {
    case "excessive_caps": {
      const replacement = verified(fixCaps(current));
      return replacement
        ? { suggestion: `Write the ${label} in sentence case — the same words, as below.`, replacement }
        : { suggestion: `Rewrite "${phrase}" in sentence case, with only the first letter of each sentence in capitals.`, replacement: null };
    }
    case "excessive_punctuation": {
      const replacement = verified(fixPunctuation(current));
      return replacement
        ? { suggestion: `Keep one exclamation or question mark at most — the same words, as below.`, replacement }
        : { suggestion: `Remove the repeated marks so the ${label} has ${MAX_EXCLAMATIONS} exclamation or question marks at most, and never two in a row.`, replacement: null };
    }
    case "destination_mismatch": {
      const replacement = host ? verified(replaceAll(current, phrase, host)) : null;
      return replacement
        ? { suggestion: `Name ${host}, which is where the button actually goes, instead of ${phrase}.`, replacement }
        : { suggestion: host ? `Replace ${phrase} with ${host}, or remove it, so the copy names the page the button opens.` : `Remove ${phrase} so the copy does not send readers to a different website.`, replacement: null };
    }
    case "before_after":
    case "claimed_affiliation":
    case "prohibited_claim":
    case "unsupported_specific":
    case "unsupported_policy_claim": {
      const replacement = phrase ? verified(removePhrase(current, phrase)) : null;
      return replacement
        ? { suggestion: `Remove "${phrase}" — the rest of your wording stays, as below.`, replacement }
        : { suggestion: removalInstruction(finding.code, phrase, label, context), replacement: null };
    }
    case "not_sendable":
      return sendabilityFix(finding, field, context, verified);
    case "reviewer_note": {
      const replacement = verified(finding.replacement);
      return replacement
        ? { suggestion: "Use the wording below. AutoAds AI checked it adds nothing your site does not state and clears every automatic check.", replacement }
        : { suggestion: rewriteInstruction(label, context), replacement: null };
    }
    default:
      return { suggestion: rewriteInstruction(label, context), replacement: null };
  }
}

// ── the button ───────────────────────────────────────────────────────────────

/**
 * Every button, the ones that ASK for something first. Read from `CTA_OPTIONS`
 * and the engine's own `CTA_INTENT`, so there is no second list of buttons — a
 * hand-written one is a second source of truth for values persisted on ads.
 * A button that asks for nothing (`LEARN_MORE`) would clear any mismatch, so
 * it is tried last: it is the fallback, not the answer.
 */
const BUTTONS_BY_INTENT: readonly CtaType[] = [
  ...CTA_OPTIONS.filter((option) => CTA_INTENT[option.value] !== null),
  ...CTA_OPTIONS.filter((option) => CTA_INTENT[option.value] === null),
].map((option) => option.value);

function ctaFix(
  finding: MetaPolicyFinding,
  context: FixContext,
  baseline: ReadonlyMap<string, number>,
): Fix {
  // A model note has no deterministic twin to count down, so ANY other button
  // would "verify" for it — only the model's own choice is a candidate there.
  // A CTA mismatch tries each intent's button; the verifier keeps the first the
  // copy's own words agree with.
  const candidates: string[] =
    finding.code === "reviewer_note"
      ? finding.replacement
        ? [finding.replacement]
        : []
      : [...BUTTONS_BY_INTENT];

  for (const candidate of candidates) {
    const value = candidate.trim().toUpperCase();
    if (!CTA_OPTIONS.some((option) => option.value === value)) continue;
    if (value === context.creative.callToAction) continue;
    const next = { ...context.creative, callToAction: value };
    if (!improves(finding, next, context.facts, baseline)) continue;
    return {
      suggestion: `Change the button to "${ctaLabel(value)}", which matches what the copy asks the reader to do — or reword the copy to match the current button.`,
      replacement: value,
    };
  }
  return {
    suggestion: "Change the button, or reword the copy, so both ask the reader to do the same thing.",
    replacement: null,
  };
}

function ctaLabel(value: string): string {
  return CTA_OPTIONS.find((option) => option.value === value)?.label ?? value;
}

// ── the image ────────────────────────────────────────────────────────────────

function mediaFix(finding: MetaPolicyFinding, context: FixContext): Fix {
  const kind = context.mediaWarnings.find((warning) => warning.message === finding.message)?.kind;
  const ratio = context.suggestedRatio;
  const suggestion = ((): string => {
    switch (kind) {
      case "no_image":
        return `On Ad images, generate or choose a ${ratio} image for this ad — ${ratio} suits the placements chosen on the ad set.`;
      case "not_uploaded":
        return "On Ad images, select this image again so it uploads to your Meta ad account.";
      case "unsupported_type":
        return `On Ad images, replace it with a JPEG or PNG at ${ratio}.`;
      case "suspicious_size":
        return `On Ad images, generate or upload the image again at ${ratio}.`;
      case "unknown_ratio":
        return `On Ad images, replace it with an image you know is ${ratio}, which suits the placements chosen on the ad set.`;
      case "vertical_mismatch":
        return "On Ad images, use a 9:16 image so it fills Stories and Reels — or, on the ad set, remove Stories and Reels from the placements.";
      case "square_in_feed":
        return "On Ad images, use a 1:1 or 4:5 image, which uses more of a feed slot than a vertical one.";
      default:
        return `On Ad images, use a ${ratio} image, which suits the placements chosen on the ad set.`;
    }
  })();
  return { suggestion, replacement: null };
}

// ── sendability ──────────────────────────────────────────────────────────────

function sendabilityFix(
  finding: MetaPolicyFinding,
  field: TextField,
  context: FixContext,
  verified: (candidate: string | null) => string | null,
): Fix {
  const label = LABEL[field];
  if (/is blank/i.test(finding.message)) {
    // The store's own name is the one headline that states nothing.
    const replacement =
      field === "headline" && context.storeName ? verified(context.storeName) : null;
    return replacement
      ? { suggestion: "Use your store's name as the headline, as below, or write your own.", replacement }
      : { suggestion: `Write the ${label} — Meta needs it and it cannot be blank.`, replacement: null };
  }
  if (/characters/i.test(finding.message)) {
    const max = MAX_CHARS[field];
    const replacement = verified(truncateAtWord(context.creative[field], max));
    return replacement
      ? { suggestion: `Shorten the ${label} to ${max} characters or fewer — as below, cut at the last whole word.`, replacement }
      : { suggestion: `Shorten the ${label} to ${max} characters or fewer.`, replacement: null };
  }
  if (/landing page/i.test(finding.message)) {
    return { suggestion: "Set the landing page on the Campaign step, so the button has somewhere to go.", replacement: null };
  }
  return { suggestion: `Fix the ${label} as described above, then run the review again.`, replacement: null };
}

// ── instructions, when no replacement survives ───────────────────────────────

function removalInstruction(
  code: MetaPolicyFinding["code"],
  phrase: string,
  label: string,
  context: FixContext,
): string {
  const quoted = phrase ? `"${phrase}"` : `the flagged wording in the ${label}`;
  const facts = quoteFacts(context.facts.product);
  switch (code) {
    case "unsupported_specific":
      return (
        `Remove ${quoted}${facts ? `, or replace it with something your site states — AutoAds AI read: ${facts}` : ""}. ` +
        "If the figure is true, put it on your site and read the site again so AutoAds AI can see it."
      );
    case "unsupported_policy_claim":
      return (
        `Remove ${quoted}. AutoAds AI has not read a shipping, returns or guarantee policy for this ` +
        "business — publish it on your site and read the site again before the ad promises it."
      );
    case "prohibited_claim":
      return `Remove ${quoted} and say plainly what you offer${facts ? ` — for example, what your site states: ${facts}` : ""}.`;
    case "before_after":
      return `Remove ${quoted} and describe the result directly, without a before-and-after comparison.`;
    case "claimed_affiliation":
      return `Remove ${quoted}. AutoAds AI has no record of that partnership or endorsement, so the ad cannot state it.`;
    default:
      return `Remove ${quoted}.`;
  }
}

/**
 * For a model note with no usable replacement — typically copy that describes
 * something other than what the business sells or the link shows. The facts
 * are QUOTED, never paraphrased into copy.
 */
function rewriteInstruction(label: string, context: FixContext): string {
  const who = context.storeName ?? "your business";
  const host = hostOf(context.creative.linkUrl);
  const where = host ? ` and what someone finds at ${host}` : "";
  const facts = quoteFacts(context.facts.product);
  return facts
    ? `Rewrite the ${label} so it describes only what ${who} offers${where}. AutoAds AI read: ${facts}. Then run the review again.`
    : `Rewrite the ${label} so it describes only what is on the page the ad links to${host ? ` (${host})` : ""}. AutoAds AI has no product details from your site to suggest wording from.`;
}

function quoteFacts(facts: readonly string[]): string {
  return facts
    .slice(0, MAX_QUOTED_FACTS)
    .map((fact) => `"${fact.trim().replace(/\.$/, "")}"`)
    .join("; ");
}

// ── verification ─────────────────────────────────────────────────────────────

/** The same deterministic review the route runs, sendability included. */
function runReview(creative: MetaCreativeUnderReview, facts: CreativeFacts): MetaPolicyFinding[] {
  // The value is checked at runtime (`bad_cta`), which is exactly the point of
  // running it — the cast only lets an unknown button reach that check.
  const sendability = validateCreative({
    ...creative,
    callToAction: creative.callToAction as CtaType,
    imageHash: undefined,
  });
  return reviewMetaCreative({
    creative,
    facts,
    sendabilityProblems: sendability.problems.map(describeCreativeProblem),
  });
}

function keyCounts(findings: readonly MetaPolicyFinding[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const finding of findings) {
    const key = `${finding.field}:${finding.code}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** Fewer of this finding, and no finding anywhere that was not already there. */
function improves(
  finding: MetaPolicyFinding,
  next: MetaCreativeUnderReview,
  facts: CreativeFacts,
  baseline: ReadonlyMap<string, number>,
): boolean {
  const after = keyCounts(runReview(next, facts));
  for (const [key, count] of after) {
    if (count > (baseline.get(key) ?? 0)) return false;
  }
  // A model note has no deterministic twin to count down — "adds nothing" is
  // the whole of what can be checked for it.
  if (finding.code === "reviewer_note") return true;
  const key = `${finding.field}:${finding.code}`;
  return (after.get(key) ?? 0) < (baseline.get(key) ?? 0);
}

function verifies(
  finding: MetaPolicyFinding,
  field: TextField,
  candidate: string,
  context: FixContext,
  baseline: ReadonlyMap<string, number>,
): boolean {
  const text = collapse(candidate);
  if (text.length === 0) return false;
  if (text === collapse(context.creative[field])) return false;
  if ([...text].length > MAX_CHARS[field]) return false;
  if (!usesKnownWords(text, context)) return false;
  return improves(finding, { ...context.creative, [field]: text }, context.facts, baseline);
}

/** Every word is already in the ad, the facts, the store name, the domain, or ordinary. */
function usesKnownWords(text: string, context: FixContext): boolean {
  const known = new Set<string>(COMMON_WORDS);
  const sources = [
    ...TEXT_FIELDS.map((field) => context.creative[field]),
    ...context.facts.product,
    ...context.facts.policy,
    context.storeName ?? "",
    hostOf(context.creative.linkUrl) ?? "",
  ];
  for (const source of sources) for (const word of words(source)) known.add(stem(word));
  return words(text).every((word) => known.has(stem(word)));
}

function words(text: string): string[] {
  return (text.toLowerCase().match(/\p{L}[\p{L}'’-]*/gu) ?? []).filter((word) => word.length >= 3);
}

function stem(word: string): string {
  return word.replace(/['’]s$/, "").replace(/(?<=\p{L}{3})s$/u, "");
}

// ── candidate builders ───────────────────────────────────────────────────────

function fixCaps(text: string): string {
  const long = new RegExp(`\\b\\p{Lu}{${CAPS_MAX_WORD_LENGTH + 1},}\\b`, "gu");
  let next = text.replace(long, (word) => word.charAt(0) + word.slice(1).toLowerCase());
  const letters = next.replace(/[^\p{L}]/gu, "");
  const upper = letters.replace(/[^\p{Lu}]/gu, "").length;
  if (letters.length > 0 && upper / letters.length > CAPS_MAX_RATIO) next = sentenceCase(next);
  return next;
}

function sentenceCase(text: string): string {
  return text
    .toLowerCase()
    .replace(/(^\s*\p{L}|[.!?]\s+\p{L})/gu, (match) => match.toUpperCase());
}

function fixPunctuation(text: string): string {
  let seen = 0;
  return text
    .replace(/([!?])[!?]+/g, "$1")
    .replace(/[!?]/g, (mark) => (++seen <= 1 ? mark : "."));
}

function removePhrase(text: string, phrase: string): string {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const removed = text
    .replace(new RegExp(escaped, "gi"), " ")
    .replace(/\s+([,.!?;:])/g, "$1")
    // A word the phrase leaned on and that now leans on nothing — "The best,"
    // minus "best" is "The," — goes with it. Only connective words: a noun or
    // an adjective left behind is the merchant's own and stays.
    .replace(/\b(?:the|a|an|and|or|of|with|for|to|your|our)(?=[,.!?;:]|\s*$)/gi, "")
    .replace(/\s+([,.!?;:])/g, "$1")
    .replace(/([,;:])\s*([.!?])/g, "$2")
    .replace(/^[\s,;:.!?-]+/, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return removed.charAt(0).toUpperCase() + removed.slice(1);
}

function replaceAll(text: string, phrase: string, replacement: string): string {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(escaped, "gi"), replacement);
}

function truncateAtWord(text: string, max: number): string {
  const chars = [...collapse(text)];
  if (chars.length <= max) return chars.join("");
  const cut = chars.slice(0, max).join("");
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:-]+$/, "");
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return null;
  }
}
