import { META_ADS_ENABLED } from "../ui/features";
// ─────────────────────────────────────────────────────────────────────────────
// THE CLOSED SET OF JOB TYPES.
//
// A closed set rather than a free string, for the same reason the connection
// error codes are a closed set: an unknown value must be REFUSED at the edge
// rather than flow through the system and be discovered as a missing handler
// three layers in.
//
// EVERY TYPE HERE HAS A REAL HANDLER THAT DOES REAL WORK TODAY. There are no
// placeholders for Step 5, deliberately — both reference projects record what
// dead code with zero callers costs, and the spec's §6 says "don't leave
// half-built stubs either". A Step-5 job type arrives with its handler.
//
// Job types are dotted `domain.verb`. They become BullMQ queue names and job
// ids, so they must satisfy `assertKeySegment` (letters, digits, dot,
// underscore, hyphen — no `:`).
// ─────────────────────────────────────────────────────────────────────────────

export const JOB_TYPE_VALUES = [
  /**
   * Enforce the §3.5.4 retention windows for ONE Workspace.
   *
   * Per-workspace rather than one global sweep because the windows are
   * per-workspace data and because a fan-out gives per-workspace failure
   * isolation for free: a Workspace whose sweep fails does not stop the others.
   */
  "retention.sweep",

  /**
   * Erase one uninstalled shop's data (S5) — replaces the SaaS `workspace.hard_delete`
   * (Phase 4). Enqueued by the `shop/redact` webhook (Shopify sends it ~48 h after
   * uninstall) and by the retention cron's backstop for any shop uninstalled more than
   * 25 days ago, which keeps erasure inside Shopify's 30-day limit. Runs `eraseShop`:
   * credentials, the full cascade, then a non-identifying deletion receipt.
   */
  "shop.redact",

  /**
   * Prove one Workspace's stored Google credential still works, and record the
   * result (spec §3.4 "Verify").
   *
   * This is the job that exercises the credential boundary FROM A WORKER: the
   * payload names which authorization to use and nothing more, and
   * `withGoogleAccessToken` resolves and decrypts inside the handler. It is
   * also the job that demonstrates failure isolation — a revoked credential
   * classifies as terminal, degrades that one connection, and does not retry.
   */
  "connection.verify",

  /**
   * Launch one Pipeline's campaign on a merchant's Google Ads account.
   *
   * QUEUED RATHER THAN INLINE, and the reason is not duration — a launch is one
   * atomic mutate and is fast. It is queued because it is the most consequential
   * operation this product performs and the queue is what gives it the two
   * properties a request cannot: an ATOMIC CLAIM, so a double-clicked Launch
   * button cannot produce two campaigns spending the same budget, and a
   * DURABLE record of the attempt that survives the request.
   *
   * The payload carries `{ workspaceId, pipelineId }` and nothing else — the
   * customer id, the budget, the keywords and the copy are all resolved by the
   * handler at execution time, from the database, under the job guard.
   */
  "campaign.launch",

  /**
   * Launch one Meta ad — campaign, ad set, creative and ad.
   *
   * QUEUED for the same two reasons as `campaign.launch` (an atomic claim so a
   * double-click cannot produce two campaigns, and a durable record of the
   * attempt), plus one specific to Meta: the launch is FOUR separate Graph
   * calls with no transaction, so it is the one operation in this project that
   * genuinely expects to be resumed. The queue's retry is what resumes it, and
   * the launch reconciles each step by name so a retry adopts rather than
   * duplicates.
   */
  "meta_campaign.launch",

  /**
   * Generate AI creative for one Meta ad — copy variants, or one image.
   *
   * QUEUED BECAUSE IT IS SLOW AND BECAUSE IT SPENDS. §2's rule is "anything
   * over ~5s", and an image generation is tens of seconds; but the sharper
   * reason is that both targets consume a per-workspace allowance on a SHARED
   * third-party key, so the attempt needs a durable record and an atomic claim
   * whether or not the merchant's browser is still open.
   *
   * ONE TYPE WITH A `target`, not two: the claim, the timeout band and the
   * retry policy are the same shape for both, and the handler's two branches
   * are three lines each. The idempotency key is the ROW the route wrote — an
   * asset id or a batch id — so a regenerate is a new row and a double click is
   * one job.
   */
  "creative.generate",

  /**
   * Read one Workspace's Shopify catalogue and store a normalised copy.
   *
   * A JOB RATHER THAN A ROUTE BECAUSE A CATALOGUE IS UNBOUNDED. A 5,000-product
   * store is 50 Admin API round trips, which is past any serverless request
   * budget — and the merchant pressing "sync" should get an answer immediately
   * rather than holding a connection open. The same reasoning that makes the
   * Meta launch and the creative generation jobs.
   */
  "shopify.product_sync",

  /**
   * Refresh one installation's expiring offline token (S4, Phase 4) — the refresh-token
   * keeper. The cron enqueues it for every installed shop whose 90-day refresh token
   * expires within 14 days, so a shop that never opens the app keeps a working
   * credential for the worker. Runs `refreshShopifyCredentialNow` under the per-shop
   * lock; the token never enters the payload.
   */
  "shopify.token_refresh",

  /**
   * Re-read ONE product after a `products/create` or `products/update` webhook (S10,
   * Phase 5) and upsert our row; a product Shopify no longer has is removed. Queued so
   * the webhook answers 200 at once; the job key is the webhook delivery id, so a
   * re-delivery is one job. The webhook body is never stored or read for product data.
   */
  "shopify.product_refresh",
] as const;

export type JobType = (typeof JOB_TYPE_VALUES)[number];

/**
 * The job types that only Meta Ads uses. `creative.generate` is enqueued by the Meta routes
 * alone (Google's images go through the Google build routes, not this queue).
 */
export const META_ONLY_JOB_TYPES: readonly JobType[] = ["meta_campaign.launch", "creative.generate"];

/**
 * The job types the WORKER listens on. Meta Ads is switched off (lib/ui/features.ts), so its two
 * queues get no worker and are not listed. `JOB_TYPE_VALUES` itself is unchanged: the JobRun enum
 * and the `shop.redact` queue drain still cover every type, so nothing queued earlier is missed.
 */
export const WORKER_JOB_TYPES: readonly JobType[] = META_ADS_ENABLED
  ? JOB_TYPE_VALUES
  : JOB_TYPE_VALUES.filter((jobType) => !META_ONLY_JOB_TYPES.includes(jobType));

const JOB_TYPE_SET: ReadonlySet<string> = new Set<string>(JOB_TYPE_VALUES);

export function isJobType(value: unknown): value is JobType {
  return typeof value === "string" && JOB_TYPE_SET.has(value);
}

/**
 * Which authorization a `connection.verify` job should use.
 *
 * NEUTRAL NAMES, AND THAT IS THE POINT. The obvious payload would have carried
 * the database field name — `"refreshTokenEnc"` / `"merchantRefreshTokenEnc"` —
 * and both of those match the credential deny-list, so a payload naming one
 * would be indistinguishable, to any scanner, from a payload CARRYING one.
 *
 * Step 3 hit the same class of problem from the other direction: its boundary
 * test flagged quoted field-name discriminators as leaks. The fix there was a
 * smarter scanner; the fix here is to not put the word in the payload at all,
 * so the scanner can stay maximally strict about values. The handler maps
 * `"ads"` / `"merchant"` to the field name at the boundary.
 *
 * THE FIELD IS CALLED `grantSelector`, AND THE FIRST VERSION WAS NOT. It was
 * `credentialSelector`, and its own test caught it: strengthening the shared
 * deny-list with `/credential/i` made the field name itself a denied key, so a
 * payload naming which grant to use was refused as though it carried one. That
 * is the deny-list working correctly, and the right fix is the accurate name —
 * this selects an OAuth GRANT, and `grant` is what the word means. Silencing
 * the scanner for our own field would have been the other option, and a
 * scanner with an exception is a scanner nobody trusts.
 */
export const JOB_GRANT_VALUES = ["ads", "merchant"] as const;
export type JobGrant = (typeof JOB_GRANT_VALUES)[number];

/**
 * A `JobRun` row's lifecycle. Lives HERE rather than in lib/queue/claims.ts so
 * that `lib/db/models/JobRun.ts` can enumerate it without pulling the claim
 * logic — and its in-memory test store — into the model's import graph. This
 * module is a leaf: it imports nothing.
 */
export const JOB_RUN_STATUS_VALUES = ["claimed", "succeeded", "failed", "refused"] as const;
export type JobRunStatus = (typeof JOB_RUN_STATUS_VALUES)[number];
