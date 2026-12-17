import type { WorkspaceAttrs } from "../db/models";
import { findConnections } from "../db/repo/connections";
import {
  toPublicGoogleConnection,
  toPublicMetaConnection,
  type PublicGoogleConnection,
  type PublicMetaConnection,
} from "../workspace/serialize";
import { describeGoogleConnection, type GoogleConnectionView } from "../workspace/connection-state";
import { describeMetaConnection, type MetaConnectionView } from "../workspace/meta-connection-state";
import { storeWebsiteUrl } from "../workspace/store-identity";
import { computeSetupProgress, type SetupProgress } from "./setup-progress";
import { META_ADS_ENABLED } from "./features";

// ─────────────────────────────────────────────────────────────────────────────
// The connection + setup view a page renders (Phase 6). Ported from the SaaS
// `loadWorkspaceView` (lib/ui/workspace-view.ts there). CHANGED: it takes the workspace
// the page already resolved from the verified session (S3) instead of a user id and a
// URL id; the website is the shop's primary domain (S8); the name falls back to the shop
// domain while the Admin API shop query has not filled it.
//
// Two workspace-scoped reads and no provider call, so a page load never spends.
// ─────────────────────────────────────────────────────────────────────────────

export interface WorkspaceSetupView {
  google: PublicGoogleConnection | null;
  meta: PublicMetaConnection | null;
  googleView: GoogleConnectionView;
  metaView: MetaConnectionView;
  setup: SetupProgress;
}

export async function loadWorkspaceSetup(workspace: WorkspaceAttrs): Promise<WorkspaceSetupView> {
  const { google, meta } = await findConnections(workspace._id);
  const publicGoogle = google ? toPublicGoogleConnection(google) : null;
  // Meta Ads is switched off (lib/ui/features.ts): any stored Meta connection is ignored, so
  // no screen shows it, warns about it or offers a Meta campaign. The row itself is untouched.
  const publicMeta = META_ADS_ENABLED && meta ? toPublicMetaConnection(meta) : null;

  // Two independent views: neither platform's state is an input to the other's.
  const googleView = describeGoogleConnection(publicGoogle);
  const metaView = describeMetaConnection(publicMeta);

  return {
    google: publicGoogle,
    meta: publicMeta,
    googleView,
    metaView,
    setup: computeSetupProgress({
      workspaceId: workspace._id,
      workspaceName: workspace.name ?? workspace.shopDomain,
      websiteUrl: storeWebsiteUrl(workspace),
      google: googleView,
      meta: metaView,
    }),
  };
}
