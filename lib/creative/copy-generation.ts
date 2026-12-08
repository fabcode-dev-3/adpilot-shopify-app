import {
  buildCopyPrompt,
  briefProblems,
  briefFingerprint,
  type CreativeBriefInput,
  type CreativeCardBrief,
} from "./brief";
import { checkGrounding, primaryIssueKind, type CreativeFacts, type GroundingIssue } from "./grounding";
import { checkOfferingFit, type OfferingIssue } from "./offering-fit";
import { callAnthropicJson, parseJsonReply } from "../ai/anthropic";
import { resolveAnthropicModel } from "../ai/model";
import {
  validateCreative,
  describeCreativeProblem,
  collapseWhitespace,
  charLength,
  MAX_PRIMARY_TEXT_CHARS,
  type CreativeInput,
} from "../meta-ads/ad-creative";
// The 45/18-character card limits are NOT imported here any more: they are
// enforced by `validateAdFormat` inside the per-variant gate, which is the one
// implementation the ad's own save and the launch also use. Re-checking them
// at parse time is what turned a content refusal into a retryable transport
// failure — see `parseVariants`.
import { validateAdFormat, type AdFormatPlan } from "../meta-ads/ad-format";
import { recordCreativeVariants } from "../db/repo/creative";
import { appendAuditLog } from "../db/repo/audit";
import type { AiFailure } from "../ai/anthropic";
import type { CtaType } from "./concepts";

// ─────────────────────────────────────────────────────────────────────────────
// GENERATE META AD TEXT. **THREE GATES, AND THE MODEL PASSES NONE OF THEM.**
//
// Every variant the model returns is put through, in this order:
//
//   1. SHAPE — three non-empty strings. A missing field is not filled in.
//   2. SENDABILITY — `validateCreative` from 6c, the SAME function the
//      merchant's hand-written copy goes through. One implementation, so
//      generated and authored copy cannot be judged by different rules.
//   3. GROUNDING — `checkGrounding`, deterministic: a claim that is not
//      traceable to a supplied fact is BLOCKED, and no fact sheet makes a
//      superlative or a guarantee sendable. Then `checkOfferingFit`: copy
//      that makes the business appear to sell something the facts do not say
//      it sells — "shop our curated collection of art prints" for an agency —
//      is blocked too. Both read only the facts; neither sees the business type.
//
// A variant failing 2 or 3 is STORED as `blocked` with its reason rather than
// discarded (see `MetaCreativeVariant`'s header) — and it is never rewritten to
// pass. This module has no repair path at all: repaired copy is copy nobody
// wrote and nobody approved.
//
// ── NOTHING IS APPLIED TO THE PIPELINE HERE ──
//
// Generation proposes; a human selects. The selection route is what writes text
// onto `MetaPipeline`, through the same `setMetaCreative` the merchant's own
// editor uses. So an AI run can never change what a workspace is about to
// launch — which is also why nothing in 6d touches campaign status (D1).
//
// ── PORTS ARE INJECTABLE, WHICH IS HOW THIS IS TESTED ──
//
// The Anthropic call, the writes and the audit row all go through
// `CopyGenerationPorts`, defaulting to the real implementations. That is what
// lets the refusal paths — a malformed reply, a blocked claim, a cost ceiling —
// be exercised with fixtures, with no API key, no network and no database.
// ─────────────────────────────────────────────────────────────────────────────

export const MAX_FACT_LENGTH = 400;
export const MAX_FACTS = 12;

export interface CopyGenerationRequest {
  brief: CreativeBriefInput;
  metaPipelineId: string;
  /** One click of Generate. The queue's idempotency key for this run. */
  batchId: string;
  actorUserId: string | null;
}

export interface CopyGenerationPorts {
  callAi: typeof callAnthropicJson;
  recordVariants: typeof recordCreativeVariants;
  appendAudit: typeof appendAuditLog;
}

export function defaultCopyGenerationPorts(): CopyGenerationPorts {
  return {
    callAi: callAnthropicJson,
    recordVariants: recordCreativeVariants,
    appendAudit: appendAuditLog,
  };
}

export type CopyGenerationRefusal =
  | { code: "brief_invalid"; message: string; problems: string[] }
  | { code: "provider"; message: string; failure: AiFailure["code"]; retryable: boolean }
  | { code: "no_usable_variants"; message: string; blocked: number };

export interface CopyGenerationOutcome {
  ok: boolean;
  /** How many variants survived all three gates. */
  proposed: number;
  /** How many were stored with a deterministic refusal against them. */
  blocked: number;
  batchId: string;
  refusal?: CopyGenerationRefusal;
}

export interface RawVariantCard {
  shopifyProductRef: string;
  headline: string;
  description: string;
}

interface RawVariant {
  primaryText: string;
  /** For a carousel, the FIRST card's headline — kept for anything reading the flat field. */
  headline: string;
  description: string;
  /** Set only for a carousel reply. One entry per selected product. */
  cards?: RawVariantCard[];
}

/**
 * Parse the model's reply into variants, validating rather than coercing.
 *
 * ── WHAT THROWS HERE, AND WHAT DELIBERATELY DOES NOT ──
 *
 * THROWING IS RESERVED FOR A REPLY THIS APP CANNOT READ — not JSON, no
 * `variants` array, a variant that is not an object, a field that is not a
 * string. Those become `malformed_response`, which the queue classifies as a
 * transient PROVIDER failure and retries, because asking again is the only
 * thing that could help.
 *
 * **A CARD THAT IS READABLE BUT BREAKS A RULE IS NOT A TRANSPORT FAILURE, AND
 * MUST NOT THROW.** An over-long description, a missing card, an invented
 * product reference — these are the model writing the wrong CONTENT, and
 * asking again produces different wrong content, not a fix. They were thrown
 * here, and it cost a production incident: `CARD_DESCRIPTION_MAX` is 18
 * characters, twelve cards must all comply, one over-long description rejected
 * the entire reply as `malformed_response`, the queue retried it as a provider
 * blip, and the run looped until the workspace's hourly AI budget was gone —
 * with no variant row, and so no reason, ever written for the merchant.
 *
 * So content violations flow to `carouselVariantRow`, which records them as a
 * `blocked` variant carrying the sentence a merchant sees — exactly what
 * already happens for a sendability problem or an ungrounded claim, and for
 * the same reason: a refusal is a RESULT, not an error.
 *
 * `cardRefs` is therefore no longer enforced here; it is carried into the
 * per-variant gate, where a mismatch becomes a stated refusal.
 */
export function parseVariants(
  text: string,
  expected: number,
  cardRefs: readonly string[] | null = null,
): RawVariant[] {
  const payload = parseJsonReply(text);
  const rows = (payload as { variants?: unknown } | null)?.variants;
  if (!Array.isArray(rows) || rows.length === 0) throw new Error("no variants");

  const wantsCards = cardRefs !== null && cardRefs.length > 0;

  const out: RawVariant[] = [];
  for (const row of rows.slice(0, expected)) {
    if (row === null || typeof row !== "object") throw new Error("variant is not an object");
    const candidate = row as Record<string, unknown>;
    const primaryText = candidate.primaryText;
    if (typeof primaryText !== "string") throw new Error("variant field is not a string");

    if (wantsCards) {
      const cardsRaw = candidate.cards;
      // SCHEMA: a carousel reply with no readable `cards` array is unreadable,
      // not merely wrong. That one stays a retryable `malformed_response`.
      if (!Array.isArray(cardsRaw)) throw new Error("variant is missing its carousel cards");

      const cards: RawVariantCard[] = [];
      for (const cardRow of cardsRaw) {
        if (cardRow === null || typeof cardRow !== "object") {
          throw new Error("carousel card is not an object");
        }
        const c = cardRow as Record<string, unknown>;
        const ref = c.shopifyProductRef;
        const rawHeadline = c.headline;
        const rawDescription = c.description;
        // SCHEMA ONLY: the three fields must be READABLE as strings. Whether
        // the ref is one we asked for, whether the headline fits, whether a
        // card is missing — all CONTENT, all checked per variant below.
        if (typeof ref !== "string") {
          throw new Error("carousel card reference is not a string");
        }
        if (typeof rawHeadline !== "string" || typeof rawDescription !== "string") {
          throw new Error("carousel card field is not a string");
        }

        cards.push({
          shopifyProductRef: ref.trim(),
          headline: collapseWhitespace(rawHeadline),
          description: collapseWhitespace(rawDescription),
        });
      }

      out.push({
        primaryText: collapseWhitespace(primaryText),
        headline: cards[0]?.headline ?? "",
        description: cards[0]?.description ?? "",
        cards,
      });
      continue;
    }

    const headline = candidate.headline;
    const description = candidate.description;
    if (typeof headline !== "string" || typeof description !== "string") {
      throw new Error("variant field is not a string");
    }
    out.push({
      primaryText: collapseWhitespace(primaryText),
      headline: collapseWhitespace(headline),
      description: collapseWhitespace(description),
    });
  }
  if (out.length === 0) throw new Error("no readable variants");
  return out;
}

/**
 * The two gates for ONE carousel variant.
 *
 * ── SENDABILITY reuses `validateAdFormat` — THE SAME FUNCTION the ad's own
 * save and the launch use to refuse a card over Meta's 45/18-character limits.
 * One implementation, so a generated card and a hand-typed one are held to the
 * same rule. No catalogue is passed, so only the length/shape checks run —
 * this module has no product-existence or image state to check against.
 *
 * ── GROUNDING is per field, not per variant: the shared PRIMARY TEXT is
 * checked against the SHARED pool (it runs above every card, so it has to be
 * true of the set), and EACH CARD is checked against that product's OWN
 * facts plus the shared pool — never another card's. A card whose claim only
 * traces to a different product's fact is exactly the cross-card
 * contamination this isolation exists to catch.
 */
function carouselVariantRow(
  variant: RawVariant,
  brief: CreativeBriefInput,
  cardBriefByRef: ReadonlyMap<string, CreativeCardBrief>,
  request: CopyGenerationRequest,
  fingerprint: string,
) {
  const cards = variant.cards ?? [];
  const cardsPlan: AdFormatPlan = {
    format: "carousel",
    cards: cards.map((card) => ({
      shopifyProductRef: card.shopifyProductRef,
      headline: card.headline,
      description: card.description,
      imageUrl: null,
    })),
  };
  const cardProblems = validateAdFormat(cardsPlan);

  const primaryText = collapseWhitespace(variant.primaryText);
  const primaryProblems: string[] = [];
  if (primaryText.length === 0) {
    primaryProblems.push("Primary text is blank.");
  } else if (charLength(primaryText) > MAX_PRIMARY_TEXT_CHARS) {
    primaryProblems.push(
      `Primary text is ${charLength(primaryText)} characters, which is beyond what this ` +
        `app will send (${MAX_PRIMARY_TEXT_CHARS}).`,
    );
  }

  // ── EVERY SELECTED PRODUCT, AND NOTHING ELSE ────────────────────────────
  //
  // `validateAdFormat` judges what a card SAYS; it has no idea which products
  // were asked for, so the MAPPING is checked here. A variant that skips a
  // product, or writes a card for one that is not in this ad, is refused with
  // the reason — never retried, and never applied. This is also the second
  // guard on "copy cannot reach the wrong card": a variant whose refs do not
  // match is blocked here, and the selection route re-checks the set again
  // before it writes anything.
  const coverageProblems: string[] = [];
  const written = new Set(cards.map((card) => card.shopifyProductRef));
  const stray = cards.filter((card) => !cardBriefByRef.has(card.shopifyProductRef)).length;
  if (stray > 0) {
    coverageProblems.push(
      `This option wrote ${stray} card${stray === 1 ? "" : "s"} for a product that is not ` +
        "in this ad, so it cannot be used.",
    );
  }
  for (const [ref, card] of cardBriefByRef) {
    if (!written.has(ref)) {
      coverageProblems.push(`No card was written for ${card.title}.`);
    }
  }

  // COVERAGE FIRST: it is the most actionable sentence when several are true.
  const sendabilityMessages = [
    ...primaryProblems,
    ...coverageProblems,
    ...cardProblems.map((problem) => problem.message),
  ];

  // THE SHARED PRIMARY TEXT RUNS ABOVE EVERY CARD, so it is checked against
  // the UNION of every selected product's own facts plus the store's — every
  // product this ad is actually about, not just the ones whose facts happen
  // to sit in the flat `brief.facts.product` pool.
  const allCardFacts = cards.flatMap((card) => cardBriefByRef.get(card.shopifyProductRef)?.facts ?? []);
  const sharedFacts: CreativeFacts = {
    product: [...allCardFacts, ...brief.facts.product],
    policy: brief.facts.policy,
  };
  const issues: (GroundingIssue | OfferingIssue)[] = [
    ...checkGrounding({ fields: { primaryText: variant.primaryText }, facts: sharedFacts }).issues,
    ...checkOfferingFit({ fields: { primaryText: variant.primaryText }, facts: sharedFacts.product }),
  ];

  for (const card of cards) {
    // THAT CARD'S OWN FACTS, PLUS THE SHARED POOL — NEVER ANOTHER CARD'S. A
    // claim that only traces to a sibling product's fact is not grounded in
    // THIS product, even though it is a real fact about the shop.
    const cardFacts: CreativeFacts = {
      product: [...(cardBriefByRef.get(card.shopifyProductRef)?.facts ?? []), ...brief.facts.product],
      policy: brief.facts.policy,
    };
    const cardFields = {
      [`card:${card.shopifyProductRef}:headline`]: card.headline,
      [`card:${card.shopifyProductRef}:description`]: card.description,
    };
    issues.push(
      ...checkGrounding({ fields: cardFields, facts: cardFacts }).issues,
      ...checkOfferingFit({ fields: cardFields, facts: cardFacts.product }),
    );
  }

  const blocked = sendabilityMessages.length > 0 || issues.length > 0;

  return {
    metaPipelineId: request.metaPipelineId,
    batchId: request.batchId,
    status: blocked ? ("blocked" as const) : ("proposed" as const),
    primaryText: variant.primaryText,
    headline: variant.headline,
    description: variant.description,
    format: "carousel" as const,
    cards,
    concept: brief.concept,
    style: brief.style,
    briefFingerprint: fingerprint,
    model: resolveAnthropicModel(),
    issueKind: issues[0]?.kind ?? null,
    issues: issues.length > 0 ? issues : undefined,
    sendabilityProblems: sendabilityMessages.length > 0 ? sendabilityMessages : undefined,
    warnings: undefined,
  };
}

export async function generateMetaCopy(
  request: CopyGenerationRequest,
  ports: CopyGenerationPorts = defaultCopyGenerationPorts(),
): Promise<CopyGenerationOutcome> {
  const { brief } = request;

  // ── the brief, before anything is spent ─────────────────────────────────
  const problems = briefProblems(brief);
  if (problems.length > 0) {
    await ports.appendAudit({
      workspaceId: brief.workspaceId,
      userId: request.actorUserId,
      action: "creative.generation_refused",
      outcome: "refused",
      platform: "meta",
      detail: {
        metaPipelineId: request.metaPipelineId,
        target: "copy",
        reason: "brief_invalid",
        kinds: problems.map((p) => p.kind),
      },
    });
    return {
      ok: false,
      proposed: 0,
      blocked: 0,
      batchId: request.batchId,
      refusal: {
        code: "brief_invalid",
        message: problems[0].message,
        problems: problems.map((p) => p.message),
      },
    };
  }

  const fingerprint = briefFingerprint(brief, "copy");
  const isCarousel = Boolean(brief.cards && brief.cards.length > 0);
  const cardRefs = isCarousel ? brief.cards!.map((card) => card.shopifyProductRef) : null;

  const result = await ports.callAi(
    { workspaceId: brief.workspaceId, units: 1 },
    buildCopyPrompt(brief),
    (text) => parseVariants(text, brief.variantCount, cardRefs),
  );

  if (!result.ok) {
    await ports.appendAudit({
      workspaceId: brief.workspaceId,
      userId: request.actorUserId,
      action: "creative.generation_refused",
      outcome: result.code === "cost_ceiling" ? "refused" : "failure",
      platform: "meta",
      detail: {
        metaPipelineId: request.metaPipelineId,
        target: "copy",
        reason: result.code,
        briefFingerprint: fingerprint,
      },
    });
    return {
      ok: false,
      proposed: 0,
      blocked: 0,
      batchId: request.batchId,
      refusal: {
        code: "provider",
        message: result.message,
        failure: result.code,
        retryable: result.retryable,
      },
    };
  }

  // ── the two gates every variant passes, generated or not ────────────────
  const cardBriefByRef = new Map((brief.cards ?? []).map((card) => [card.shopifyProductRef, card]));

  const rows = result.value.map((variant) => {
    if (isCarousel && variant.cards) {
      return carouselVariantRow(variant, brief, cardBriefByRef, request, fingerprint);
    }

    const creative: CreativeInput = {
      primaryText: variant.primaryText,
      headline: variant.headline,
      description: variant.description,
      callToAction: brief.callToAction as CtaType,
      // Presence-only for this check; the launch re-validates the real URL.
      linkUrl: brief.landingPageUrl ?? "https://placeholder.invalid",
    };

    const sendability = validateCreative(creative);
    const grounding = checkGrounding({
      fields: {
        primaryText: variant.primaryText,
        headline: variant.headline,
        description: variant.description,
      },
      facts: brief.facts,
    });

    const offering = checkOfferingFit({
      fields: {
        primaryText: variant.primaryText,
        headline: variant.headline,
        description: variant.description,
      },
      facts: brief.facts.product,
    });
    const issues = [...grounding.issues, ...offering];

    const blocked = sendability.problems.length > 0 || issues.length > 0;

    return {
      metaPipelineId: request.metaPipelineId,
      batchId: request.batchId,
      status: blocked ? ("blocked" as const) : ("proposed" as const),
      primaryText: variant.primaryText,
      headline: variant.headline,
      description: variant.description,
      format: "single_image" as const,
      cards: undefined,
      concept: brief.concept,
      style: brief.style,
      briefFingerprint: fingerprint,
      model: resolveAnthropicModel(),
      // The grounding verdict's own ranking first, then a mismatch, so an existing
      // row's reason is unchanged whenever the grounding check fired.
      issueKind: primaryIssueKind(grounding) ?? offering[0]?.kind ?? null,
      issues: issues.length > 0 ? issues : undefined,
      sendabilityProblems:
        sendability.problems.length > 0
          ? sendability.problems.map(describeCreativeProblem)
          : undefined,
      warnings: sendability.warnings.length > 0 ? sendability.warnings.map((w) => w.message) : undefined,
    };
  });

  await ports.recordVariants(brief.workspaceId, rows);

  const proposed = rows.filter((row) => row.status === "proposed").length;
  const blocked = rows.length - proposed;

  await ports.appendAudit({
    workspaceId: brief.workspaceId,
    userId: request.actorUserId,
    action: "creative.generated",
    outcome: proposed > 0 ? "success" : "refused",
    platform: "meta",
    detail: {
      metaPipelineId: request.metaPipelineId,
      target: "copy",
      batchId: request.batchId,
      briefFingerprint: fingerprint,
      model: resolveAnthropicModel(),
      proposed,
      blocked,
      // WHY they were blocked, countable. This is the decision record §3.6.4
      // asks for, in the log that outlives the Workspace.
      issueKinds: [...new Set(rows.map((row) => row.issueKind).filter(Boolean))],
    },
  });

  if (proposed === 0) {
    return {
      ok: false,
      proposed,
      blocked,
      batchId: request.batchId,
      refusal: {
        code: "no_usable_variants",
        message:
          "Every variant the AI produced made a claim this app cannot support from the " +
          "facts you gave it, so none is offered. They are saved with the reason against " +
          "each one — add the missing facts, or edit your own copy directly. Nothing about " +
          "your ad has changed.",
        blocked,
      },
    };
  }

  return { ok: true, proposed, blocked, batchId: request.batchId };
}
