import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findPipeline, updatePipeline } from "@/lib/db/repo/pipelines";
import { findCampaignForPipeline } from "@/lib/db/repo/campaigns";
import { deletePipelineCascade } from "@/lib/db/cascade";
import { APP_STORE_VALUES, CAMPAIGN_OBJECTIVE_VALUES } from "@/lib/domain/vocabulary";
import { parseAppStoreInput } from "@/lib/google-ads/app-campaign";
import { assertPublicHttpUrl } from "@/lib/security/url";
import { requireGeoTarget } from "@/lib/google-ads/geo";
import { objectiveTypeMismatch } from "@/lib/google-ads/objectives";
import { parseYoutubeVideo } from "@/lib/google-ads/youtube-campaign";
import { serializeDoc } from "@/lib/db/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/route.ts` (Phase 7).
// Changes forced by S3 only: `authorize` takes the Request and resolves the workspace from the
// verified session (`requireWorkspace`, first, before the body is parsed) instead of a URL id
// checked with `assertWorkspaceAccess`; `params` no longer carries `id`. The build is still
// read as `{ _id, workspaceId }`. Every gate, refusal, status code and message is unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// ONE BUILD: edit it, or delete it.
//
// The campaign list had neither. A build could be created and opened, and that
// was all — a typo in the name, a budget set before the merchant knew their
// numbers, or a build made by mistake were all permanent.
//
// ── BOTH VERBS REFUSE A LIVE BUILD, AND FOR DIFFERENT REASONS ──
//
// DELETE, because the campaign exists on the merchant's Google Ads account and
// removing the local record would not stop it — it would remove the only thing
// that knows about it, leaving a campaign spending money with nothing pointing
// at it. The reference pauses the live campaign first and only then deletes;
// until this app does that, refusing is the honest answer.
//
// EDIT, because these fields were SENT. Changing `budgetDailyMicros` here after
// a launch would not change what Google is spending — it would only make this
// app's record disagree with the account, which is the failure §3.5.2 exists to
// prevent. The build page already locks its editors once launched; this is the
// same rule at the boundary rather than in the interface.
//
// ── AND BOTH ALLOW IT ONCE GOOGLE HAS CONFIRMED THE CAMPAIGN IS REMOVED ──
//
// Read the two paragraphs above against a campaign that no longer exists and
// each one dissolves. There is nothing spending to orphan, and there is no
// account record for ours to disagree with — removal is terminal in Google Ads,
// so the campaign is not coming back under any circumstances.
//
// What the settings now describe is the NEXT campaign: a relaunch builds its
// name, budget, objective, market and landing page from the pipeline as it
// stands at that moment (`assembleLaunchPlan`). So editing a removed build is
// not editing history — it is editing what goes out next, which is the only
// moment a merchant can change it.
//
// THE GATE IS `localStatus === "removed"` AND NOTHING ELSE. `unknown` — nobody
// has asked Google, or the read failed — keeps refusing both verbs, because
// unlocking a delete on an unverified read is how a live campaign loses the
// only record that addresses it. Same rule the relaunch itself is gated on.
// ─────────────────────────────────────────────────────────────────────────────

const patchSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    objective: z.enum(CAMPAIGN_OBJECTIVE_VALUES).optional(),
    budgetDailyMicros: z.number().int().positive().max(1_000_000_000_000).optional(),
    landingPageUrl: z.string().trim().max(2048).nullable().optional(),
    locationCode: z.number().int().positive().nullable().optional(),
    // Written by the budget check's "Apply Bid Cap", which passes back the
    // ceiling the verdict itself computed — never a figure chosen in the UI.
    bidCapMicros: z.number().int().positive().max(1_000_000_000_000).nullable().optional(),
    // The research settings grid on the keyword step. Every one is nullable:
    // clearing a target is a decision, and the budget check reads an absent
    // target as "no target", never as zero.
    targetCplMicros: z.number().int().positive().max(1_000_000_000_000).nullable().optional(),
    aovMicros: z.number().int().positive().max(1_000_000_000_000).nullable().optional(),
    targetRoas: z.number().positive().max(1_000).nullable().optional(),
    targetMarketName: z.string().trim().max(120).nullable().optional(),
    // Shopping: which feed inside the Merchant Center account. Letters, digits, _ and - only,
    // as Merchant Center itself allows; nullable because clearing it is a decision.
    feedLabel: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{1,20}$/, "A feed label is up to 20 letters, numbers, - or _.")
      .nullable()
      .optional(),
    /** Local store visits: the business name Google shows (25 characters max). */
    businessName: z.string().trim().min(1).max(25, "A business name is up to 25 characters.").nullable().optional(),
    /** YouTube: the video link, parsed to its id below. */
    youtubeInput: z.string().trim().max(500).optional(),
    /**
     * App promotion: the app, as an ID or store link, parsed below exactly as the
     * create route does. Editable on a DRAFT only — Google makes it immutable
     * once the campaign exists, and a launched build refuses every edit above.
     */
    appStore: z.enum(APP_STORE_VALUES).optional(),
    appInput: z.string().trim().max(500).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "Send at least one field to change.",
  });

async function authorize(
  request: Request,
  pipelineId: string,
): Promise<
  | { error: Response }
  | { id: string; pipeline: NonNullable<Awaited<ReturnType<typeof findPipeline>>> }
> {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return { error: auth };
  const id = auth.workspace._id;

  const pipeline = await findPipeline(id, pipelineId);
  if (!pipeline) {
    return {
      error: NextResponse.json(
        { error: "This campaign build was not found." },
        { status: 404 },
      ),
    };
  }
  return { id, pipeline };
}

type BuildState =
  /** Never launched. Both verbs are free. */
  | "draft"
  /** Launched, and as far as anyone knows it is still on the account. */
  | "live"
  /** Launched, and Google has CONFIRMED it is removed. Both verbs are free. */
  | "removed";

/**
 * Where this build stands, from stored state only.
 *
 * `removed` requires the campaign row to say so, and `Campaign.localStatus` is
 * written in exactly one place from a COMPLETED Google read (the reconcile
 * route). So it can never be reached by a failed read, a guess, or a stage.
 */
async function buildState(id: string, pipelineId: string, stage: string): Promise<BuildState> {
  const campaign = await findCampaignForPipeline(id, pipelineId);
  if (campaign) return campaign.localStatus === "removed" ? "removed" : "live";
  // No campaign row, but the stage claims one: a launch that is in flight or
  // whose record never landed. Treated as LIVE — the expensive direction to be
  // wrong in is the other one.
  return stage === "launched" || stage === "launch_pending" ? "live" : "draft";
}

export async function PATCH(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const { pipelineId } = await ctx.params;
  const authorized = await authorize(request, pipelineId);
  if ("error" in authorized) return authorized.error;
  const id = authorized.id;

  if ((await buildState(id, pipelineId, authorized.pipeline.stage)) === "live") {
    return NextResponse.json(
      {
        error:
          "This campaign has already been created on Google Ads. Editing these settings here " +
          "would not change what the platform is running, so AutoAds AI refuses it rather than " +
          "letting the two disagree. Change it in Google Ads.",
      },
      { status: 409 },
    );
  }

  const parsed = patchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Those campaign settings are not valid." },
      { status: 400 },
    );
  }

  // The objective must still fit the campaign type (App promotion ⇔ App).
  if (parsed.data.objective) {
    const mismatch = objectiveTypeMismatch(authorized.pipeline.campaignType, parsed.data.objective);
    if (mismatch) return NextResponse.json({ error: mismatch }, { status: 400 });
  }

  // The landing page is re-validated on every write, not only on creation.
  // "Before every persist" is why `assertPublicHttpUrl` is not only in the
  // fetcher — an edit is a persist.
  if (parsed.data.landingPageUrl) {
    try {
      assertPublicHttpUrl(parsed.data.landingPageUrl);
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "That landing page URL is not usable." },
        { status: 400 },
      );
    }
  }

  // A geo target we cannot name is one the merchant could not confirm in a
  // review summary, so it is refused here rather than at the mutate.
  if (parsed.data.locationCode != null) {
    try {
      requireGeoTarget(parsed.data.locationCode, "the campaign's target market");
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "That target market is not offered." },
        { status: 400 },
      );
    }
  }

  // The video link is parsed to its id; the id, never the raw link, is stored.
  const { youtubeInput, appStore, appInput, ...patch } = parsed.data;

  // The app is replaced only as a PAIR (store + id), parsed by the same rule the
  // create form uses, so an id can never be saved against the wrong store.
  let app: { appStore: "google_play" | "apple_app_store"; appId: string } | undefined;
  if (appStore !== undefined || appInput !== undefined) {
    if (authorized.pipeline.campaignType !== "app") {
      return NextResponse.json({ error: "Only an App promotion campaign has an app." }, { status: 400 });
    }
    const parsedApp = parseAppStoreInput(
      appInput ?? authorized.pipeline.appId ?? "",
      appStore ?? (authorized.pipeline.appStore as "google_play" | "apple_app_store" | null) ?? "google_play",
    );
    if (!parsedApp.ok) return NextResponse.json({ error: parsedApp.reason }, { status: 400 });
    app = { appStore: parsedApp.store, appId: parsedApp.appId };
  }
  let youtubeVideoId: string | undefined;
  if (youtubeInput !== undefined) {
    if (authorized.pipeline.campaignType !== "youtube") {
      return NextResponse.json({ error: "Only a YouTube campaign has a video." }, { status: 400 });
    }
    const parsedVideo = parseYoutubeVideo(youtubeInput);
    if (!parsedVideo.ok) return NextResponse.json({ error: parsedVideo.reason }, { status: 400 });
    youtubeVideoId = parsedVideo.videoId;
  }

  const updated = await updatePipeline(id, pipelineId, {
    ...patch,
    ...(youtubeVideoId ? { youtubeVideoId } : {}),
    ...(app ?? {}),
  });
  if (!updated) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  return NextResponse.json({ pipeline: serializeDoc(updated) });
}

export async function DELETE(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const { pipelineId } = await ctx.params;
  const authorized = await authorize(request, pipelineId);
  if ("error" in authorized) return authorized.error;
  const id = authorized.id;

  if ((await buildState(id, pipelineId, authorized.pipeline.stage)) === "live") {
    return NextResponse.json(
      {
        error:
          "This campaign has already been created on Google Ads, so deleting the build here " +
          "would leave it running with nothing pointing at it. Pause or remove it in Google " +
          "Ads first — then press Refresh status, and this build can be deleted.",
      },
      { status: 409 },
    );
  }

  // EVERY COUNT IS RETURNED. A delete that quietly left five hundred keyword
  // rows behind and reported success is the shape of the bug this cascade
  // exists to prevent, so the caller is told what went.
  const result = await deletePipelineCascade(id, pipelineId);
  return NextResponse.json({ deleted: true, removed: result.removed });
}
