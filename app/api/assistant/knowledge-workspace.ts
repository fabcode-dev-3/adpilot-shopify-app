import type { WorkspaceAttrs } from "@/lib/db/models";
import type { KnowledgeWorkspace } from "@/lib/assistant/knowledge/retrieve";
import { storeDisplayName, storeWebsiteUrl } from "@/lib/workspace/store-identity";

// NEW in Phase 9 (no SaaS file). The SaaS routes got the knowledge layer's workspace from
// `authorizeAssistant(id)`. Here every route authenticates with `requireWorkspace(request)`
// FIRST (CLAUDE.md §3), and this builds the same `{ id, name, websiteUrl }` from the
// workspace that session resolved — name and storefront from the shop (S8), exactly as
// `lib/assistant/authorize.ts` does. Not a route: only `route.ts` files are served.
export function knowledgeWorkspace(workspace: WorkspaceAttrs): KnowledgeWorkspace {
  return { id: workspace._id, name: storeDisplayName(workspace), websiteUrl: storeWebsiteUrl(workspace) };
}
