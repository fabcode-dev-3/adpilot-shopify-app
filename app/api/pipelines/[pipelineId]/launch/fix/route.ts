// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/launch/fix/route.ts` (Phase 7).
// Changed only where the conversion forces it: `requireWorkspace(request)` is the first statement
// and the workspace id is the session's (S3); the audit row's user is the staff `sub` (S6).
// The closed set of changes, the matching of names and the AI-advice boundary are unchanged.
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findPipeline, updatePipeline } from "@/lib/db/repo/pipelines";
import { findCampaignForPipeline } from "@/lib/db/repo/campaigns";
import { listAdGroupPlan, updateAdGroupPlan } from "@/lib/db/repo/campaign-structure";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { countryCodeForGeoTarget } from "@/lib/google-ads/geo";
import { changesFromInput, proposeFixes, validateChanges, type FixChange, type FixState } from "@/lib/google-ads/fix-suggestions";
import { adviseOnRefusal } from "@/lib/google-ads/fix-advice";
import { providerStatus } from "@/lib/copy/route-helpers";
import type { RefusalIssue, RefusalPart } from "@/lib/google-ads/refusal-location";

// ─────────────────────────────────────────────────────────────────────────────
// SUGGEST A FIX for a Google refusal, and APPLY it when the merchant says so.
//
//   POST { action: "suggest", issues }              → fix proposals (+ advice when no rule fits)
//   POST { action: "apply", proposalId, answer? }   → applies ONE proposal, then the screen re-checks
//
// WHAT CAN BE CHANGED IS A CLOSED SET (`FixChange`), and each change touches only this
// campaign's own saved settings, through the same repository functions the edit screens
// use. The model is consulted only to EXPLAIN a reason no rule covers; nothing it says is
// ever applied. The client sends the ISSUES it saw (untrusted: names are matched against the
// real ad groups, codes against an enum shape) and the CHANGES are rebuilt here from the
// saved state, never taken from the request.
//
// Nothing here talks to Google. The re-check is a separate, explicit press.
// ─────────────────────────────────────────────────────────────────────────────

export const maxDuration = 60;

const PARTS: [RefusalPart, ...RefusalPart[]] = ["campaign", "campaign_setting", "ad_group", "listing_group", "keyword", "ad", "extension", "budget", "other"];

const issueSchema = z.object({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{2,80}$/).nullable(),
  field: z.string().regex(/^[a-z][a-z0-9_]{0,59}$/).nullable(),
  part: z.enum(PARTS),
  adGroupName: z.string().max(200).nullable(),
});

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("suggest"), issues: z.array(issueSchema).max(20) }),
  z.object({
    action: z.literal("apply"),
    issues: z.array(issueSchema).max(20),
    proposalId: z.string().max(60),
    answer: z.string().max(40).optional(),
  }),
]);

async function loadState(workspaceId: string, pipelineId: string): Promise<{ state: FixState; pipeline: NonNullable<Awaited<ReturnType<typeof findPipeline>>> } | null> {
  const pipeline = await findPipeline(workspaceId, pipelineId);
  if (!pipeline) return null;
  const groups = await listAdGroupPlan(workspaceId, pipelineId);
  return {
    pipeline,
    state: {
      campaignType: pipeline.campaignType,
      campaignName: pipeline.name,
      feedLabel: pipeline.feedLabel ?? null,
      bidCapMicros: pipeline.bidCapMicros ?? null,
      marketCountryCode: pipeline.locationCode != null ? countryCodeForGeoTarget(pipeline.locationCode) : null,
      adGroups: groups.map((g) => ({ id: String(g._id), name: g.name, cpcBidMicros: g.cpcBidMicros ?? null })),
    },
  };
}

export async function POST(request: Request, ctx: { params: Promise<{ pipelineId: string }> }) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspaceId = auth.workspace._id;
  const userId = auth.session.staffUserId;
  const { pipelineId } = await ctx.params;

  const parsedBody = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsedBody.success) return NextResponse.json({ error: "That request was not understood." }, { status: 400 });
  const data = parsedBody.data;

  const loaded = await loadState(workspaceId, pipelineId);
  if (!loaded) return NextResponse.json({ error: "This campaign was not found." }, { status: 404 });
  const { state, pipeline } = loaded;

  // A launched or launching campaign is not changed from here.
  if ((await findCampaignForPipeline(workspaceId, pipelineId)) || pipeline.stage === "launched" || pipeline.stage === "launch_pending") {
    return NextResponse.json({ error: "This campaign has already been launched, so its settings are not changed from here." }, { status: 409 });
  }

  // Only ad groups this campaign really has can be named; anything else is dropped.
  const known = new Set(state.adGroups.map((g) => g.name));
  const issues: RefusalIssue[] = data.issues.map((i) => ({ ...i, adGroupName: i.adGroupName && known.has(i.adGroupName) ? i.adGroupName : null }));
  const proposals = proposeFixes(issues, state);

  if (data.action === "suggest") {
    // Reasons no rule covers get plain-words ADVICE from the model: shown, never applied.
    const covered = proposals.length > 0;
    let advice: string | null = null;
    let adviceNote: string | null = null;
    if (!covered && issues.length > 0) {
      const result = await adviseOnRefusal({ workspaceId, campaignType: state.campaignType, issues });
      if (result.ok) advice = result.advice;
      else if (result.kind === "provider") {
        adviceNote = result.result.message;
        if (result.result.code === "rate_limited_locally" || result.result.code === "cost_ceiling") {
          return NextResponse.json({ proposals, advice: null, adviceNote }, { status: providerStatus(result.result.code) });
        }
      }
    }
    return NextResponse.json({ proposals, advice, adviceNote });
  }

  // ── apply ONE proposal ────────────────────────────────────────────────────
  const proposal = proposals.find((p) => p.id === data.proposalId);
  if (!proposal) {
    return NextResponse.json({ error: "That fix no longer applies. Check the campaign again." }, { status: 409 });
  }
  const built = changesFromInput(proposal, data.answer ?? "");
  if (!built.ok) return NextResponse.json({ error: built.message }, { status: 400 });
  const changes: FixChange[] = built.changes;

  const problem = validateChanges(changes, state);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });

  for (const change of changes) {
    switch (change.kind) {
      case "rename_campaign":
        await updatePipeline(workspaceId, pipelineId, { name: change.name });
        break;
      case "rename_ad_group":
        await updateAdGroupPlan(workspaceId, pipelineId, change.adGroupId, { name: change.name });
        break;
      case "set_feed_label":
        await updatePipeline(workspaceId, pipelineId, { feedLabel: change.label });
        break;
      case "set_ad_group_bid":
        await updateAdGroupPlan(workspaceId, pipelineId, change.adGroupId, { cpcBidMicros: change.bidMicros });
        break;
    }
  }

  await appendAuditLog({
    workspaceId,
    userId,
    action: "campaign.fix_applied",
    outcome: "success",
    platform: "google",
    detail: { pipelineId, proposalId: proposal.id, changeCount: changes.length, kinds: [...new Set(changes.map((c) => c.kind))] },
  });

  return NextResponse.json({ applied: true, changeCount: changes.length, summary: proposal.summary });
}
