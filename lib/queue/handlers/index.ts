import type { JobType } from "../job-types";
import type { JobHandler } from "./types";
import { retentionSweepHandler } from "./retention-sweep";
import { shopRedactHandler } from "./shop-redact";
import { shopifyTokenRefreshHandler } from "./shopify-token-refresh";
import { connectionVerifyHandler } from "./connection-verify";
import { campaignLaunchHandler } from "./campaign-launch";
import { metaCampaignLaunchHandler } from "./meta-campaign-launch";
import { creativeGenerateHandler } from "./creative-generate";
import { shopifyProductSyncHandler } from "./shopify-product-sync";
import { shopifyProductRefreshHandler } from "./shopify-product-refresh";

// ─────────────────────────────────────────────────────────────────────────────
// The registry. Exhaustive over `JobType` by construction: the mapped type
// below makes a missing handler a TYPE ERROR rather than a runtime
// "no handler for job type" discovered when a cron fires at 6am.
// ─────────────────────────────────────────────────────────────────────────────

type HandlerRegistry = { [K in JobType]: JobHandler<K> };

export const JOB_HANDLERS: HandlerRegistry = {
  "retention.sweep": retentionSweepHandler,
  "shop.redact": shopRedactHandler,
  "connection.verify": connectionVerifyHandler,
  "campaign.launch": campaignLaunchHandler,
  "meta_campaign.launch": metaCampaignLaunchHandler,
  "creative.generate": creativeGenerateHandler,
  "shopify.product_sync": shopifyProductSyncHandler,
  "shopify.token_refresh": shopifyTokenRefreshHandler,
  "shopify.product_refresh": shopifyProductRefreshHandler,
};

export function handlerFor<K extends JobType>(jobType: K): JobHandler<K> {
  return JOB_HANDLERS[jobType];
}

export type { JobHandler, JobContext, JobHandlerResult } from "./types";
