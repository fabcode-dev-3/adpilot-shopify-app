import { META_ADS_ENABLED } from "../../ui/features";
import { findPipeline } from "../../db/repo/pipelines";
import { countKeywords } from "../../db/repo/campaign-build";
import { findMetaPipeline } from "../../db/repo/meta-pipelines";
import { findGoogleConnection, findMetaConnection } from "../../db/repo/connections";
import { findShopifyConnection } from "../../db/repo/shopify-connections";
import { toPublicGoogleConnection, toPublicMetaConnection } from "../../workspace/serialize";
import { describeGoogleConnection } from "../../workspace/connection-state";
import { describeMetaConnection } from "../../workspace/meta-connection-state";
import type { PageGuideRef } from "./pages";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT THE CAMPAIGN BEING BUILT ALREADY HOLDS — the data half of the page guide.
//
// Read from AutoAds AI's OWN database, `{ _id, workspaceId }`, never a platform: a
// build is the merchant's own draft, so none of it is platform-authored data. The
// build id comes from the page path, so an id that is not this workspace's simply
// finds nothing and the guide is given without a "so far" section.
//
// Output is plain lines for the fact sheet: names and the merchant's own
// settings, no ids. An unset value says "not set" — never zero.
// ─────────────────────────────────────────────────────────────────────────────

export interface GuideSources {
  /** Lines describing the build named by the page, or null when there is none to describe. */
  buildSoFar(workspaceId: string, ref: PageGuideRef): Promise<string[] | null>;
}

const NOT_SET = "not set yet";

function major(micros: unknown): string {
  return typeof micros === "number" && Number.isFinite(micros) && micros > 0
    ? `${(micros / 1_000_000).toFixed(2)} per day (account currency)`
    : NOT_SET;
}

const text = (value: unknown): string => (typeof value === "string" && value.trim() ? value.trim() : NOT_SET);
const words = (value: unknown): string => (typeof value === "string" && value ? value.replace(/_/g, " ") : NOT_SET);

/**
 * What is connected to this workspace right now, for the Settings guide. Each
 * connection goes through its allow-list projection and the SAME state machine
 * the Settings cards render, so the assistant states the sentence the card shows.
 * Names and states only: no ids, no credential, no scope string.
 */
async function connectionsSoFar(workspaceId: string): Promise<string[]> {
  const [google, meta, shopify] = await Promise.all([
    findGoogleConnection(workspaceId),
    findMetaConnection(workspaceId),
    findShopifyConnection(workspaceId),
  ]);
  const googlePublic = google ? toPublicGoogleConnection(google) : null;
  const metaPublic = meta ? toPublicMetaConnection(meta) : null;
  const googleView = describeGoogleConnection(googlePublic);
  const metaView = describeMetaConnection(metaPublic);

  const lines: string[] = [];
  lines.push(`Google Ads: ${googleView.headline}. ${googleView.detail}`);
  if (googlePublic?.accountName) lines.push(`Google Ads account in use: ${googlePublic.accountName}`);
  lines.push(`Google Ads can be re-authenticated from this page: ${googlePublic ? "yes" : "no, it is not connected yet, so the button reads Connect Google Ads"}`);
  lines.push(`Merchant Center (optional): ${googleView.merchant.headline}`);
  // Meta Ads is switched off (lib/ui/features.ts): the guide does not mention it.
  if (META_ADS_ENABLED) {
    lines.push(`Meta Ads: ${metaView.headline}. ${metaView.detail}`);
    if (metaPublic?.accountName) lines.push(`Meta ad account in use: ${metaPublic.accountName}`);
  }
  lines.push(
    shopify
      ? `Shopify: connected store ${shopify.shopDomain} (status: ${words(shopify.status)})`
      : "Shopify: not connected (optional)",
  );
  return lines;
}

export const repositoryGuideSources: GuideSources = {
  async buildSoFar(workspaceId, ref) {
    if (ref.step === "settings") return connectionsSoFar(workspaceId);
    if (!ref.buildId || !ref.platform) return null;

    if (ref.platform === "google") {
      const pipeline = await findPipeline(workspaceId, ref.buildId);
      if (!pipeline) return null;
      const keywords = await countKeywords(workspaceId, ref.buildId);
      return [
        `Campaign name: ${text(pipeline.name)}`,
        `Campaign type: ${words(pipeline.campaignType)}`,
        `Objective: ${words(pipeline.objective)}`,
        `Daily budget: ${major(pipeline.budgetDailyMicros)}`,
        `Target market: ${text(pipeline.targetMarketName)}`,
        `Landing page: ${text(pipeline.landingPageUrl)}`,
        `Bid cap: ${major(pipeline.bidCapMicros).replace(" per day", " per click")}`,
        `Keywords added so far: ${keywords}`,
        `Build stage: ${words(pipeline.stage)}`,
      ];
    }

    const pipeline = await findMetaPipeline(workspaceId, ref.buildId);
    if (!pipeline) return null;
    return [
      `Campaign name: ${text(pipeline.name)}`,
      `Objective: ${words(pipeline.objective)}`,
      `Daily budget: ${major(pipeline.budgetDailyMicros)}`,
      `Landing page: ${text(pipeline.landingPageUrl)}`,
      `Build stage: ${words(pipeline.stage)}`,
    ];
  },
};
