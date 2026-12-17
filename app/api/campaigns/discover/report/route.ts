import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findGoogleConnection, findMetaConnection } from "@/lib/db/repo/connections";
import { readGoogleReportInputs } from "@/lib/google-ads/account-campaigns";
import { readLiveGoogleCampaign } from "@/lib/google-ads/external-controls";
import {
  readAdAccount,
  readCampaignInsightsPreset,
  readMetaCampaignBudget,
  readMetaCampaignStatus,
} from "@/lib/meta-ads/api";
import { callAnthropicJson, parseJsonReply } from "@/lib/ai/anthropic";
import { CAMPAIGN_OBJECTIVE_VALUES } from "@/lib/domain/vocabulary";
import { parseExistingWindow } from "@/lib/campaigns/existing-metrics";
import { buildGoogleExistingReport, buildMetaExistingReport } from "@/lib/campaigns/existing-report";

// Ported from the SaaS `app/api/workspaces/[id]/campaigns/discover/report/route.ts` (Phase 7). Changed only where the
// conversion forces it: the workspace comes from the verified session (`requireWorkspace`,
// S3), authenticated FIRST, before the body or query is parsed; `id` below is that
// workspace's id, so every repo call is still workspace-scoped; actor ids are the Shopify
// staff `sub` (S6) — the SaaS fell back to the workspace owner, which does not exist here,
// so an absent `sub` records as "".

// ─────────────────────────────────────────────────────────────────────────────
// REPORT — an on-demand analysis of a campaign that already exists on the
// connected ad account, including ones AutoAds AI did not create.
//
// A POST: it costs metered platform reads, and on Meta one metered model call.
// Read-only and TRANSIENT — the report is returned and never stored. It changes
// nothing on the ad account; recommendations are advice only.
// ─────────────────────────────────────────────────────────────────────────────

const bodySchema = z
  .object({
    platform: z.enum(["google", "meta"]),
    campaignId: z.string().regex(/^\d{1,32}$/),
    // Google only: what the campaign is FOR. It decides which metric is judged,
    // and an existing campaign has no stored objective, so it is the user's answer.
    objective: z.enum(CAMPAIGN_OBJECTIVE_VALUES).optional(),
    days: z.number().optional(),
  })
  .strict();

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "That request was not valid." }, { status: 400 });
  const { platform, campaignId, objective } = parsed.data;

  if (platform === "google") {
    const days = parseExistingWindow(parsed.data.days ?? 7);
    if (days === null) return NextResponse.json({ error: "Choose 7, 14 or 30 days." }, { status: 400 });
    if (!objective) {
      return NextResponse.json(
        { error: "Choose what this campaign is for first — it decides which figure is judged." },
        { status: 400 },
      );
    }
    const result = await buildGoogleExistingReport(
      id,
      campaignId,
      { objective, days },
      {
        now: () => new Date(),
        findConnection: findGoogleConnection,
        readCampaign: readLiveGoogleCampaign,
        readInputs: readGoogleReportInputs,
      },
    );
    return respond(result);
  }

  const result = await buildMetaExistingReport(id, campaignId, {
    now: () => new Date(),
    findConnection: findMetaConnection,
    readStatus: readMetaCampaignStatus,
    readAccount: readAdAccount,
    readBudget: readMetaCampaignBudget,
    readInsights: readCampaignInsightsPreset,
    summarize: (workspaceId, system, prompt) =>
      callAnthropicJson(
        { workspaceId, system, maxOutputTokens: 400, subject: "campaign summary" },
        prompt,
        (text) => parseJsonReply(text),
      ),
  });
  return respond(result);
}

function respond(result: Awaited<ReturnType<typeof buildGoogleExistingReport>>) {
  if (!result.ok) {
    return NextResponse.json({ ok: false, code: result.code, error: result.message }, { status: result.httpStatus });
  }
  return NextResponse.json({
    ok: true,
    report: result.report,
    note: "Generated live just now from the platform's figures. It was not saved, and nothing on the ad account was changed.",
  });
}
