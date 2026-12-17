// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad/route.ts` (Phase 8).
// Changed only where the conversion forces it:
//   · S3: `currentUserId()` + `assertWorkspaceAccess(userId, id)` (the SaaS `authorize` helper)
//     become `requireWorkspace(request)` as the first statement of each handler; the workspace
//     is the session's, and `id` is that workspace's own `_id` rather than a URL segment.
//   · S8: the fallback link is `storeWebsiteUrl(workspace)` (the shop's primary domain) instead
//     of the editable `workspace.websiteUrl`.
// Validation, refusals, repos, statuses and messages are the SaaS's unchanged.
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import {
  findMetaPipeline,
  setMetaCreative,
  advanceMetaPipelineStage,
} from "@/lib/db/repo/meta-pipelines";
import { findMetaAdPlan, setMetaAdSettings } from "@/lib/db/repo/meta-ad-plans";
import { findMetaAdSetPlan } from "@/lib/db/repo/meta-ad-set-plans";
import { findSelectedCreativeAsset } from "@/lib/db/repo/creative";
import { findMetaCampaignForPipeline } from "@/lib/db/repo/meta-campaigns";
import { metaBuildLock } from "@/lib/db/cascade";
import {
  CTA_VALUES,
  CTA_OPTIONS,
  CREATIVE_STYLE_VALUES,
  CREATIVE_CONCEPT_VALUES,
} from "@/lib/creative/concepts";
import {
  AD_SUBJECT_KIND_VALUES,
  validateSubject,
  subjectForSave,
  subjectFromRow,
} from "@/lib/shopify/ad-subject";
import {
  findShopifyProductForWorkspace,
  listShopifyProducts,
} from "@/lib/db/repo/shopify-products";
import { findShopifyConnection } from "@/lib/db/repo/shopify-connections";
import type { AdView } from "@/components/campaigns/ad/AdWorkspace";
import { META_AD_FORMAT_VALUES } from "@/lib/domain/vocabulary";
import {
  adFormatFromRow,
  resolveCards,
  validateAdFormat,
  type AdCard as AdCardWrite,
} from "@/lib/meta-ads/ad-format";
import {
  adPlanFromRow,
  adReviewFromRow,
  describeAd,
  describeReview,
  isSendableAd,
  validateAd,
} from "@/lib/meta-ads/ad-plan";
import { SINGLE_IMAGE_ONLY, suggestedAspectRatio } from "@/lib/meta-ads/ad-media";
import { adSetPlanFromRow } from "@/lib/meta-ads/ad-set-plan";

// ─────────────────────────────────────────────────────────────────────────────
// ONE AD: read it, or replace it.
//
// The third level of `Campaign → Ad Set → Ad`, and the last this project
// models. The Ad Creative is not a separate resource: Meta keeps one, and the
// launch creates one (D45's step 3), but it is built entirely from these fields
// plus the workspace's Page — so a second route would be a second name for the
// same PUT.
//
// ── GET NEVER SPENDS ──
//
// The ad row, the ad set row, the selected image row and four pure functions.
// No Graph call, no model call (§3.6.5).
//
// ── THE IMAGE IS READ, NOT STORED HERE ──
//
// It lives on `creative_assets`, selected per campaign by Step 6d's own route,
// and this ad READS the selected one. One place, so the image on screen and the
// `image_hash` the launch sends cannot disagree — the same reason the ad set's
// budget stayed on the campaign in Step 6f.
//
// ── THE CREATIVE GOES THROUGH `setMetaCreative`, WHICH IS THE POINT ──
//
// Not a second writer: the SAME function "use this AI variant" calls (D59). One
// implementation, so the text on the ad is always the text that will be sent,
// whether a merchant typed it or picked it.
//
// ── A LAUNCHED AD REFUSES THE EDIT ──
//
// Phase 1 and 2's reason, one level further down: this ad EXISTS on the
// merchant's Meta account, and changing the stored copy would only make this
// app's record disagree with what is running (§3.5.2). D53 defers the update
// path for both platforms, so nothing here could push the change.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string }> };

const putSchema = z.object({
  /** The merchant's own label. Meta gets a deterministic name, not this. */
  name: z.string().trim().max(120).nullable(),
  primaryText: z.string().max(5000),
  headline: z.string().max(1000),
  description: z.string().max(1000),
  callToAction: z.enum(CTA_VALUES),
  // THE TWO CREATIVE INPUTS. Optional so a client that only edits the copy
  // leaves them alone; nullable so "no angle" stays a choice a merchant can make.
  copyAngle: z.enum(CREATIVE_STYLE_VALUES).nullable().optional(),
  concept: z.enum(CREATIVE_CONCEPT_VALUES).nullable().optional(),
  // WHAT THE AD IS ADVERTISING (Phase 3). OPTIONAL, so a client that predates
  // it — or one that only edits the copy — leaves the stored subject alone
  // rather than clearing it.
  subjectKind: z.enum(AD_SUBJECT_KIND_VALUES).optional(),
  shopifyProductRef: z.string().trim().min(1).max(200).nullable().optional(),
  subjectLabel: z.string().trim().max(200).nullable().optional(),
  // THE FORMAT AND ITS CARDS. Both OPTIONAL for the same reason the subject is:
  // a client that only edits the copy must leave a stored carousel alone rather
  // than silently turning it back into a single-image ad.
  //
  // The lengths are bounded HERE as well as by `validateAdFormat` below — this
  // is the outer boundary and it refuses absurd input before anything is
  // resolved; the validator produces the sentence a merchant reads.
  format: z.enum(META_AD_FORMAT_VALUES).optional(),
  cards: z
    .array(
      z.object({
        shopifyProductRef: z.string().trim().min(1).max(200),
        headline: z.string().max(500),
        description: z.string().max(500),
        // WHICH OF THE PRODUCT'S PHOTOS THIS CARD SHOWS. It was missing, and a
        // zod object STRIPS what it does not declare — so the editor sent the
        // merchant's chosen photo on every save and the route silently dropped
        // it, resetting every card to the product's first image. The URL is
        // still only stored after `validateAdFormat` has checked it is one of
        // THAT product's own images; this makes it reach the check at all.
        imageUrl: z.string().trim().max(2000).nullable().optional(),
      }),
    )
    .max(50)
    .optional(),
});

async function authorize(request: Request, params: Ctx["params"]) {
  // THE SESSION FIRST (S3): the verified Shopify session token names the shop, and the
  // shop names the workspace. Nothing from the URL or the body is consulted for it.
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return { error: auth };
  const workspaceId = auth.workspace._id;
  const { metaPipelineId } = await params;

  // `{ _id, workspaceId }` — tenancy invariant 3. Another workspace's id reads
  // as missing rather than forbidden, so this cannot probe what exists.
  const pipeline = await findMetaPipeline(workspaceId, metaPipelineId);
  if (!pipeline) {
    return {
      error: NextResponse.json({ error: "This Meta campaign was not found." }, { status: 404 }),
    };
  }
  return { userId: auth.session.staffUserId, workspace: auth.workspace, pipeline, metaPipelineId };
}

/**
 * Everything the Ad screen needs, from stored state and pure functions only.
 *
 * `workspaceWebsiteUrl` stands in for the campaign's landing page when it has
 * none, exactly as the launch does — so the link the validation judges is the
 * link that would actually be sent.
 */
type Pipeline = NonNullable<Awaited<ReturnType<typeof findMetaPipeline>>>;

// TYPE-ONLY, so nothing of the component reaches this route's bundle — it
// erases at compile. It is imported so the response is CHECKED against the view
// the editor actually reads: the client REPLACES its whole view with this
// object, and a field omitted here is `undefined` there, not stale. That is how
// `view.subject.shopifyConnected` came to throw on a 200.
async function present(
  workspaceId: string,
  pipeline: Pipeline,
  fallbackUrl: string,
): Promise<AdView & { cardProblems: ReturnType<typeof validateAdFormat>; review: unknown }> {
  const [row, adSetRow, asset, launchedCampaign] = await Promise.all([
    findMetaAdPlan(workspaceId, pipeline._id),
    findMetaAdSetPlan(workspaceId, pipeline._id),
    findSelectedCreativeAsset(workspaceId, pipeline._id),
    findMetaCampaignForPipeline(workspaceId, pipeline._id),
  ]);

  // The campaign's legacy fields are the FALLBACK for a build written before
  // the Ad had its own row. They are never written again.
  const plan = adPlanFromRow(row, pipeline);
  const adSet = adSetPlanFromRow(adSetRow, pipeline.locationCode);
  const linkUrl = pipeline.landingPageUrl ?? fallbackUrl;

  // THE CARDS' PRODUCTS, READ WORKSPACE-SCOPED. Each card names a product by
  // OUR id; the title, image and link are whatever that row holds, and a card
  // whose product is gone resolves to nulls rather than to a fabricated link.
  const format = adFormatFromRow(row);
  const cardProducts = (
    await Promise.all(
      [...new Set(format.cards.map((card) => card.shopifyProductRef))].map((ref) =>
        findShopifyProductForWorkspace(workspaceId, ref),
      ),
    )
  ).filter((product): product is NonNullable<typeof product> => product !== null);
  const resolvedCards = resolveCards(format.cards, cardProducts);
  // id → that product's own image URLs: what a card may point at, and what it
  // may show. One read answers both.
  const catalogue = new Map(
    cardProducts.map((product) => [product._id, product.images.map((image) => image.url)]),
  );

  // ── WHAT THE EDITOR NEEDS AND THIS RESPONSE WAS NOT SENDING ─────────────
  //
  // The client REPLACES its whole view with this object after a save, so a
  // field the page passes and this omits is not stale — it is UNDEFINED, and
  // the next render reads through it and dies. `view.subject.shopifyConnected`
  // did exactly that: the PUT answered 200 and the screen went to the error
  // boundary.
  //
  // These are the same two reads the page performs, so one shape comes back
  // from both doors.
  const subject = subjectFromRow(row);
  const shopifyConnection = await findShopifyConnection(workspaceId);
  const subjectProduct = subject.shopifyProductRef
    ? await findShopifyProductForWorkspace(workspaceId, subject.shopifyProductRef)
    : null;
  const cardCandidates = await listShopifyProducts(workspaceId, {
    availableOnly: true,
    limit: 200,
  });

  const verdict = validateAd({
    plan,
    linkUrl,
    media: asset
      ? {
          status: asset.status,
          aspectRatio: asset.aspectRatio ?? null,
          width: asset.width ?? null,
          height: asset.height ?? null,
          contentType: asset.contentType ?? null,
          byteSize: asset.byteSize ?? null,
          metaImageHash: asset.metaImageHash ?? null,
        }
      : null,
    placements: adSet.placements,
    format: format.format,
  });

  return {
    /** False until the merchant has saved once — the screen says so. */
    saved: row !== null,
    ad: {
      name: plan.name,
      primaryText: plan.primaryText,
      headline: plan.headline,
      description: plan.description,
      callToAction: plan.callToAction,
      copyAngle: plan.copyAngle,
      concept: plan.concept,
    },
    subject: {
      kind: subject.kind,
      productRef: subject.shopifyProductRef,
      label: subject.label ?? "",
      product: subjectProduct
        ? {
            id: subjectProduct._id,
            title: subjectProduct.title,
            priceMinMicros: subjectProduct.priceMinMicros ?? null,
            priceMaxMicros: subjectProduct.priceMaxMicros ?? null,
            currencyCode: subjectProduct.currencyCode ?? null,
            imageUrl: subjectProduct.images[0]?.url ?? null,
            status: subjectProduct.status ?? null,
            availableForAds: subjectProduct.availableForAds,
          }
        : null,
      shopifyConnected: shopifyConnection?.accessTokenEnc != null,
    },
    /** The ad set this ad runs in. Null until the ad set has been saved. */
    adSet: adSetRow
      ? { id: adSetRow._id, placements: adSet.placements, summaryReady: true }
      : null,
    image: asset
      ? {
          id: asset._id,
          status: asset.status,
          aspectRatio: asset.aspectRatio ?? null,
          width: asset.width ?? null,
          height: asset.height ?? null,
          uploaded: Boolean(asset.metaImageHash),
        }
      : null,
    /** What to generate at, given where this ad will be shown. */
    suggestedAspectRatio: suggestedAspectRatio(adSet.placements),
    /** Dynamic Creative is not modelled — see `ad-media.ts`. */
    formatNote: SINGLE_IMAGE_ONLY,

    // ── THE FORMAT, WITH EVERY CARD RESOLVED AGAINST THE CATALOGUE ────────
    //
    // The image and the LINK come off the product row on every read, so a card
    // can never show a link this app invented, and a product that has left the
    // catalogue says so (`resolved: false`) instead of rendering a dead card.
    format: format.format,
    cards: resolvedCards,
    cardCandidates: cardCandidates.map((product) => ({
      id: product._id,
      title: product.title,
      imageUrl: product.images[0]?.url ?? null,
      productUrl: product.productUrl ?? null,
      availableForAds: product.availableForAds,
    })),
    cardProblems: validateAdFormat(format, catalogue),
    linkUrl,
    ctaOptions: CTA_OPTIONS,
    launched: Boolean(launchedCampaign) || pipeline.stage === "launched",
    // ── the policy review (Step 6h) ────────────────────────────────────
    //
    // Read, never run. A GET that reviewed would spend on a page load, and it
    // would mean the act of LOOKING at an ad produced a verdict about it.
    review: (() => {
      const view = adReviewFromRow(row);
      return {
        ...view,
        checkedAt: view.checkedAt ? view.checkedAt.toISOString() : null,
        ...describeReview(view),
      };
    })(),
    summary: describeAd(plan, verdict),
    problems: verdict.problems,
    warnings: verdict.warnings,
    willSendImage: verdict.willSendImage,
    complete: verdict.complete,
    sendable: isSendableAd(verdict),
  };
}

export async function GET(request: Request, { params }: Ctx) {
  const authorized = await authorize(request, params);
  if ("error" in authorized) return authorized.error;

  const workspace = authorized.workspace;
  const id = workspace._id;
  return NextResponse.json(
    await present(id, authorized.pipeline, storeWebsiteUrl(workspace)),
  );
}

export async function PUT(request: Request, { params }: Ctx) {
  const authorized = await authorize(request, params);
  if ("error" in authorized) return authorized.error;
  const metaPipelineId = authorized.metaPipelineId;
  const workspace = authorized.workspace;
  const id = workspace._id;

  if ((await metaBuildLock(id, metaPipelineId, authorized.pipeline.stage)) === "locked") {
    return NextResponse.json(
      {
        error:
          "This ad has already been created on Meta. Editing it here would not change " +
          "what Meta is running, so AutoAds AI refuses it rather than letting the two " +
          "disagree. Change it in Meta Ads Manager.",
      },
      { status: 409 },
    );
  }

  const parsed = putSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Those ad details are not valid." },
      { status: 400 },
    );
  }
  const input = parsed.data;

  // ── THE CREATIVE IS SAVED EVEN WHEN IT IS NOT YET SENDABLE ──────────────
  //
  // A draft is allowed to be half-written; the LAUNCH is the gate, and it runs
  // `validateCreative` again before anything is created. Refusing the save
  // would mean a merchant who wrote two of three fields loses both on a reload.
  // The verdict comes back with the row so the screen can say what is missing.
  //
  // NOTHING IS TRUNCATED (D49). An over-long field is a stated problem in the
  // response, never a silently clipped value in the database.
  await setMetaCreative(id, metaPipelineId, {
    primaryText: input.primaryText,
    headline: input.headline,
    description: input.description,
    callToAction: input.callToAction,
  });

  // The ad's own settings, written separately so selecting an AI variant can
  // never clear the label — see the repository's note.
  //
  // `adSetPlanId` is resolved from the ad set row whenever one exists, so the
  // `Ad → Ad Set` link fills itself in as soon as that step is saved. The
  // LAUNCH does not read it: Meta's ad is attached by the real `adset_id` the
  // executor holds, so a stale link here can never mis-attach an ad.
  const adSetRow = await findMetaAdSetPlan(id, metaPipelineId);

  // What the ad's format is BEFORE this save, so a body that names only one of
  // `format` / `cards` is merged against what is stored rather than resetting
  // the other half.
  const storedFormat = adFormatFromRow(await findMetaAdPlan(id, metaPipelineId));

  // ── THE FORMAT, ENFORCED ON THE SERVER TOO ──────────────────────────────
  //
  // The editor runs the SAME `validateAdFormat`, so what it refuses and what
  // this refuses cannot drift — but the client's copy is a convenience and this
  // one is the rule. Every product reference is turned into a row by a
  // WORKSPACE-SCOPED read before it is accepted: a card names a product by id,
  // and a document id is never an authorization check (invariant 3).
  let formatSettings: { format?: string; cards?: AdCardWrite[] | null } = {};
  // THE CARDS THIS SAVE ESTABLISHED, for the subject below to be derived from.
  // Only set when the body actually carried a format or cards: a copy-only save
  // must leave the stored subject alone, exactly as it leaves the format alone.
  let cardsForSubject: readonly { shopifyProductRef: string }[] = [];
  if (input.format !== undefined || input.cards !== undefined) {
    const plan = adFormatFromRow({
      format: input.format ?? storedFormat.format,
      cards: input.cards ?? storedFormat.cards,
    });

    // EVERY CARD'S PRODUCT IS TURNED INTO A ROW before it is accepted — a card
    // names a product by id, and a document id is never an authorization check
    // (invariant 3). The same read supplies the images a card may show, so a
    // picture from another product cannot be stored either.
    const refs = [...new Set(plan.cards.map((card) => card.shopifyProductRef))];
    const rows = (
      await Promise.all(refs.map((ref) => findShopifyProductForWorkspace(id, ref)))
    ).filter((row): row is NonNullable<typeof row> => row !== null);
    const known = new Map(
      rows.map((row) => [row._id, row.images.map((image) => image.url)] as const),
    );

    const problems = validateAdFormat(plan, known);
    if (problems.length > 0) {
      return NextResponse.json(
        {
          error: problems[0].message,
          field: problems[0].field,
          cardIndex: problems[0].index,
          problems,
        },
        { status: 400 },
      );
    }

    formatSettings = {
      format: plan.format,
      cards: plan.cards.length > 0 ? plan.cards : null,
    };
    cardsForSubject = plan.cards;
  }

  // ── what the ad is advertising ───────────────────────────────────────────
  //
  // RESOLVED AFTER THE CARDS, AND FROM THEM. The products a merchant selected
  // ARE the ad, so `subjectForSave` takes the first card as the subject — see
  // that function for the save this ordering fixes. When there are no cards the
  // body's own subject stands, which is the service and custom-product path.
  //
  // OMITTED MEANS UNCHANGED. A client that only edits the copy — or one built
  // before this field existed — leaves the stored subject alone rather than
  // clearing it, which is what keeps every pre-phase-3 ad working untouched.
  let subjectSettings: {
    subjectKind?: string;
    shopifyProductRef?: string | null;
    subjectLabel?: string | null;
  } = {};

  if (input.subjectKind !== undefined || cardsForSubject.length > 0) {
    const subject = subjectForSave(
      {
        // IGNORED WHEN THERE ARE CARDS — they are the subject. With no cards
        // this block only runs when the body named a kind, so the fallback is
        // unreachable rather than a default anybody relies on.
        subjectKind: input.subjectKind ?? "unspecified",
        shopifyProductRef: input.shopifyProductRef ?? null,
        subjectLabel: input.subjectLabel ?? null,
      },
      cardsForSubject,
    );

    const problems = validateSubject(subject);
    if (problems.length > 0) {
      return NextResponse.json(
        { error: problems[0].message, field: problems[0].field },
        { status: 400 },
      );
    }

    // THE PRODUCT MUST BE THIS WORKSPACE'S. The reference comes from a request,
    // so it is checked against a workspace-scoped read rather than trusted —
    // a document id is never an authorization check (invariant 3). A reference
    // taken from a card has already passed exactly this check above, and is
    // re-checked here rather than trusted across the two blocks.
    if (subject.shopifyProductRef) {
      const product = await findShopifyProductForWorkspace(id, subject.shopifyProductRef);
      if (!product) {
        return NextResponse.json(
          {
            error:
              "That product is not in this business's catalogue. Sync your store and " +
              "choose again.",
            field: "shopifyProductRef",
          },
          { status: 400 },
        );
      }
    }

    subjectSettings = {
      subjectKind: subject.kind,
      shopifyProductRef: subject.shopifyProductRef,
      subjectLabel: subject.label,
    };
  }

  await setMetaAdSettings(id, metaPipelineId, {
    name: input.name,
    // Omitted leaves the stored value; an explicit null clears it.
    ...(input.copyAngle !== undefined ? { copyAngle: input.copyAngle } : {}),
    ...(input.concept !== undefined ? { concept: input.concept } : {}),
    adSetPlanId: adSetRow?._id ?? null,
    ...subjectSettings,
    ...formatSettings,
  });

  const view = await present(id, authorized.pipeline, storeWebsiteUrl(workspace));

  // FORWARD ONLY, and only once the ad is actually written. The stage machine
  // refuses to move backwards on its own (`advanceMetaPipelineStage`), so a
  // save that arrives after a launch cannot drag the campaign back to
  // `creative_ready` — but asking at all only makes sense once there is
  // creative to be ready.
  if (view.complete) {
    await advanceMetaPipelineStage(id, metaPipelineId, "creative_ready");
  }

  return NextResponse.json(view);
}
