import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findPipeline } from "@/lib/db/repo/pipelines";
import { listKeywords, setKeywordAdGroups } from "@/lib/db/repo/campaign-build";
import { listAdGroupPlan, replaceAdGroupPlan } from "@/lib/db/repo/campaign-structure";
import { planAdGroups, AD_GROUP_NAME_MAX } from "@/lib/keywords/ad-group-plan";
import { validatePartition, normalizePartition } from "@/lib/google-ads/listing-groups";
import { LISTING_DIMENSION_VALUES } from "@/lib/domain/vocabulary";
import { assertPublicHttpUrl } from "@/lib/security/url";
import { serializeDocs } from "@/lib/db/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/ad-groups/route.ts` (Phase 7). Changes forced by S3/S6 only:
// the workspace comes from the verified Shopify session (`requireWorkspace(request)`, the first
// statement of every handler, before the body is parsed) instead of a URL `[id]` segment, so
// `params` carries only `pipelineId`. The workspace id is still named `id` below so every
// repository call, validation, refusal, status code and message is the SaaS's, unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// THE AD GROUP PLAN: what this launch will create, before it creates it.
//
// GET  — the plan as it stands, plus what the shared grouping rule WOULD produce
//        from the current keywords. Both, side by side, because a merchant who
//        has renamed a group needs to see that their names survived and a
//        merchant who has not needs to see what they would get.
// PUT  — save an edited plan, and re-point the keywords at it.
//
// ── THE PROPOSAL AND THE LAUNCH USE ONE RULE ──
//
// `groupKeywordsForLaunch` is the single implementation, called here and again
// in `assembleLaunchPlan`. The reference had two copies and its review modal
// documented the duplication in a comment — which is how a review screen comes
// to promise a structure the launch does not build.
//
// ── A SAVE RE-POINTS THE KEYWORDS IN THE SAME REQUEST ──
//
// Ad group rows and keyword rows both carry the grouping, and a save that
// updated one and not the other would leave keywords naming a group that no
// longer exists. Not a transaction, per the standing rule — but the ORDER is
// chosen so the recoverable failure is the one that happens: the groups are
// written first, so a crash between the two leaves keywords pointing at the
// previous plan's names, which the planner reports as a mismatch and a re-save
// repairs. The other order would leave keywords pointing at nothing.
// ─────────────────────────────────────────────────────────────────────────────

const putSchema = z.object({
  groups: z
    .array(
      z.object({
        name: z.string().min(1).max(AD_GROUP_NAME_MAX),
        finalUrl: z.string().url().max(2048).nullable().optional(),
        cpcBidMicros: z.number().int().positive().optional(),
        budgetShareMicros: z.number().int().positive().optional(),
        listingDimension: z.enum(LISTING_DIMENSION_VALUES).optional(),
        listingValue: z.string().min(1).max(200).optional(),
      }),
    )
    .min(1)
    .max(20),
  /**
   * Which keyword goes in which group, by our own keyword id.
   *
   * Sent explicitly rather than re-derived, because the merchant may have moved
   * a keyword by hand and re-running the grouping rule would undo that silently.
   */
  assignments: z
    .array(z.object({ keywordId: z.string().min(1), groupName: z.string().min(1) }))
    .max(5_000)
    .optional(),
});

export async function GET(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const { pipelineId } = await ctx.params;

  const pipeline = await findPipeline(id, pipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const [saved, keywords] = await Promise.all([
    listAdGroupPlan(id, pipelineId),
    listKeywords(id, pipelineId, 5_000),
  ]);

  const proposal = planAdGroups(
    keywords
      .filter((row) => !row.isSeed)
      .map((row) => ({
        _id: row._id,
        text: row.text,
        matchType: row.matchType,
        verdict: row.verdict ?? null,
        enabled: row.enabled,
        priorityScore: row.priorityScore ?? null,
        adGroupName: row.adGroupName ?? null,
        landingPageUrl: row.landingPageUrl ?? null,
      })),
  );

  return NextResponse.json({
    saved: serializeDocs(saved),
    proposal: {
      groups: proposal.groups.map((group) => ({
        name: group.name,
        position: group.position,
        finalUrl: group.finalUrl,
        keywordCount: group.keywords.length,
        keywords: group.keywords.map((keyword) => ({
          _id: keyword._id,
          text: keyword.text,
          matchType: keyword.matchType,
          priorityScore: keyword.priorityScore ?? null,
        })),
      })),
      refusals: proposal.refusals.map((refusal) => refusal.message),
      reservedKeywords: proposal.ungrouped.length,
    },
  });
}

export async function PUT(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const { pipelineId } = await ctx.params;

  const pipeline = await findPipeline(id, pipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const parsed = putSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Check the ad groups and try again.", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  // ── every ad group URL is validated BEFORE it is persisted ──────────────
  //
  // §3.7: before every fetch AND before every persist. A group's Final URL is
  // sent to Google as a real destination, so an internal address reaching a
  // merchant's live ad is its own problem — separate from anything we fetch.
  const urlProblems: string[] = [];
  const resolvedUrls = new Map<string, string | null>();
  for (const group of parsed.data.groups) {
    if (!group.finalUrl) {
      resolvedUrls.set(group.name, null);
      continue;
    }
    try {
      resolvedUrls.set(group.name, (await assertPublicHttpUrl(group.finalUrl)).url);
    } catch {
      urlProblems.push(
        `The landing page for "${group.name}" is not a public https address, so it was not ` +
          "saved.",
      );
    }
  }
  if (urlProblems.length > 0) {
    return NextResponse.json({ error: urlProblems.join(" "), problems: urlProblems }, { status: 400 });
  }

  // ── Shopping listing trees are validated with the same rules the plan uses ──
  const listingProblems: string[] = [];
  if (pipeline.campaignType === "shopping") {
    for (const group of parsed.data.groups) {
      const partition = normalizePartition({
        dimension: group.listingDimension ?? "all_products",
        rules: group.listingValue
          ? [{ value: group.listingValue, action: "include", bidMicros: null }]
          : [],
        otherAction: "include",
        otherBidMicros: null,
      });
      if (!partition) continue;
      for (const message of validatePartition(partition)) {
        listingProblems.push(`${group.name}: ${message}`);
      }
    }
  }
  if (listingProblems.length > 0) {
    return NextResponse.json(
      { error: "Some product groups cannot be sent as they are.", problems: listingProblems },
      { status: 400 },
    );
  }

  // Groups first — see the header for why this order is the recoverable one.
  const created = await replaceAdGroupPlan(
    id,
    pipelineId,
    parsed.data.groups.map((group, index) => ({
      name: group.name.trim(),
      position: index,
      finalUrl: resolvedUrls.get(group.name) ?? null,
      cpcBidMicros: group.cpcBidMicros,
      budgetShareMicros: group.budgetShareMicros,
      listingDimension: group.listingDimension,
      listingValue: group.listingValue,
    })),
  );

  const idByName = new Map(created.map((group) => [group.name, group._id]));

  if (parsed.data.assignments) {
    await setKeywordAdGroups(
      id,
      pipelineId,
      parsed.data.assignments.map((assignment) => ({
        _id: assignment.keywordId,
        // A keyword assigned to a group that is not in the saved plan gets NULL
        // rather than an id that addresses nothing. Null means "not yet
        // grouped", which the planner then resolves through the shared rule —
        // an invented id would be a dangling reference the launch would trip on.
        adGroupId: idByName.get(assignment.groupName.trim()) ?? null,
        adGroupName: idByName.has(assignment.groupName.trim())
          ? assignment.groupName.trim()
          : null,
      })),
    );
  }

  return NextResponse.json({
    groups: serializeDocs(created),
    message:
      `${created.length} ad group${created.length === 1 ? "" : "s"} saved. Each one gets its own ` +
      "ad, so the more you split, the more copy there is to review.",
  });
}
