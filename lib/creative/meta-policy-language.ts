import { META_POLICY_FIELDS, type MetaPolicyCode, type MetaPolicyField } from "./meta-policy";
import { CTA_OPTIONS } from "./concepts";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT A POLICY FINDING MEANS, IN A MERCHANT'S WORDS. **PURE — no I/O, no clock
// it reaches for, no React.**
//
// ── WHY THIS IS A SEPARATE MODULE AND NOT A COMPONENT ──
//
// Two reasons, and the second is the one that matters. It is a `.ts` because
// **jiti cannot parse `.tsx`**, so a rule exported from a component is a rule no
// test can load — the same split `meta-flow.ts` and `generation-status.ts`
// already use. And it is separate from `meta-policy.ts` because that module
// DECIDES and this one only SPEAKS: nothing here can change a severity, add a
// finding or clear one, so a wording change can never become a policy change.
//
// ── IT INVENTS NO FIXES ──
//
// Every line below is what the CHECK THAT EMITS THE CODE already means — the
// codes are a closed set defined by `meta-policy.ts`, so saying what
// `before_after` is and what to do about it is restating a rule this app
// already enforces, not diagnosing a merchant's particular sentence.
//
// ── THE PER-FINDING FIX COMES FIRST ──
//
// Since the fix-builder (`meta-policy-fix.ts`), each stored finding carries its
// own `suggestion` — grounded in that ad's text and the store's facts — and
// sometimes a verified `replacement`. `findingFix` prefers it. The `fix` below
// is the FALLBACK for a row written before that existed.
//
// **One code still carries no fallback** (`fix: null`): `not_sendable`, whose
// stored message already names the exact field problem. A second sentence
// guessing at it would add nothing the merchant has not been told.
//
// ── IT PREDICTS NOTHING ABOUT META ──
//
// No line says Meta rejected, refused or violated anything. Meta reviews an ad
// AFTER it is submitted, and this project has never made a live Meta ad call
// (V8) — so every sentence here describes what ADPILOT checked and why, which is
// the only thing it is in a position to know. The deterministic patterns are
// also documented as a judgement and deliberately over-blocking, which is a
// second reason not to phrase any of them as a platform's verdict.
// ─────────────────────────────────────────────────────────────────────────────

/** The four states the summary can be in. Nothing else is reported. */
export type ReviewStatus = "passed" | "warning" | "needs_attention" | "not_checked";

export interface FindingLanguage {
  /** A few words naming the problem. Never the merchant's own phrase. */
  title: string;
  /** Why it is worth changing. */
  why: string;
  /**
   * What to change — or `null` where the finding carries no rule to restate,
   * in which case the stored message is the whole of what is known.
   */
  fix: string | null;
}

const LANGUAGE: Readonly<Record<MetaPolicyCode, FindingLanguage>> = {
  prohibited_claim: {
    title: "Restricted kind of claim",
    why:
      "AutoAds AI refuses this class of wording outright — guarantees, superlatives, health " +
      "and money promises and the like — whatever evidence sits behind it. That is a rule " +
      "about the phrasing, not a judgement that what you said is untrue.",
    fix: "Rewrite the phrase so it describes what you offer without promising an outcome.",
  },
  unsupported_specific: {
    title: "Specific claim nothing backs up",
    why:
      "AutoAds AI could not trace this figure or fact to anything it read on your site or to " +
      "anything you supplied, so there is nothing on record standing behind it.",
    fix:
      "Either drop the specific figure, or put the fact it comes from on your site and " +
      "read the site again so the check can see it.",
  },
  unsupported_policy_claim: {
    title: "Promise with no published policy",
    why:
      "A promise about shipping, returns, refunds or a guarantee needs a policy published " +
      "somewhere. AutoAds AI has not read one for this business, so the ad would be promising " +
      "something nothing confirms.",
    fix: "Remove the promise, or publish the policy on your site and read the site again.",
  },
  before_after: {
    title: "Before-and-after framing",
    why:
      "Staged before-and-after comparisons are restricted advertising content in their own " +
      "right — better evidence does not license them.",
    fix: "Describe the result directly instead of staging it as before versus after.",
  },
  claimed_affiliation: {
    title: "Claimed partnership or endorsement",
    why:
      "This states a relationship with another company or certifier. AutoAds AI has no way to " +
      "verify somebody else's endorsement, so it will not let an ad assert one.",
    fix: "Remove the claimed partnership, certification or endorsement.",
  },
  excessive_caps: {
    title: "Whole words in capitals",
    why: "Capitalised words read as shouting rather than as information.",
    fix: "Write the phrase in ordinary sentence case.",
  },
  excessive_punctuation: {
    title: "Repeated exclamation or question marks",
    why: "Repeated punctuation reads as pressure rather than as something worth knowing.",
    fix: "Keep one mark at most.",
  },
  cta_mismatch: {
    title: "Button and words ask for different things",
    why:
      "The button asks for one action and the copy asks for another, so a reader is given " +
      "two different next steps.",
    fix: "Change the button, or reword the copy, so both ask for the same thing.",
  },
  destination_mismatch: {
    title: "Copy names a different website",
    why:
      "The copy names a web address that is not where the button goes, so a reader is sent " +
      "somewhere other than the address they were shown.",
    fix: "Name the address the button actually opens, or drop the other one.",
  },
  not_sendable: {
    title: "This field cannot be sent as written",
    why:
      "The ad cannot be built from this field as it stands. The message below is the check's " +
      "own account of what is wrong with it.",
    // No rule to restate: the sendability check's message already names the exact
    // problem (empty, or past a sanity ceiling), and a second sentence guessing
    // at a fix would add nothing the merchant has not already been told.
    fix: null,
  },
  reviewer_note: {
    title: "Wording that may not match your business",
    // NO INTERNAL VOCABULARY. A merchant does not know there is a "written
    // reviewer" and should not have to — this says why it matters to them.
    why:
      "Copy that describes something other than what you sell, or other than what the " +
      "linked page shows, confuses the people who click. This is a warning and never " +
      "blocks the launch.",
    fix:
      "Rewrite this field so it describes only what your business offers and what the " +
      "linked page shows, then run the review again.",
  },
  media_check: {
    title: "Image does not suit the placements",
    why:
      "AutoAds AI checked the image against the placements chosen on the ad set. An image " +
      "that does not fit is cropped or letterboxed. This is a warning and never blocks " +
      "the launch.",
    fix: "On Ad images, use an image at the shape the ad set's placements suit.",
  },
};

/**
 * The language for a code.
 *
 * An unrecognised code is NAMED, never diagnosed — the same rule the platform
 * error classifiers follow. A stored row written by an older build could carry a
 * code this release does not know, and describing it confidently would be
 * describing something nobody here has read.
 */
export function findingLanguage(code: string, field?: string): FindingLanguage {
  // A row written before `media_check` existed stored image warnings as
  // `reviewer_note` on `media`. Read it as what it was.
  if (code === "reviewer_note" && field === "media") return LANGUAGE.media_check;
  const known = LANGUAGE[code as MetaPolicyCode];
  if (known) return known;
  return {
    title: "Flagged by the review",
    why: `The review recorded this as "${code}", which this version of AutoAds AI does not recognise.`,
    fix: null,
  };
}

/**
 * What to tell a merchant to do about ONE finding.
 *
 * The finding's own stored `suggestion` wins — it was built from this ad and
 * this store. A row written before suggestions existed falls back to the
 * per-code rule. `null` only when neither exists, and then the panel says so.
 */
export function findingFix(finding: {
  code: string;
  field: string;
  suggestion?: string | null;
  replacement?: string | null;
}): { text: string; replacement: string | null } | null {
  const replacement = finding.replacement?.trim() || null;
  const suggestion = finding.suggestion?.trim();
  if (suggestion) {
    return {
      text: suggestion,
      // The button stores an enum value; show the label a merchant picks.
      replacement:
        replacement && finding.field === "callToAction"
          ? (CTA_OPTIONS.find((option) => option.value === replacement)?.label ?? replacement)
          : replacement,
    };
  }
  const fallback = findingLanguage(finding.code, finding.field).fix;
  return fallback ? { text: fallback, replacement: null } : null;
}

/** `block` stops a launch; `warn` never does, and the badges say so. */
export function severityLabel(severity: string): string {
  return severity === "block" ? "Needs attention" : "Warning";
}

export const FIELD_LABELS: Readonly<Record<MetaPolicyField, string>> = {
  primaryText: "Primary text",
  headline: "Headline",
  description: "Description",
  callToAction: "Button",
  media: "Image",
};

/** The order a merchant reads the ad in, so findings appear where they look. */
export const FIELD_ORDER: readonly MetaPolicyField[] = [
  "primaryText",
  "headline",
  "description",
  "callToAction",
  "media",
];

/**
 * The element a merchant edits this field in, on the SAME screen.
 *
 * The ad editor sits directly above the review panel, so the "fix it" action is
 * a jump to the real control rather than a new editor beside it — a second place
 * to type the same thing is the duplication the Meta UX pass just removed.
 */
export const FIELD_EDIT_ANCHOR: Readonly<Record<MetaPolicyField, string>> = {
  primaryText: "meta-ad-primary-text",
  headline: "meta-ad-headline",
  description: "meta-ad-description",
  callToAction: "meta-ad-cta",
  media: "meta-ad-media",
};

export function fieldLabel(field: string): string {
  return FIELD_LABELS[field as MetaPolicyField] ?? field;
}

export function fieldEditAnchor(field: string): string | null {
  return FIELD_EDIT_ANCHOR[field as MetaPolicyField] ?? null;
}

/**
 * The Meta step that OWNS each field — where its one real editor lives.
 *
 * The Review step renders no editor (a second place to type the same thing is
 * the duplication the Meta UX pass removed), so each finding's Edit is a link
 * to the screen that does. The five creative fields are what the engine emits
 * today; the ad-set and campaign names are listed so a finding about them, if
 * the engine ever emits one, lands on the right screen instead of on nothing.
 */
export type MetaEditStep = "campaign" | "ad_set" | "ad" | "ad_images";

const FIELD_EDIT_STEP: Readonly<Record<string, MetaEditStep>> = {
  primaryText: "ad",
  headline: "ad",
  description: "ad",
  callToAction: "ad",
  media: "ad_images",
  audience: "ad_set",
  placements: "ad_set",
  schedule: "ad_set",
  campaign: "campaign",
  objective: "campaign",
  budget: "campaign",
  destination: "campaign",
} satisfies Record<MetaPolicyField, MetaEditStep> & Record<string, MetaEditStep>;

/** Path under the pipeline's base URL, matching `metaFlowSteps`' hrefs. */
const EDIT_STEP_PATH: Readonly<Record<MetaEditStep, string>> = {
  campaign: "",
  ad_set: "/ad-set",
  ad: "/ad",
  ad_images: "/ad-images",
};

const EDIT_STEP_LABEL: Readonly<Record<MetaEditStep, string>> = {
  campaign: "Campaign",
  ad_set: "Ad set",
  ad: "Ad + creative",
  ad_images: "Ad images",
};

export interface FieldEditTarget {
  step: MetaEditStep;
  /** The owning screen, with the field's anchor when that screen renders one. */
  href: string;
  /** The owning screen's name, so the button says where it goes. */
  stepLabel: string;
}

/** `null` for a field no screen owns — no button is better than a dead one. */
export function fieldEditTarget(base: string, field: string): FieldEditTarget | null {
  const step = FIELD_EDIT_STEP[field];
  if (!step) return null;
  // The anchor only exists on the Ad + creative screen; elsewhere the link
  // opens the screen itself rather than pointing at an id it does not render.
  const anchor = step === "ad" ? fieldEditAnchor(field) : null;
  return {
    step,
    href: `${base}${EDIT_STEP_PATH[step]}${anchor ? `#${anchor}` : ""}`,
    stepLabel: EDIT_STEP_LABEL[step],
  };
}

export interface ReviewSummaryInput {
  freshness: "unreviewed" | "current" | "stale";
  findings: readonly { field: string; severity: string }[];
  attempts: number;
  /** ISO, or null when nothing has been checked. */
  checkedAt: string | null;
}

export interface ReviewSummaryView {
  status: ReviewStatus;
  /** The badge: Passed · Warning · Needs attention · Not checked. */
  label: string;
  /** One sentence for the top of the panel. */
  headline: string;
  blocking: number;
  warnings: number;
  /** Creative fields the review covers that came back with nothing. */
  clear: number;
  /** How many fields the review covers at all, so `clear` reads as a fraction. */
  checked: number;
  /** When it last ran, and how many times. Empty when it never has. */
  lastRun: string;
  /** True when nothing is blocking AND the verdict describes the current text. */
  readyForPreview: boolean;
}

/**
 * The top summary.
 *
 * **A STALE VERDICT REPORTS `not_checked`.** The stored findings describe text
 * that is gone, so the text on screen is precisely text nothing has reviewed —
 * the same state as never having run it, reached differently. Reporting the old
 * status beside "out of date" would put a green badge over copy no reviewer has
 * seen, and the green one is what people read.
 */
export function summariseReview(input: ReviewSummaryInput): ReviewSummaryView {
  const fresh = input.freshness === "current";
  const blocking = fresh ? input.findings.filter((f) => f.severity === "block").length : 0;
  const warnings = fresh ? input.findings.filter((f) => f.severity === "warn").length : 0;

  const flagged = new Set(fresh ? input.findings.map((f) => f.field) : []);
  const clear = fresh ? META_POLICY_FIELDS.filter((f) => !flagged.has(f)).length : 0;

  const status: ReviewStatus = !fresh
    ? "not_checked"
    : blocking > 0
      ? "needs_attention"
      : warnings > 0
        ? "warning"
        : "passed";

  return {
    status,
    label: STATUS_LABELS[status],
    headline: headlineFor(status, input.freshness, blocking, warnings),
    blocking,
    warnings,
    clear,
    checked: META_POLICY_FIELDS.length,
    lastRun: describeLastRun(input.checkedAt, input.attempts),
    readyForPreview: fresh && blocking === 0,
  };
}

const STATUS_LABELS: Readonly<Record<ReviewStatus, string>> = {
  passed: "Passed",
  warning: "Warning",
  needs_attention: "Needs attention",
  not_checked: "Not checked",
};

function headlineFor(
  status: ReviewStatus,
  freshness: ReviewSummaryInput["freshness"],
  blocking: number,
  warnings: number,
): string {
  if (status === "not_checked") {
    return freshness === "stale"
      ? "You have edited the ad since it was last checked, so the previous result describes " +
          "text that is no longer here. Run the review again."
      : "Nothing has checked this ad's wording yet. That is not a problem with it — run the " +
        "review when you are happy with the copy.";
  }
  if (status === "needs_attention") {
    return (
      `${count(blocking, "thing needs", "things need")} your attention before this ad is ` +
      `ready${warnings > 0 ? `, and ${count(warnings, "warning is", "warnings are")} worth a look` : ""}.`
    );
  }
  if (status === "warning") {
    return (
      `Nothing is blocking this ad. ${count(warnings, "warning is", "warnings are")} worth ` +
      "a look before you move on."
    );
  }
  return "AutoAds AI's checks found nothing to fix. Meta reviews the ad itself after you submit it.";
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * When the review last ran, in FIXED UTC.
 *
 * `toLocaleString()` is what produced this project's one recorded hydration
 * mismatch — the server and the browser format in different locales, and in a
 * client component whose buttons only work once hydrated that is not cosmetic.
 */
function describeLastRun(checkedAt: string | null, attempts: number): string {
  if (!checkedAt) return "";
  const stamp = `${checkedAt.slice(0, 16).replace("T", " ")} UTC`;
  if (attempts <= 1) return `Last checked ${stamp}`;
  return `Last checked ${stamp} · ${attempts} checks run`;
}
