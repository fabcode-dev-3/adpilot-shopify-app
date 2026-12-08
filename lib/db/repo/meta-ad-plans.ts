import { connectMongo } from "../mongo";
import { MetaAdPlan, type MetaAdPlanAttrs } from "../models";
import type { CtaType } from "../../creative/concepts";
import { toSetUnset } from "../update";

// ─────────────────────────────────────────────────────────────────────────────
// The ad a merchant wrote. `workspaceId` first on every function (D9), every
// read `{ …, workspaceId }` (invariant 3).
//
// THIS REPOSITORY DOES NOT VALIDATE. `lib/meta-ads/ad-creative.ts` runs before
// anything reaches here, and a repository that quietly rewrote a merchant's
// copy would make the warnings it was shown a lie — the rule `setMetaCreative`
// has carried since Step 6c, kept when the fields moved.
// ─────────────────────────────────────────────────────────────────────────────

export interface MetaAdCreativeWrite {
  primaryText: string;
  headline: string;
  description: string;
  callToAction: CtaType;
}

export async function findMetaAdPlan(
  workspaceId: string,
  metaPipelineId: string,
): Promise<MetaAdPlanAttrs | null> {
  await connectMongo();
  return MetaAdPlan.findOne({ workspaceId, metaPipelineId }).lean<MetaAdPlanAttrs>();
}

/**
 * Write the ad's creative, creating the ad on first save.
 *
 * An upsert on `{workspaceId, metaPipelineId}` — the key the unique index
 * covers, so two concurrent saves are serialised by the DATABASE into one row.
 *
 * **It writes only the creative fields.** `name` and `adSetPlanId` are the ad's
 * own settings and have their own writer, so selecting an AI variant cannot
 * clear the label a merchant gave the ad — which is exactly what a whole-row
 * replace here would do, silently, on a path nobody would think to check.
 */
export async function setMetaAdCreative(
  workspaceId: string,
  metaPipelineId: string,
  creative: MetaAdCreativeWrite,
): Promise<MetaAdPlanAttrs> {
  await connectMongo();
  const now = new Date();
  const doc = await MetaAdPlan.findOneAndUpdate(
    { workspaceId, metaPipelineId },
    {
      $set: { ...creative, updatedAt: now },
      $setOnInsert: { workspaceId, metaPipelineId, createdAt: now },
    },
    { new: true, upsert: true },
  ).lean<MetaAdPlanAttrs>();
  return doc as MetaAdPlanAttrs;
}

export interface MetaAdCarouselCreativeWrite {
  primaryText: string;
  /** ONE ENTRY PER EXISTING CARD, in the ad's own order. See the note below. */
  cards: { shopifyProductRef: string; headline: string; description: string; imageUrl: string | null }[];
}

/**
 * Write a carousel's shared primary text AND every card's headline/description
 * in ONE atomic update.
 *
 * ── WHY THIS IS NOT `setMetaAdCreative` PLUS A SECOND CALL ──
 *
 * "Use this" on a carousel suggestion has to change two things that are read
 * together everywhere else in the app — the shared text and the per-card
 * copy — and a crash between two separate writes would leave the ad reading
 * a NEW primary text above the OLD cards (or the reverse), which is a state
 * nobody chose. One `findOneAndUpdate` makes that impossible.
 *
 * ── IT NEVER TOUCHES PRODUCT SELECTION, ORDER, OR THE CHOSEN PICTURE ──
 *
 * The caller passes the FULL card list, already re-ordered to match what is
 * stored (never the model's order) and carrying each card's existing
 * `shopifyProductRef` and `imageUrl` untouched — this function only accepts
 * what a validated suggestion may change. `headline` is Meta's own field name
 * clash aside, per-card `description` is genuinely a merchant's own words for
 * that card, so it is the ONLY other field a caller may vary here.
 *
 * Same door as `setMetaAdCreative`: an upsert on the unique
 * `{workspaceId, metaPipelineId}` key, so two concurrent applications are
 * serialised by the database rather than racing in application code.
 */
export async function setMetaAdCarouselCreative(
  workspaceId: string,
  metaPipelineId: string,
  input: MetaAdCarouselCreativeWrite,
): Promise<MetaAdPlanAttrs> {
  await connectMongo();
  const now = new Date();
  const doc = await MetaAdPlan.findOneAndUpdate(
    { workspaceId, metaPipelineId },
    {
      $set: { primaryText: input.primaryText, cards: input.cards, updatedAt: now },
      $setOnInsert: { workspaceId, metaPipelineId, createdAt: now },
    },
    { new: true, upsert: true },
  ).lean<MetaAdPlanAttrs>();
  return doc as MetaAdPlanAttrs;
}

/**
 * The ad's own settings: its label and the ad set it belongs to.
 *
 * Separate from the creative writer above so the two cannot clobber each other.
 * `adSetPlanId` is resolved by the caller from the ad set row when one exists;
 * `null` clears it, which `toSetUnset` turns into `$unset` rather than a
 * `$set: undefined` Mongo silently drops.
 */
export async function setMetaAdSettings(
  workspaceId: string,
  metaPipelineId: string,
  settings: {
    name?: string | null;
    adSetPlanId?: string | null;
    // WHAT THE AD IS ADVERTISING (Phase 3). Written through the SAME function
    // the name and the ad-set link go through — not a second writer, so an ad's
    // settings have one door however they are edited.
    /**
     * THE COPY ANGLE AND THE CREATIVE CONCEPT.
     *
     * Written through the SETTINGS writer, not the creative one, and that is
     * deliberate: they are the merchant's standing instruction for this ad, so
     * applying an AI variant — which goes through `setMetaAdCreative` — must not
     * clear them, exactly as it must not clear the ad's name.
     *
     * OPTIONAL, so a client that omits them leaves the stored values alone.
     */
    copyAngle?: string | null;
    concept?: string | null;
    subjectKind?: string;
    shopifyProductRef?: string | null;
    subjectLabel?: string | null;
    // THE AD'S FORMAT AND ITS CARDS. Written through this same door for the
    // reason the subject is: an ad's settings have ONE writer however they are
    // edited, so nothing can clear the label while setting the format.
    //
    // OPTIONAL, so a client that only edits the copy leaves the stored format
    // alone rather than resetting it to single-image.
    format?: string;
    cards?:
      | {
          shopifyProductRef: string;
          headline: string;
          description: string;
          imageUrl: string | null;
        }[]
      | null;
  },
): Promise<MetaAdPlanAttrs> {
  await connectMongo();
  const now = new Date();
  const update = toSetUnset({ ...settings, updatedAt: now });
  const doc = await MetaAdPlan.findOneAndUpdate(
    { workspaceId, metaPipelineId },
    { ...update, $setOnInsert: { workspaceId, metaPipelineId, createdAt: now } },
    { new: true, upsert: true },
  ).lean<MetaAdPlanAttrs>();
  return doc as MetaAdPlanAttrs;
}

// ── the cascades ────────────────────────────────────────────────────────────

export async function deleteMetaAdPlanForPipeline(
  workspaceId: string,
  metaPipelineId: string,
): Promise<number> {
  await connectMongo();
  const result = await MetaAdPlan.deleteMany({ workspaceId, metaPipelineId });
  return result.deletedCount ?? 0;
}

export async function deleteMetaAdPlansForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await MetaAdPlan.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}

// ── the policy review (Step 6h) ─────────────────────────────────────────────

export interface MetaPolicyWrite {
  status: string;
  summary: string;
  findings: {
    field: string;
    code: string;
    severity: "block" | "warn";
    phrase: string;
    message: string;
    suggestion?: string;
    replacement?: string | null;
  }[];
  /** The fingerprint of the text the REVIEWER saw — see the model's own note. */
  reviewFingerprint: string;
  checkedAt: Date;
}

/**
 * Store a verdict.
 *
 * **IT DOES NOT UPSERT, and that is the guarantee.** A verdict must never be
 * able to create an ad row: a row holding a review and no creative would read
 * as "this ad was checked" about text that does not exist. The review route
 * therefore refuses before it spends when there is no ad to review, and this
 * returns null if the row vanished in between.
 *
 * `policyAttempts` is `$inc`-ed rather than read-modify-written, so two reviews
 * racing each other cannot both write "attempt 1".
 */
export async function saveMetaAdPolicy(
  workspaceId: string,
  metaPipelineId: string,
  review: MetaPolicyWrite,
): Promise<MetaAdPlanAttrs | null> {
  await connectMongo();
  return MetaAdPlan.findOneAndUpdate(
    { workspaceId, metaPipelineId },
    {
      $set: {
        policyStatus: review.status,
        policySummary: review.summary,
        policyFindings: review.findings,
        policyCheckedAt: review.checkedAt,
        reviewFingerprint: review.reviewFingerprint,
        updatedAt: new Date(),
      },
      $inc: { policyAttempts: 1 },
    },
    { new: true },
  ).lean<MetaAdPlanAttrs>();
}
