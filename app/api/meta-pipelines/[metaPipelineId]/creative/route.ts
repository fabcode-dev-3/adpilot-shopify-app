// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/creative/route.ts` (Phase 8).
// Changed only where the conversion forces it:
//   · S3/S6: `currentUserId()` + `assertWorkspaceAccess(userId, id)` become
//     `requireWorkspace(request)` as the first statement; the workspace is the session's, `id` is
//     its own `_id` (never a URL segment) and the actor id is the Shopify staff `sub`.
// Validation, refusals, repos, statuses and messages are the SaaS's unchanged.
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import {
  findMetaPipeline,
  setMetaCreative,
  advanceMetaPipelineStage,
} from "@/lib/db/repo/meta-pipelines";
import {
  validateCreative,
  describeCreativeProblem,
  type CreativeInput,
} from "@/lib/meta-ads/ad-creative";
import { CTA_VALUES } from "@/lib/creative/concepts";
import { findMetaAdPlan } from "@/lib/db/repo/meta-ad-plans";
import { adPlanFromRow, isAdWritten } from "@/lib/meta-ads/ad-plan";
import { serializeDoc } from "@/lib/db/serialize";

type Ctx = { params: Promise<{ metaPipelineId: string }> };

const putSchema = z.object({
  primaryText: z.string().max(5_000),
  headline: z.string().max(1_000),
  description: z.string().max(1_000),
  callToAction: z.enum(CTA_VALUES),
});

/**
 * The ad's creative text: read it, or replace it.
 *
 * MERCHANT-AUTHORED AT THIS STEP. AI generation is Step 6d; the call-to-action
 * vocabulary comes from `lib/creative/concepts.ts` (D10), which is the one
 * creative vocabulary shared with the Google side.
 *
 * REFUSED, NOT TRUNCATED — the same rule `lib/copy/rsa.ts` follows for RSA
 * copy. But the refusals are LIGHTER here on purpose: Meta's published lengths
 * are rendering guidance, not API validation, so exceeding them produces a
 * WARNING that says the copy will be clipped in the feed, never a refusal. The
 * reasoning is in lib/meta-ads/ad-creative.ts — inventing an enforcement Meta
 * does not perform would refuse copy Meta would have accepted.
 */
export async function GET(request: Request, { params }: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const { metaPipelineId } = await params;

  {
    const workspace = auth.workspace;
    const pipeline = await findMetaPipeline(workspace._id, metaPipelineId);
    if (!pipeline) {
      return NextResponse.json({ error: "This Meta ad build was not found." }, { status: 404 });
    }

    // STEP 6g: THE CREATIVE LIVES ON THE AD ROW NOW. Read through the adapter
    // so this route and the Ad screen return the same text — the campaign's own
    // fields are the frozen fallback for a build written before that move, and
    // are never written again.
    const adRow = await findMetaAdPlan(workspace._id, metaPipelineId);
    const ad = adPlanFromRow(adRow, pipeline);

    if (!isAdWritten(ad)) {
      return NextResponse.json({
        pipeline: serializeDoc(pipeline),
        creative: null,
        sendable: false,
        problems: [],
        warnings: [],
      });
    }

    const creative: CreativeInput = {
      primaryText: ad.primaryText,
      headline: ad.headline,
      description: ad.description,
      callToAction: ad.callToAction,
      // Presence-checked only; the launch re-validates the real URL (§3.7).
      linkUrl: pipeline.landingPageUrl ?? "https://placeholder.invalid",
    };
    const check = validateCreative(creative);

    return NextResponse.json({
      pipeline: serializeDoc(pipeline),
      creative: {
        primaryText: creative.primaryText,
        headline: creative.headline,
        description: creative.description,
        callToAction: creative.callToAction,
      },
      sendable: check.problems.length === 0,
      problems: check.problems.map(describeCreativeProblem),
      warnings: check.warnings.map((w) => w.message),
    });
  }
}

export async function PUT(request: Request, { params }: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const { metaPipelineId } = await params;

  {
    const workspace = auth.workspace;
    const pipeline = await findMetaPipeline(workspace._id, metaPipelineId);
    if (!pipeline) {
      return NextResponse.json({ error: "This Meta ad build was not found." }, { status: 404 });
    }

    const parsed = putSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Check the ad text and try again.", issues: parsed.error.issues },
        { status: 400 },
      );
    }

    const creative: CreativeInput = {
      ...parsed.data,
      linkUrl: pipeline.landingPageUrl ?? "https://placeholder.invalid",
    };
    const check = validateCreative(creative);

    if (check.problems.length > 0) {
      return NextResponse.json(
        {
          error: "Meta would refuse this ad text.",
          problems: check.problems.map(describeCreativeProblem),
        },
        { status: 400 },
      );
    }

    const updated = await setMetaCreative(workspace._id, metaPipelineId, parsed.data);
    await advanceMetaPipelineStage(workspace._id, metaPipelineId, "creative_ready");

    return NextResponse.json({
      // THE KEY IS NOW `ad`, because the row returned is the AD's and calling
      // it `pipeline` would be a name that stopped being true. `pipeline` is
      // kept alongside it for one release so an older client is not broken by
      // a field vanishing — both are the same row.
      ad: serializeDoc(updated),
      pipeline: serializeDoc(updated),
      sendable: true,
      // WARNINGS ARE RETURNED ON SUCCESS, not hidden. The copy was accepted and
      // the merchant is still told what will be clipped in the feed.
      warnings: check.warnings.map((w) => w.message),
    });
  }
}
