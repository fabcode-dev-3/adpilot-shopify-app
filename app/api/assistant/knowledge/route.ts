import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { contextHintSchema } from "@/lib/assistant/context";
import { resolveAssistantContext } from "@/lib/assistant/resolve-context";
import { repositoryContextLookups } from "@/lib/assistant/context-lookups";
import { retrieveKnowledge } from "@/lib/assistant/knowledge/retrieve";
import { repositoryKnowledgeSources } from "@/lib/assistant/knowledge/sources";
import { describeKnowledge } from "@/lib/assistant/knowledge/describe";
import { dynamicSuggestions } from "@/lib/assistant/suggest";
import { knowledgeWorkspace } from "../knowledge-workspace";

// Ported from the SaaS `app/api/workspaces/[id]/assistant/knowledge/route.ts` (Phase 9).
// Changed only where the conversion forces it: `requireWorkspace(request)` is the first
// statement (S3) in place of `authorizeAssistant(id)`; the knowledge layer's workspace is
// built from the session's workspace (`knowledgeWorkspace`, S8). Everything else unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// WHAT THE ASSISTANT CAN SEE for the page it was opened from — Phase 2.
//
//   GET ?platform=&campaignId=&adGroupId=&adSetId=&adId=&pagePath=
//
// DATABASE ONLY: saved rows, read through the existing repositories and the
// same database-only loaders the pages use. No Google, Meta, Shopify or model
// call; nothing written. The hint is resolved in THIS workspace first, so an id
// from another workspace is a 404 before anything is retrieved.
// ─────────────────────────────────────────────────────────────────────────────

export async function GET(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspaceId = auth.workspace._id;

  const parsed = contextHintSchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) return NextResponse.json({ error: "That context is not valid." }, { status: 400 });

  const resolved = await resolveAssistantContext(workspaceId, parsed.data, repositoryContextLookups);
  if (!resolved.ok) return NextResponse.json({ error: resolved.message }, { status: resolved.status });

  // A campaign that already exists on the ad account has no saved data to retrieve: it is
  // read LIVE when a question is asked. Retrieval would only report it as "not found".
  if (resolved.context.external && resolved.context.platform) {
    return NextResponse.json({
      context: resolved.context,
      knowledge: null,
      summary: [
        {
          key: resolved.context.platform,
          label: "Existing campaign",
          status: "ok",
          detail: "Read live from the ad platform when you ask — not saved by AutoAds AI",
        },
      ],
    });
  }

  const knowledge = await retrieveKnowledge(knowledgeWorkspace(auth.workspace), resolved.context, repositoryKnowledgeSources);
  return NextResponse.json({
    context: resolved.context,
    knowledge,
    summary: describeKnowledge(knowledge),
    // Questions that follow THIS account's saved data (a failed launch, a paused campaign,
    // pending recommendations), built from the same knowledge the answers use.
    suggestions: dynamicSuggestions(knowledge, resolved.context),
  });
}
