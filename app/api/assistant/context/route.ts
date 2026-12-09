import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { contextHintSchema } from "@/lib/assistant/context";
import { resolveAssistantContext } from "@/lib/assistant/resolve-context";
import { repositoryContextLookups } from "@/lib/assistant/context-lookups";
import { storeDisplayName } from "@/lib/workspace/store-identity";

// Ported from the SaaS `app/api/workspaces/[id]/assistant/context/route.ts` (Phase 9).
// Changed only where the conversion forces it: `requireWorkspace(request)` is the first
// statement (S3) in place of `authorizeAssistant(id)`; the workspace and its name come from
// the verified session (`storeDisplayName`, S8). Validation, statuses and messages unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// RESOLVE THE ASSISTANT'S CONTEXT for the page the assistant was opened from.
//
//   GET ?platform=&campaignId=&adGroupId=&adSetId=&adId=&pagePath=
//
// DATABASE ONLY — no Google or Meta call, no model call, nothing written. Every
// id is read `{ _id, workspaceId }`; an id from another workspace is a 404.
// ─────────────────────────────────────────────────────────────────────────────

export async function GET(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspaceId = auth.workspace._id;

  const parsed = contextHintSchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) return NextResponse.json({ error: "That context is not valid." }, { status: 400 });

  const resolved = await resolveAssistantContext(workspaceId, parsed.data, repositoryContextLookups);
  if (!resolved.ok) return NextResponse.json({ error: resolved.message }, { status: resolved.status });
  return NextResponse.json({
    workspace: { id: workspaceId, name: storeDisplayName(auth.workspace) },
    context: resolved.context,
  });
}
