import { META_ADS_ENABLED } from "../ui/features";
import {
  EMPTY_CONTEXT,
  campaignFromPath,
  classifyPage,
  normalisePagePath,
  type AssistantContext,
  type AssistantContextHint,
  type AssistantPlatform,
} from "./context";

// ─────────────────────────────────────────────────────────────────────────────
// HINT → CONTEXT. The server half of automatic context.
//
// Called only AFTER `assertWorkspaceAccess` has returned the workspace, with
// that workspace's id. Every lookup is `{ _id, workspaceId }` (and, below the
// campaign, `campaignId` too), so:
//
//   · a campaign / ad group / ad set / ad id from ANOTHER workspace is not found;
//   · an ad group, ad set or ad of a DIFFERENT campaign in the same workspace is
//     not found;
//   · a page path outside this workspace is refused.
//
// EVERY REFUSAL IS ONE 404 SENTENCE — the same shape `assertWorkspaceAccess`
// gives — so the answer never says whether an id exists somewhere else. A hint
// is never partially honoured: an unresolvable part refuses the whole request
// rather than being dropped, because a context silently narrower than the one
// the user is looking at is a wrong answer delivered confidently.
//
// The lookups are INJECTED so the rules are testable without a database;
// `context-lookups.ts` is the production implementation over the repository.
// ─────────────────────────────────────────────────────────────────────────────

export interface Named {
  id: string;
  name: string;
}

export interface AssistantContextLookups {
  googleCampaign(workspaceId: string, campaignId: string): Promise<(Named & { status: string | null }) | null>;
  googleAdGroup(workspaceId: string, campaignId: string, adGroupId: string): Promise<Named | null>;
  googleAd(workspaceId: string, campaignId: string, adId: string): Promise<(Named & { adGroupId: string }) | null>;
  metaCampaign(workspaceId: string, campaignId: string): Promise<(Named & { status: string | null }) | null>;
  metaAdSet(workspaceId: string, campaignId: string, adSetId: string): Promise<Named | null>;
  metaAd(workspaceId: string, campaignId: string, adId: string): Promise<(Named & { adSetId: string }) | null>;
  /**
   * A campaign already on the connected ad account, by the PLATFORM's id. A live,
   * metered read; null when it is not on THIS workspace's connected account.
   */
  externalCampaign(
    workspaceId: string,
    platform: AssistantPlatform,
    campaignId: string,
  ): Promise<(Named & { status: string | null }) | null>;
}

export type ContextResolution =
  | { ok: true; context: AssistantContext }
  | { ok: false; status: 400 | 404; message: string };

const NOT_FOUND = { ok: false as const, status: 404 as const };

function badRequest(message: string): ContextResolution {
  return { ok: false, status: 400, message };
}

export async function resolveAssistantContext(
  workspaceId: string,
  hint: AssistantContextHint | null | undefined,
  lookups: AssistantContextLookups,
): Promise<ContextResolution> {
  if (!hint) return { ok: true, context: EMPTY_CONTEXT };

  // ── shape rules, before any read ──
  const wantsExternal = Boolean(hint.externalPlatform || hint.externalCampaignId);
  if (wantsExternal) {
    if (!hint.externalPlatform || !hint.externalCampaignId) return badRequest("Say which platform and campaign.");
    if (hint.campaignId || hint.platform || hint.adGroupId || hint.adSetId || hint.adId) {
      return badRequest("An existing campaign cannot be combined with an AutoAds AI campaign.");
    }
  }
  if (hint.campaignId && !hint.platform) return badRequest("Say which platform the campaign is on.");
  if ((hint.adGroupId || hint.adSetId || hint.adId) && !hint.campaignId) {
    return badRequest("An ad group, ad set or ad needs its campaign.");
  }
  if (hint.adGroupId && hint.platform !== "google") return badRequest("Ad groups are a Google Ads concept.");
  if (hint.adSetId && hint.platform !== "meta") return badRequest("Ad sets are a Meta concept.");
  // Meta Ads is switched off (lib/ui/features.ts): nothing on Meta can be the assistant's context.
  if (!META_ADS_ENABLED && (hint.platform === "meta" || hint.externalPlatform === "meta")) {
    return badRequest("Only Google Ads campaigns are available.");
  }

  // ── the page ──
  let page: AssistantContext["page"] = null;
  if (hint.pagePath !== undefined) {
    const normalised = normalisePagePath(workspaceId, hint.pagePath);
    if (!normalised.ok) return { ...NOT_FOUND, message: normalised.reason };
    page = { path: normalised.path, kind: classifyPage(normalised.path) };

    // A page that names a campaign must agree with the campaign the hint names.
    const onPage = campaignFromPath(normalised.path);
    if (onPage && (onPage.platform !== hint.platform || onPage.campaignId !== hint.campaignId)) {
      return badRequest("The campaign does not match the page it was opened from.");
    }
  }

  if (wantsExternal && hint.externalPlatform && hint.externalCampaignId) {
    const found = await lookups.externalCampaign(workspaceId, hint.externalPlatform, hint.externalCampaignId);
    if (!found) return { ...NOT_FOUND, message: "That campaign was not found." };
    return {
      ok: true,
      context: {
        ...EMPTY_CONTEXT,
        platform: hint.externalPlatform,
        campaign: { id: found.id, name: found.name, status: found.status },
        external: true,
        page,
      },
    };
  }

  const campaignId = hint.campaignId;
  if (!campaignId || !hint.platform) {
    return { ok: true, context: { ...EMPTY_CONTEXT, page } };
  }

  const resolved =
    hint.platform === "google"
      ? await resolveGoogle(workspaceId, { ...hint, campaignId }, lookups)
      : await resolveMeta(workspaceId, { ...hint, campaignId }, lookups);
  if (!resolved.ok) return resolved;
  return { ok: true, context: { ...resolved.context, page } };
}

async function resolveGoogle(
  workspaceId: string,
  hint: AssistantContextHint & { campaignId: string },
  lookups: AssistantContextLookups,
): Promise<ContextResolution> {
  const platform: AssistantPlatform = "google";
  const campaign = await lookups.googleCampaign(workspaceId, hint.campaignId);
  if (!campaign) return { ...NOT_FOUND, message: "That campaign was not found." };

  let adGroup: Named | null = null;
  if (hint.adGroupId) {
    adGroup = await lookups.googleAdGroup(workspaceId, campaign.id, hint.adGroupId);
    if (!adGroup) return { ...NOT_FOUND, message: "That ad group was not found." };
  }

  let ad: Named | null = null;
  if (hint.adId) {
    const found = await lookups.googleAd(workspaceId, campaign.id, hint.adId);
    if (!found) return { ...NOT_FOUND, message: "That ad was not found." };
    if (adGroup && found.adGroupId !== adGroup.id) return { ...NOT_FOUND, message: "That ad was not found." };
    ad = { id: found.id, name: found.name };
  }

  return {
    ok: true,
    context: {
      ...EMPTY_CONTEXT,
      platform,
      campaign: { id: campaign.id, name: campaign.name, status: campaign.status },
      adGroup,
      ad,
    },
  };
}

async function resolveMeta(
  workspaceId: string,
  hint: AssistantContextHint & { campaignId: string },
  lookups: AssistantContextLookups,
): Promise<ContextResolution> {
  const platform: AssistantPlatform = "meta";
  const campaign = await lookups.metaCampaign(workspaceId, hint.campaignId);
  if (!campaign) return { ...NOT_FOUND, message: "That campaign was not found." };

  let adSet: Named | null = null;
  if (hint.adSetId) {
    adSet = await lookups.metaAdSet(workspaceId, campaign.id, hint.adSetId);
    if (!adSet) return { ...NOT_FOUND, message: "That ad set was not found." };
  }

  let ad: Named | null = null;
  if (hint.adId) {
    const found = await lookups.metaAd(workspaceId, campaign.id, hint.adId);
    if (!found) return { ...NOT_FOUND, message: "That ad was not found." };
    if (adSet && found.adSetId !== adSet.id) return { ...NOT_FOUND, message: "That ad was not found." };
    ad = { id: found.id, name: found.name };
  }

  return {
    ok: true,
    context: {
      ...EMPTY_CONTEXT,
      platform,
      campaign: { id: campaign.id, name: campaign.name, status: campaign.status },
      adSet,
      ad,
    },
  };
}
