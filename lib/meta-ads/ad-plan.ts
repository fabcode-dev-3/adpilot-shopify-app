import {
  CREATIVE_STYLE_VALUES,
  CREATIVE_CONCEPT_VALUES,
  type CtaType,
  type CreativeStyleValue,
  type CreativeConceptValue,
} from "../creative/concepts";
import {
  describeCreativeProblem,
  validateCreative,
  type CreativeInput,
  type CreativeValidation,
} from "./ad-creative";
import { checkAdMedia, type AdMediaInput, type AdMediaVerdict } from "./ad-media";
import type { MetaPlacementSpec } from "./placements";
import { metaCreativeFingerprint } from "../copy/copy-fingerprint";
import type { ReviewFreshness } from "../copy/copy-fingerprint";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD: what it says, and what it shows. **PURE — no network, no database.**
//
// The third level of `Campaign → Ad Set → Ad`. The campaign owns the objective
// and the budget, the ad set owns who sees it and where, and the ad owns the
// words and the image.
//
// ── THIS MODULE REBUILDS NOTHING ──
//
// `validateCreative` (Step 6c) already refuses empty fields, over-long ones and
// a missing link, and warns at Meta's published rendering lengths without ever
// truncating (D49). `checkAdMedia` (Step 6g) already checks the image against
// the ad set's placements. This is the JOIN: one verdict for the whole ad, so a
// screen and a launch read one answer instead of assembling two.
//
// ── THE FALLBACK IS WHAT MAKES THE MOVE SAFE ──
//
// Step 6c stored the creative on `MetaPipeline`. Step 6g moves it to the Ad row
// and re-points `setMetaCreative` at it. `adPlanFromRow` reads the Ad row when
// there is one and the campaign's legacy fields when there is not — so a build
// written before this step reads back, validates and LAUNCHES exactly as it did,
// and the first save is what makes the Ad row authoritative. The legacy fields
// are never written again; they are a frozen fallback, not a second copy that
// has to be kept in step.
// ─────────────────────────────────────────────────────────────────────────────

/** The ad as a merchant configured it. Everything here was written, not read. */
export interface MetaAdPlanInput {
  /** The merchant's own label. Meta gets a deterministic name, not this. */
  name: string | null;
  /** The ad set this ad runs in, when one has been saved. */
  adSetPlanId: string | null;
  primaryText: string;
  headline: string;
  description: string;
  callToAction: CtaType;
  /**
   * WHAT THE COPY SHOULD LEAD WITH, and the creative angle behind the picture.
   *
   * Both from the shared vocabulary (D10) and both OPTIONAL: null means "as it
   * was before anybody could choose", which is what every existing ad is.
   */
  copyAngle: CreativeStyleValue | null;
  concept: CreativeConceptValue | null;
}

export interface MetaAdVerdict {
  /** Non-empty means this ad is not sendable. From `validateCreative`. */
  problems: string[];
  /** Never blocks. Meta's rendering lengths, plus every media finding. */
  warnings: string[];
  /** True when an uploaded image will actually reach the ad. */
  willSendImage: boolean;
  /** True when all three fields carry text — what the stage machine reads. */
  complete: boolean;
}

export const DEFAULT_CTA: CtaType = "LEARN_MORE";

/** The ad every campaign starts with, before anyone has written anything. */
export function emptyAdPlan(): MetaAdPlanInput {
  return {
    name: null,
    adSetPlanId: null,
    primaryText: "",
    headline: "",
    description: "",
    callToAction: DEFAULT_CTA,
    copyAngle: null,
    concept: null,
  };
}

/**
 * The stored Ad row, structurally.
 *
 * Declared here rather than imported from `lib/db/models` because this module
 * is PURE and the tenancy lint rule forbids a value import of the models from
 * outside `lib/db/`. Same technique `ad-set-plan.ts` and `verify-write.ts` use.
 */
export interface StoredAdPlanRow {
  name?: string | null;
  adSetPlanId?: string | null;
  primaryText?: string | null;
  headline?: string | null;
  description?: string | null;
  callToAction?: string | null;
  /** The two creative inputs every generator reads. Null on an older row. */
  copyAngle?: string | null;
  concept?: string | null;
  /** Step 6h. The review, when one has run. */
  policyStatus?: string | null;
  policySummary?: string | null;
  policyFindings?: readonly {
    field: string;
    code: string;
    severity: string;
    phrase?: string | null;
    message: string;
    suggestion?: string | null;
    replacement?: string | null;
  }[] | null;
  policyAttempts?: number | null;
  policyCheckedAt?: Date | null;
  reviewFingerprint?: string | null;
}

/** The campaign's own legacy creative fields — the pre-6g fallback. */
export interface LegacyPipelineCreative {
  primaryText?: string | null;
  headline?: string | null;
  description?: string | null;
  callToAction?: string | null;
}

/**
 * Read the ad back.
 *
 * `row` wins whenever it exists — including when its fields are EMPTY, because
 * a merchant who cleared their headline meant to clear it, and falling back to
 * the campaign's frozen copy would put text they deleted back on screen. The
 * legacy fields are consulted only when there is no Ad row at all.
 */
export function adPlanFromRow(
  row: StoredAdPlanRow | null | undefined,
  legacy: LegacyPipelineCreative | null | undefined,
): MetaAdPlanInput {
  if (row) {
    return {
      name: nonEmpty(row.name),
      adSetPlanId: nonEmpty(row.adSetPlanId),
      primaryText: row.primaryText ?? "",
      headline: row.headline ?? "",
      description: row.description ?? "",
      callToAction: asCta(row.callToAction),
      copyAngle: asCopyAngle(row.copyAngle),
      concept: asConcept(row.concept),
    };
  }

  return {
    name: null,
    adSetPlanId: null,
    primaryText: legacy?.primaryText ?? "",
    headline: legacy?.headline ?? "",
    description: legacy?.description ?? "",
    callToAction: asCta(legacy?.callToAction),
    // A pre-6g row has neither, which is the brief it was written under.
    copyAngle: null,
    concept: null,
  };
}

/** True when all three fields carry text. The `creative_ready` stage gate. */
/**
 * Is there enough of an ad to call it written?
 *
 * ── A CAROUSEL'S HEADLINE LIVES ON ITS CARDS ──
 *
 * Meta takes the headline and description from each CARD on a carousel; the
 * ad-level pair is what a single-image ad sends. So requiring them on a
 * carousel would demand two fields nothing sends, and the screen would show an
 * ad as unfinished while every card was complete. The cards have their own
 * required-headline rule in `validateAdFormat`, which is where a carousel's
 * headline is actually checked.
 */
export function isAdWritten(plan: MetaAdPlanInput, format?: string): boolean {
  if (plan.primaryText.trim().length === 0) return false;
  if (format === "carousel") return true;
  return plan.headline.trim().length > 0 && plan.description.trim().length > 0;
}

/**
 * One verdict for the whole ad — words and image together.
 *
 * `linkUrl` is the campaign's landing page, which is where the ad sends people.
 * It is passed in rather than read, so this stays pure and so the LAUNCH's
 * re-validated URL (§3.7) is the one judged at launch time rather than a copy.
 */
export function validateAd(input: {
  plan: MetaAdPlanInput;
  linkUrl: string;
  media: AdMediaInput | null;
  placements: MetaPlacementSpec | null | undefined;
  /** `carousel` moves the headline and description onto the cards. */
  format?: string;
}): MetaAdVerdict {
  const media = checkAdMedia(input.media, input.placements);

  const creative: CreativeInput = {
    primaryText: input.plan.primaryText,
    headline: input.plan.headline,
    description: input.plan.description,
    callToAction: input.plan.callToAction,
    linkUrl: input.linkUrl,
    // The hash is not passed: `validateCreative` would add its own
    // missing-image warning, and `checkAdMedia` has already said it better —
    // one sentence about the image, from the module that knows the whole row.
    imageHash: media.willSendImage ? "attached" : undefined,
  };

  const check: CreativeValidation = validateCreative(creative);

  // ON A CAROUSEL, THE AD-LEVEL HEADLINE AND DESCRIPTION ARE NOT SENT — each
  // card carries its own, and `validateAdFormat` is what requires those. A
  // problem about a field nothing sends is a problem a merchant cannot act on,
  // and it would hold up an ad whose cards were all complete.
  //
  // A LENGTH problem is still reported, because a value that IS there and is
  // too long is worth saying something about either way; only the "this is
  // empty" pair is dropped.
  const carousel = input.format === "carousel";
  const problems = check.problems.filter(
    (problem) =>
      !(
        carousel &&
        problem.kind === "empty" &&
        (problem.field === "headline" || problem.field === "description")
      ),
  );

  return {
    problems: problems.map(describeCreativeProblem),
    warnings: [
      ...check.warnings
        // The image warning is `checkAdMedia`'s to give, and it gives a better
        // one — it knows the placements, the ratio and the upload state.
        .filter((warning) => warning.field !== "image")
        .map((warning) => warning.message),
      ...media.warnings.map((warning) => warning.message),
    ],
    willSendImage: media.willSendImage,
    complete: isAdWritten(input.plan, input.format),
  };
}

export function isSendableAd(verdict: MetaAdVerdict): boolean {
  return verdict.problems.length === 0;
}

/** One line per part, for a review summary or an ad row. */
export function describeAd(
  plan: MetaAdPlanInput,
  verdict: MetaAdVerdict,
): { label: string; copy: string; media: string } {
  return {
    label: plan.name?.trim() || "Untitled ad",
    copy: plan.headline.trim() || "No headline written yet",
    media: verdict.willSendImage
      ? "One image, uploaded to your Meta ad account"
      : "No image attached — the ad would be sent without one",
  };
}

function nonEmpty(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * A stored CTA, or the default.
 *
 * `InferSchemaType` widens an `enum` path to `string`, so this is where that
 * widening is narrowed back — once, rather than with a cast at every call site.
 * An unrecognised value falls back rather than throwing: a row is data, and a
 * value this app no longer offers must still be readable.
 */
/**
 * A stored copy angle / concept, or null.
 *
 * `InferSchemaType` widens an `enum` path to `string`, so this is where that
 * widening is narrowed back — the same job `asCta` does below, and narrowed the
 * same way. A value this app no longer offers reads as NULL rather than
 * throwing: a row is data, and an unrecognised angle simply means the brief has
 * none, which is the state every ad written before these existed is in.
 */
function asCopyAngle(value: string | null | undefined): CreativeStyleValue | null {
  return (CREATIVE_STYLE_VALUES as readonly string[]).includes(value ?? "")
    ? (value as CreativeStyleValue)
    : null;
}

function asConcept(value: string | null | undefined): CreativeConceptValue | null {
  return (CREATIVE_CONCEPT_VALUES as readonly string[]).includes(value ?? "")
    ? (value as CreativeConceptValue)
    : null;
}

function asCta(value: string | null | undefined): CtaType {
  return typeof value === "string" && value.length > 0 ? (value as CtaType) : DEFAULT_CTA;
}

export type { AdMediaVerdict };

// ── the policy review, as the ad reads it back (Step 6h) ────────────────────

export interface MetaAdReviewView {
  /** `unknown` | `passed` | `needs_revision` | `manual_review`. */
  status: string;
  /** `unreviewed` | `current` | `stale`. */
  freshness: ReviewFreshness;
  summary: string | null;
  findings: {
    field: string;
    code: string;
    severity: string;
    phrase: string;
    message: string;
    /** Empty on a row written before per-finding fixes existed. */
    suggestion: string;
    replacement: string | null;
  }[];
  attempts: number;
  checkedAt: Date | null;
  /** True only when a verdict exists AND still describes this exact text. */
  current: boolean;
}

/**
 * The review on a stored ad.
 *
 * ── THREE STATES, AND COLLAPSING THEM IS THE BUG THIS PREVENTS ──
 *
 *   `unreviewed` — nothing has judged this ad. NOT a finding: copy nobody has
 *                  looked at is not copy that failed.
 *   `current`    — the stored verdict describes exactly this text.
 *   `stale`      — a verdict exists and the text has changed since.
 *
 * `stale` is what makes "editing reviewed content invalidates the review" a
 * property of the DATA rather than of somebody remembering to clear a field:
 * the fingerprint is of what the reviewer saw, and the current text is
 * re-fingerprinted on every read.
 *
 * A STALE VERDICT'S STATUS IS WITHHELD by the caller, not here — `passed` about
 * text that no longer exists is worse than silence, and this returns the raw
 * pair so the screen and the launch make that call the same way.
 */
export function adReviewFromRow(row: StoredAdPlanRow | null | undefined): MetaAdReviewView {
  const plan = adPlanFromRow(row, null);
  const stored = row?.reviewFingerprint?.trim();

  const freshness: ReviewFreshness = !stored
    ? "unreviewed"
    : stored === metaCreativeFingerprint(plan)
      ? "current"
      : "stale";

  return {
    status: row?.policyStatus ?? "unknown",
    freshness,
    summary: row?.policySummary ?? null,
    findings: (row?.policyFindings ?? []).map((finding) => ({
      field: finding.field,
      code: finding.code,
      severity: finding.severity,
      phrase: finding.phrase ?? "",
      message: finding.message,
      suggestion: finding.suggestion ?? "",
      replacement: finding.replacement ?? null,
    })),
    attempts: row?.policyAttempts ?? 0,
    checkedAt: row?.policyCheckedAt ?? null,
    current: freshness === "current",
  };
}

/**
 * What to SHOW about the review.
 *
 * A stale verdict reports no status at all. `passed` beside "out of date" is
 * two contradictory claims about the same ad, and the one people read is the
 * green one — so the status is withheld and the freshness is what is said.
 */
export function describeReview(review: MetaAdReviewView): {
  label: string;
  detail: string;
  showStatus: boolean;
} {
  if (review.freshness === "unreviewed") {
    return {
      label: "Not reviewed yet",
      detail:
        "Nothing has checked this ad's wording. That is not a problem with it — run the " +
        "review when you are happy with the copy.",
      showStatus: false,
    };
  }
  if (review.freshness === "stale") {
    return {
      label: "Review out of date",
      detail:
        "This ad has been edited since it was last reviewed, so the previous result " +
        "describes text that is no longer here. Run the review again.",
      showStatus: false,
    };
  }
  return {
    label:
      review.status === "passed"
        ? "Reviewed — nothing blocking"
        : review.status === "needs_revision"
          ? "Needs changes before launch"
          : "Reviewed — the written check did not complete",
    detail: review.summary ?? "",
    showStatus: true,
  };
}
