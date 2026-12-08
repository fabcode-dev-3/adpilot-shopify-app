import { findAdGroup, findCampaign, findCampaignAd } from "../db/repo/campaigns";
import { findMetaAd, findMetaAdSet, findMetaCampaign } from "../db/repo/meta-campaigns";
import { readExistingHeader } from "../campaigns/existing-reads";
import type { AssistantContextLookups } from "./resolve-context";

// The production lookups: the repository finders, each `{ _id, workspaceId }`
// (and `campaignId` below the campaign). Names are the ones WE gave the objects
// — never a Google- or Meta-authored value. A Google ad has no name of its own
// here (`campaign_ads` stores counts, not text), so it is labelled by its id.

export const repositoryContextLookups: AssistantContextLookups = {
  async googleCampaign(workspaceId, campaignId) {
    const row = await findCampaign(workspaceId, campaignId);
    return row ? { id: row._id, name: row.campaignName, status: row.localStatus ?? null } : null;
  },
  async googleAdGroup(workspaceId, campaignId, adGroupId) {
    const row = await findAdGroup(workspaceId, campaignId, adGroupId);
    return row ? { id: row._id, name: row.name } : null;
  },
  async googleAd(workspaceId, campaignId, adId) {
    const row = await findCampaignAd(workspaceId, campaignId, adId);
    return row ? { id: row._id, name: `Ad ${row.googleAdId}`, adGroupId: row.adGroupId } : null;
  },
  async metaCampaign(workspaceId, campaignId) {
    const row = await findMetaCampaign(workspaceId, campaignId);
    return row ? { id: row._id, name: row.campaignName, status: row.localStatus ?? null } : null;
  },
  async metaAdSet(workspaceId, campaignId, adSetId) {
    const row = await findMetaAdSet(workspaceId, campaignId, adSetId);
    return row ? { id: row._id, name: row.name } : null;
  },
  async metaAd(workspaceId, campaignId, adId) {
    const row = await findMetaAd(workspaceId, campaignId, adId);
    return row ? { id: row._id, name: row.name, adSetId: row.adSetId } : null;
  },
  async externalCampaign(workspaceId, platform, campaignId) {
    // A LIVE read: the campaign must exist on THIS workspace's connected account.
    // A failed read is not "found" — it is reported as not found only when the
    // platform said so; any other failure also yields null (the request is refused
    // rather than answered about something that could not be confirmed).
    const read = await readExistingHeader(workspaceId, platform, campaignId);
    return read.ok ? { id: campaignId, name: read.header.name, status: read.header.status } : null;
  },
};
