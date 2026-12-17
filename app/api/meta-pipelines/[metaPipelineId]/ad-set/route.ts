import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { findMetaAdSetPlan, upsertMetaAdSetPlan } from "@/lib/db/repo/meta-ad-set-plans";
import { metaBuildLock } from "@/lib/db/cascade";
import {
  META_GENDER_VALUES,
  META_PLACEMENT_MODE_VALUES,
} from "@/lib/domain/vocabulary";
import {
  adSetPlanFromRow,
  describeAdSet,
  describeDelivery,
  isSendableAdSetPlan,
  validateAdSetPlan,
  type MetaAdSetPlanInput,
} from "@/lib/meta-ads/ad-set-plan";
import {
  isKnownDevicePlatform,
  isKnownPosition,
  isKnownPublisherPlatform,
  positionsFieldFor,
  type MetaPlacementSpec,
} from "@/lib/meta-ads/placements";
import { requireGeoTarget, countryCodeForGeoTarget } from "@/lib/google-ads/geo";

// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-set/route.ts`
// (Phase 8). Changes forced by S3 only: `authorize` takes the Request and resolves the
// workspace from the verified session (`requireWorkspace`, first, before the body is parsed)
// instead of `currentUserId()` + `assertWorkspaceAccess(userId, id)`; `params` no longer
// carries `id`. The plan is still read and written as `{ metaPipelineId, workspaceId }`.
// Validation, refusals, status codes and messages are unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// ONE AD SET: read it, or replace it.
//
// The second level of `Campaign → Ad Set → Ad`. Phase 1's route owns the
// campaign's name, objective, budget and market; this one owns who the ad is
// shown to, where it may appear and when it runs.
//
// ── GET NEVER SPENDS ──
//
// Everything it returns is either stored or PURE — the plan row, the campaign,
// `validateAdSetPlan`, `describeDelivery`. No Graph call, the same discipline
// every other list and detail route in this project follows (§3.6.5). In
// particular it does NOT ask Meta for a reach estimate: the reference does, and
// it is a metered read on a page load, which is the one thing a page load may
// never be.
//
// ── PUT IS A REPLACE, AND THE WHOLE AD SET IS THE UNIT ──
//
// The editor holds every field, so Save means "this is the ad set now". A
// partial merge would make "the merchant cleared every placement" and "the
// merchant did not mention placements" the same request, and exactly one of
// those two has to clear the field.
//
// ── THE VALIDATION IS THE SAME FUNCTION THE LAUNCH CALLS ──
//
// `validateAdSetPlan` is what this route refuses with, what the screen renders,
// and what `buildMetaLaunchPlan` runs before it sends anything. One
// implementation, so the sentence a merchant reads and the reason a launch
// stops cannot drift. A NOT-SENDABLE AD SET IS STILL SAVED, though — problems
// are returned with the row rather than refusing the write, because a draft is
// allowed to be half-finished and the launch is the gate. The two exceptions
// are values that could never become valid by adding something later: a market
// outside the offered list, and a placement value Meta does not publish. Those
// are refused at the boundary rather than stored.
//
// ── A LAUNCHED BUILD REFUSES THE EDIT ──
//
// Phase 1's reason, one level down: this ad set EXISTS on the merchant's Meta
// account, and changing the stored copy would only make this app's record
// disagree with what Meta is running (§3.5.2). D53 defers the update path for
// both platforms, so there is nothing here that could push the change.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string }> };

const placementSchema = z.object({
  mode: z.enum(META_PLACEMENT_MODE_VALUES),
  publisherPlatforms: z.array(z.string()).max(8).optional(),
  facebookPositions: z.array(z.string()).max(16).optional(),
  instagramPositions: z.array(z.string()).max(16).optional(),
  messengerPositions: z.array(z.string()).max(16).optional(),
  audienceNetworkPositions: z.array(z.string()).max(16).optional(),
  devicePlatforms: z.array(z.string()).max(4).optional(),
});

const putSchema = z.object({
  /** `geo_target_constant` ids from the shared picker. */
  locationCodes: z.array(z.number().int().positive()).max(25),
  ageMin: z.number().int().min(0).max(120),
  ageMax: z.number().int().min(0).max(120),
  genders: z.enum(META_GENDER_VALUES),
  advantageAudience: z.boolean(),
  placements: placementSchema,
  /** `YYYY-MM-DD` or a full ISO instant. `null` clears it. */
  startTime: z.string().trim().min(1).max(40).nullable(),
  endTime: z.string().trim().min(1).max(40).nullable(),
});

async function authorize(request: Request, metaPipelineId: string) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return { error: auth };
  const workspaceId = auth.workspace._id;
  const userId = auth.session.staffUserId;

  // `{ _id, workspaceId }` — tenancy invariant 3. Another workspace's id reads
  // as missing rather than as forbidden, so this route cannot be used to probe
  // which campaigns exist elsewhere.
  const pipeline = await findMetaPipeline(workspaceId, metaPipelineId);
  if (!pipeline) {
    return {
      error: NextResponse.json(
        { error: "This Meta campaign was not found." },
        { status: 404 },
      ),
    };
  }
  return { id: workspaceId, userId, pipeline };
}

/** The whole answer, built from stored state and pure functions only. */
function present(
  plan: MetaAdSetPlanInput,
  objective: string,
  saved: boolean,
  budgetDailyMicros: number,
) {
  const verdict = validateAdSetPlan(plan);
  return {
    /** False until the merchant has saved once — the screen says so. */
    saved,
    adSet: {
      locationCodes: plan.locationCodes,
      ageMin: plan.ageMin,
      ageMax: plan.ageMax,
      genders: plan.genders,
      advantageAudience: plan.advantageAudience,
      placements: plan.placements,
      startTime: plan.startTime ? plan.startTime.toISOString() : null,
      endTime: plan.endTime ? plan.endTime.toISOString() : null,
    },
    /** The ad set's budget lives on the campaign row — see `ad-set-plan.ts`. */
    budgetDailyMicros,
    delivery: describeDelivery(objective as never),
    summary: describeAdSet(plan, verdict.countryCodes),
    problems: verdict.problems,
    warnings: verdict.warnings,
    countryCodes: verdict.countryCodes,
    sendable: isSendableAdSetPlan(verdict),
  };
}

export async function GET(request: Request, { params }: Ctx) {
  const { metaPipelineId } = await params;
  const authorized = await authorize(request, metaPipelineId);
  if ("error" in authorized) return authorized.error;
  const { id } = authorized;

  const row = await findMetaAdSetPlan(id, metaPipelineId);
  const plan = adSetPlanFromRow(row, authorized.pipeline.locationCode);

  return NextResponse.json(
    present(
      plan,
      authorized.pipeline.objective,
      row !== null,
      authorized.pipeline.budgetDailyMicros,
    ),
  );
}

export async function PUT(request: Request, { params }: Ctx) {
  const { metaPipelineId } = await params;
  const authorized = await authorize(request, metaPipelineId);
  if ("error" in authorized) return authorized.error;
  const { id } = authorized;

  if ((await metaBuildLock(id, metaPipelineId, authorized.pipeline.stage)) === "locked") {
    return NextResponse.json(
      {
        error:
          "This ad set has already been created on Meta. Editing it here would not " +
          "change what Meta is running, so AutoAds AI refuses it rather than letting the " +
          "two disagree. Change it in Meta Ads Manager.",
      },
      { status: 409 },
    );
  }

  const parsed = putSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Those ad set settings are not valid." },
      { status: 400 },
    );
  }
  const input = parsed.data;

  // ── markets: refused at the boundary, never stored unmappable ───────────
  //
  // An unknown market cannot be fixed by the merchant filling in something
  // else, so it is a 400 rather than a stored problem. `requireGeoTarget` and
  // `countryCodeForGeoTarget` are the same two checks Phase 1's campaign route
  // runs on the campaign's own market.
  for (const code of input.locationCodes) {
    try {
      requireGeoTarget(code, "Meta");
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Choose a target market." },
        { status: 400 },
      );
    }
    if (countryCodeForGeoTarget(code) === null) {
      return NextResponse.json(
        {
          error:
            "This app cannot map one of those markets to a country Meta recognises. " +
            "Pick markets from the list.",
        },
        { status: 400 },
      );
    }
  }

  // ── placements: every value must be one Meta publishes ──────────────────
  //
  // Refused rather than dropped. Silently discarding an unrecognised position
  // would save an ad set narrower than the one on screen, and the merchant
  // would discover the difference from their Meta account.
  const placementError = checkPlacementVocabulary(input.placements);
  if (placementError) {
    return NextResponse.json({ error: placementError }, { status: 400 });
  }

  const startTime = parseInstant(input.startTime);
  const endTime = parseInstant(input.endTime);
  if (startTime === "invalid" || endTime === "invalid") {
    return NextResponse.json(
      { error: "That is not a date this app can read. Use the date picker." },
      { status: 400 },
    );
  }

  const placements: MetaPlacementSpec =
    input.placements.mode === "manual"
      ? {
          mode: "manual",
          publisherPlatforms: input.placements.publisherPlatforms,
          facebookPositions: input.placements.facebookPositions,
          instagramPositions: input.placements.instagramPositions,
          messengerPositions: input.placements.messengerPositions,
          audienceNetworkPositions: input.placements.audienceNetworkPositions,
          devicePlatforms: input.placements.devicePlatforms,
        }
      : // SWITCHING BACK TO AUTOMATIC DROPS THE POSITIONS, rather than keeping
        // them for a future switch. A stored position list that is not being
        // sent is a value a review summary would have to decide whether to
        // show, and every answer to that is misleading.
        { mode: "advantage" };

  const saved = await upsertMetaAdSetPlan(id, metaPipelineId, {
    locationCodes: input.locationCodes,
    ageMin: input.ageMin,
    ageMax: input.ageMax,
    genders: input.genders,
    advantageAudience: input.advantageAudience,
    placementMode: placements.mode,
    publisherPlatforms: placements.publisherPlatforms,
    facebookPositions: placements.facebookPositions,
    instagramPositions: placements.instagramPositions,
    messengerPositions: placements.messengerPositions,
    audienceNetworkPositions: placements.audienceNetworkPositions,
    devicePlatforms: placements.devicePlatforms,
    startTime,
    endTime,
  });

  // ── NO AUDIT ROW, AND THAT IS D30's RULE RATHER THAN AN OMISSION ────────
  //
  // §3.6.4 asks for authorization events, mutating PLATFORM operations, status
  // transitions and deletions. Saving an ad set draft is none of those: nothing
  // reaches Meta, nothing changes what is serving, and the campaign's own
  // create and delete are already recorded. A row per save would put an entry
  // in the one collection retained 24 months every time somebody dragged an age
  // slider — which is exactly the flooding D30 refuses, and it is why Phase 1's
  // campaign PATCH does not audit either. The LAUNCH is what writes the
  // 24-month change-log row saying what was sent.

  const plan = adSetPlanFromRow(saved, authorized.pipeline.locationCode);
  return NextResponse.json(
    present(plan, authorized.pipeline.objective, true, authorized.pipeline.budgetDailyMicros),
  );
}

/**
 * Every platform, position and device must be one this app knows Meta publishes.
 *
 * Returns the merchant-facing sentence, or null. The COHERENCE rules — a
 * position whose platform is not selected, a platform with no position — are
 * `validatePlacements`'s and are reported rather than refused, because a
 * half-built selection is a legitimate draft state.
 */
function checkPlacementVocabulary(placements: {
  mode: string;
  publisherPlatforms?: string[];
  facebookPositions?: string[];
  instagramPositions?: string[];
  messengerPositions?: string[];
  audienceNetworkPositions?: string[];
  devicePlatforms?: string[];
}): string | null {
  if (placements.mode !== "manual") return null;

  for (const platform of placements.publisherPlatforms ?? []) {
    if (!isKnownPublisherPlatform(platform)) {
      return `"${platform}" is not a Meta platform this app offers.`;
    }
  }
  for (const platform of ["facebook", "instagram", "messenger", "audience_network"]) {
    const field = positionsFieldFor(platform);
    if (!field) continue;
    const values = placements[field] ?? [];
    for (const position of values) {
      if (!isKnownPosition(platform, position)) {
        return `"${position}" is not a ${platform.replace("_", " ")} placement this app offers.`;
      }
    }
  }
  for (const device of placements.devicePlatforms ?? []) {
    if (!isKnownDevicePlatform(device)) {
      return `"${device}" is not a device this app offers.`;
    }
  }
  return null;
}

/**
 * A date string from the client, or nothing.
 *
 * `"invalid"` rather than a thrown error or a silent null: a date the app
 * cannot read must be refused, and `null` already means "the merchant cleared
 * this", which is a different answer.
 */
function parseInstant(value: string | null): Date | null | "invalid" {
  if (value === null) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? "invalid" : parsed;
}
