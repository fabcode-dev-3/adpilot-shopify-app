import { META_ADS_ENABLED } from "../../ui/features";
import {
  readExistingFacts,
  readExistingHeader,
  readExistingList,
  type ExistingFactsResult,
  type ExistingHeaderResult,
  type ExistingListResult,
} from "../../campaigns/existing-reads";
import type { ExistingMetricsWindow } from "../../campaigns/existing-metrics";

// The Assistant's port to the live reads of a campaign that already exists on the
// ad account. The reads themselves live in `lib/campaigns/existing-reads.ts` — the
// Assistant never imports a platform transport directly. Everything returned is
// TRANSIENT: it is used to write one answer and dropped.

export interface ExternalReadArgs {
  workspaceId: string;
  platform: "google" | "meta";
  campaignId: string;
  days: ExistingMetricsWindow;
}

export interface ExternalReadResult {
  header: ExistingHeaderResult;
  facts: ExistingFactsResult;
}

export interface ExternalListArgs {
  workspaceId: string;
  platforms: { google: boolean; meta: boolean };
  days: ExistingMetricsWindow;
}

/** One entry per platform that was asked for. A failure on one never hides the other. */
export interface ExternalListResult {
  google: ExistingListResult | null;
  meta: ExistingListResult | null;
}

export interface ExternalSources {
  read(args: ExternalReadArgs): Promise<ExternalReadResult>;
  /** Every campaign on the connected ad account(s), live. Transient. */
  list(args: ExternalListArgs): Promise<ExternalListResult>;
}

export const productionExternalSources: ExternalSources = {
  async read(args) {
    // Two independent reads; one failing never hides the other.
    const [header, facts] = await Promise.all([
      readExistingHeader(args.workspaceId, args.platform, args.campaignId),
      readExistingFacts(args),
    ]);
    return { header, facts };
  },
  async list(args) {
    const read = (platform: "google" | "meta") =>
      readExistingList({ workspaceId: args.workspaceId, platform, days: args.days }).catch(
        (): ExistingListResult => ({ ok: false, message: "The campaigns could not be read just now." }),
      );
    const [google, meta] = await Promise.all([
      args.platforms.google ? read("google") : Promise.resolve(null),
      // Meta Ads is switched off (lib/ui/features.ts): Meta is never read, not even live.
      META_ADS_ENABLED && args.platforms.meta ? read("meta") : Promise.resolve(null),
    ]);
    return { google, meta };
  },
};

/** 7 / 14 / 30 — the windows an existing campaign can be read over. */
export function externalWindow(days: number): ExistingMetricsWindow {
  return days <= 7 ? 7 : days <= 14 ? 14 : 30;
}
