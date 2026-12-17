import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { findMetaAdSetPlan } from "@/lib/db/repo/meta-ad-set-plans";
import { metaBuildLock } from "@/lib/db/cascade";
import { loadStoreContext } from "@/lib/store/knowledge";
import { callAnthropicJson, parseJsonReply } from "@/lib/ai/anthropic";
import { geoTargetName } from "@/lib/google-ads/geo";
import { adSetPlanFromRow } from "@/lib/meta-ads/ad-set-plan";
import {
  AD_SET_SUGGESTION_MAX_TOKENS,
  buildAdSetSuggestionPrompt,
  checkAdSetSuggestion,
  describeSuggestionBasis,
  parseAdSetSuggestion,
  type AdSetSuggestionContext,
} from "@/lib/meta-ads/ad-set-suggestion";

// Ported from the SaaS
// `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-set/suggest/route.ts` (Phase 8).
// Changes forced by S3 only: the workspace comes from the verified session
// (`requireWorkspace`, first) instead of `currentUserId()` + `assertWorkspaceAccess(userId,
// id)`; `id` is the session's workspace id. The refusal copy still says "Settings", where the
// store crawl lives in this app too. Everything else is unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// ASK FOR A SUGGESTED AUDIENCE. **PROPOSES ONLY. WRITES NOTHING.**
//
// ── WHY THIS ROUTE CANNOT CHANGE AN AD SET, STRUCTURALLY ──
//
// It imports no writer. `upsertMetaAdSetPlan` is not in this file, the Graph
// transport is not in this file, and the response is the proposal itself. The
// only way a suggestion becomes an ad set is the merchant pressing Apply, which
// sends the ordinary `PUT …/ad-set` their own editor sends — so there is one
// write path, the same validation runs either way, and a suggestion the
// merchant never confirmed cannot be what launches.
//
// ── A PROPOSAL WITH NOTHING BEHIND IT IS REFUSED BEFORE IT IS PAID FOR ──
//
// `loadStoreContext` returns null when this workspace has no activated crawl.
// That is refused with a 409 and a stated reason rather than asked anyway: the
// model would answer — models always answer — and the answer would be a guess
// about a business nobody has read, rendered in the ✨ derived voice beside a
// budget. "Derive from real data or return null", applied to targeting.
//
// ── THE MODEL IS NEVER ASKED FOR A MARKET ──
//
// See `lib/meta-ads/ad-set-suggestion.ts`. The merchant's own markets go IN as
// context; there is no field for one coming out.
//
// ── IT IS A POST BECAUSE IT SPENDS ──
//
// One metered Anthropic call against this workspace's own rate limit and cost
// ceiling, both applied inside `callAnthropicJson`. A GET that spends is the
// thing §3.6.5 forbids, and a page load must never be able to trigger this.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string }> };

export async function POST(request: Request, { params }: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;

  const { metaPipelineId } = await params;

  const pipeline = await findMetaPipeline(id, metaPipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This Meta campaign was not found." }, { status: 404 });
  }

  // A launched ad set cannot be edited, so suggesting a change to it would be
  // spending a merchant's allowance on something they could not apply.
  if ((await metaBuildLock(id, metaPipelineId, pipeline.stage)) === "locked") {
    return NextResponse.json(
      {
        error:
          "This ad set has already been created on Meta and can no longer be edited here, " +
          "so there is nothing a suggestion could be applied to.",
      },
      { status: 409 },
    );
  }

  const store = await loadStoreContext(id);
  if (!store) {
    return NextResponse.json(
      {
        error:
          "AutoAds AI has not read this business's website yet, so it has nothing to base an " +
          "audience on. Run the crawl in Settings first — a suggestion with no evidence " +
          "behind it would just be a guess.",
        code: "no_store_knowledge",
      },
      { status: 409 },
    );
  }

  const row = await findMetaAdSetPlan(id, metaPipelineId);
  const current = adSetPlanFromRow(row, pipeline.locationCode);

  const context: AdSetSuggestionContext = {
    niche: store.niche,
    promptBlock: store.promptBlock,
    targetAudience: store.targetAudience,
    marketNames: current.locationCodes
      .map((code) => geoTargetName(code))
      .filter((name): name is string => name !== null),
    objective: pipeline.objective,
  };

  const result = await callAnthropicJson(
    {
      workspaceId: id,
      subject: "ad set",
      maxOutputTokens: AD_SET_SUGGESTION_MAX_TOKENS,
    },
    buildAdSetSuggestionPrompt(context),
    (text) => parseAdSetSuggestion(parseJsonReply(text)),
  );

  if (!result.ok) {
    return NextResponse.json(
      { error: result.message, code: result.code, retryable: result.retryable },
      {
        status:
          result.code === "cost_ceiling" || result.code === "not_configured" ? 409 : 502,
      },
    );
  }

  const suggestion = result.value;

  // The model's own proposal, checked by the function a typed ad set is checked
  // by. Problems are RETURNED, not repaired: a repaired suggestion is one
  // nobody proposed, and the merchant would be applying our edit of the
  // model's answer under the model's name.
  const problems = checkAdSetSuggestion(suggestion, current);

  return NextResponse.json({
    suggestion,
    basis: describeSuggestionBasis(context),
    problems,
    /** False means: show it, explain the refusal, and do not offer Apply. */
    applicable: problems.length === 0,
  });
}
