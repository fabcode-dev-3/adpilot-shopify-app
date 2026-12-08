import { isDeniedKey } from "../db/serialize";
import { isCredentialEnvelope } from "../crypto/envelope";
import { assertWorkspaceId, assertKeySegment } from "./keys";
import { type JobType, type JobGrant, JOB_GRANT_VALUES } from "./job-types";

// ─────────────────────────────────────────────────────────────────────────────
// THE JOB PAYLOAD CONTRACT, AND THE THING THAT KEEPS CREDENTIALS OUT OF REDIS.
//
// REDIS IS A PERSISTENCE BOUNDARY. Whatever goes into a job payload is written
// to Redis, kept there while the job waits, kept AGAIN in the completed/failed
// set afterwards, and included in anything that dumps the queue for debugging.
// A decrypted refresh token in a payload is therefore a refresh token at rest
// OUTSIDE the AES-256-GCM envelope, with no AAD binding it to its Workspace and
// no key version — which is the entire mechanism Step 2 built, bypassed.
//
// So the rule (spec §3.6.1) is: a payload carries `{ workspaceId, ...ids }`.
// The WORKER resolves the connection and decrypts, through the same
// `withGoogleAccessToken` boundary a route uses. One code path, not two.
//
// THIS FILE IS WHERE THAT RULE IS MECHANICAL RATHER THAN REVIEWED.
// `assertJobPayloadSafe` runs on every enqueue AND again on every dequeue, and
// it is not a type check — a `Record<string, unknown>` typed as safe is not
// safe, and the leak this prevents would arrive as a plain object anyway.
//
// IT REUSES `isDeniedKey` RATHER THAN DECLARING A SECOND DENY-LIST. Two lists
// drift, and the weaker of the two is the one that decides. The six patterns
// the queue needed (`credential`, `envelope`, `keyring`, `apikey`,
// `authorization`, `bearer`) were added to the SHARED list in
// lib/db/serialize.ts, so the response serializer and the audit scrubber got
// stronger at the same time.
//
// THE ERROR NEVER CARRIES THE VALUE. A refusal reports the KEY PATH and a
// reason code. An exception message containing the token it refused to enqueue
// would put the token in a stack trace, a log aggregator and an error reporter
// — which is the exact outcome the check exists to prevent, arrived at by the
// check itself.
// ─────────────────────────────────────────────────────────────────────────────

export type PayloadRefusalReason =
  | "denied_key"
  | "credential_envelope"
  | "token_shaped_value"
  | "not_serializable"
  | "too_deep"
  | "too_large"
  | "missing_workspace_id";

export class JobPayloadError extends Error {
  readonly reason: PayloadRefusalReason;
  /** Dotted path to the offending member. NEVER its value. */
  readonly path: string;

  constructor(reason: PayloadRefusalReason, path: string, explanation: string) {
    super(
      `Job payload refused (${reason}) at "${path}": ${explanation} ` +
        "A job payload carries { workspaceId, ...ids } and never a credential — " +
        "the worker resolves credentials through lib/google-ads/credentials.ts " +
        "(ADPILOT_SAAS_BUILD_SPEC.md §3.6.1).",
    );
    this.name = "JobPayloadError";
    this.reason = reason;
    this.path = path;
  }
}

/** Every payload in this project extends this. `workspaceId` is not optional. */
export interface WorkspaceJobPayloadBase {
  /** Tenancy invariant 6. Validated as a UUID, not merely typed as a string. */
  workspaceId: string;
  /** The idempotency discriminator. Deterministic for the same logical work. */
  jobKey: string;
  /** ISO-8601. Diagnostics only; never used to decide authorization. */
  enqueuedAt: string;
  /**
   * Who asked, or null for a cron/system enqueue.
   *
   * Present so the handler can RE-CHECK ownership at execution time — a job
   * enqueued by a user who has since lost the Workspace must not run (spec
   * §3.6.1, "a job is authorized by the Workspace still existing", and the job
   * guard's user branch). It is an id, so it carries no credential.
   */
  enqueuedByUserId: string | null;
}

export interface RetentionSweepPayload extends WorkspaceJobPayloadBase {
  /** Why this sweep was requested. Cron is the only producer today. */
  trigger: "cron" | "manual";
}

export interface ShopRedactPayload extends WorkspaceJobPayloadBase {
  /** Who asked for the erasure: Shopify's `shop/redact` webhook, or the 25-day backstop. */
  trigger: "shop_redact" | "backstop";
  /**
   * When the uninstall happened, as recorded at enqueue time. The guard DOES NOT TRUST
   * IT — it re-reads `uninstalledAt` and refuses if the shop has reinstalled. Carried
   * for diagnostics only.
   */
  uninstalledAt: string;
}

export interface ShopifyTokenRefreshPayload extends WorkspaceJobPayloadBase {
  /** The cron is the only producer. */
  trigger: "cron";
}

export interface ConnectionVerifyPayload extends WorkspaceJobPayloadBase {
  platform: "google";
  /** `"ads"` | `"merchant"` — see JOB_GRANT_VALUES for why not the field name. */
  grantSelector: JobGrant;
}

export interface CampaignLaunchPayload extends WorkspaceJobPayloadBase {
  pipelineId: string;
  /**
   * The Workspace's own site, as a fallback Final URL.
   *
   * CARRIED RATHER THAN RE-READ, because the handler needs it and re-reading
   * the Workspace document for one string would be a second query for a value
   * the enqueuer already held. It is RE-VALIDATED by `assertPublicHttpUrl`
   * before it reaches Google either way (§3.7), so a stale value cannot become
   * a Final URL pointing anywhere it should not.
   */
  workspaceWebsiteUrl: string;
  /**
   * The Google campaign id this job is REPLACING, when it is a relaunch.
   *
   * Null for a first launch, which is every job enqueued before this field
   * existed — so an in-flight job written by an older build still parses and
   * still runs as a launch.
   *
   * It is a Google resource id (§3.5.2 PERSIST, plaintext config), not a
   * credential and not a secret, and it is here rather than re-read because it
   * is ALSO half the job key: `{pipelineId}:relaunch:{id}`, which is what makes
   * a double-clicked Confirm one job. Carrying it means the key and the thing
   * the job acts on cannot disagree.
   *
   * THE HANDLER DOES NOT TRUST IT AS PERMISSION. `relaunchCampaign` re-reads
   * the campaign row and re-reads Google's own answer about whether the
   * campaign is gone before anything is created.
   */
  relaunchOfGoogleCampaignId?: string | null;
}

export interface MetaCampaignLaunchPayload extends WorkspaceJobPayloadBase {
  metaPipelineId: string;
  /** Re-validated by `assertPublicHttpUrl` before it reaches Meta (§3.7). */
  workspaceWebsiteUrl: string;
}

/**
 * The brief, carried in the payload.
 *
 * MERCHANT-AUTHORED TEXT AND NOTHING ELSE — no credential, no token, no
 * provider key; `assertJobPayloadSafe` scans it on the way in AND on the way
 * out like every other payload. It is carried rather than re-read because the
 * facts are the REQUEST: a job that re-derived them would generate against
 * whatever the pipeline said when the worker got to it, not what the merchant
 * reviewed when they pressed Generate.
 */
export interface CreativeBriefCardPayload {
  shopifyProductRef: string;
  title: string;
  facts: string[];
}

export interface CreativeBriefPayload {
  businessName: string;
  landingPageUrl: string | null;
  subject: string | null;
  productFacts: string[];
  policyFacts: string[];
  concept: string | null;
  style: string | null;
  callToAction: string;
  placement: string;
  variantCount: number;
  /** What the business offers, as the prompt sentence. Absent on older jobs. */
  offering?: string | null;
  /** Set only for a carousel copy request — one entry per selected product. */
  cards?: CreativeBriefCardPayload[];
  /** Set only for an image request whose card has a product photograph. */
  productImageUrl?: string | null;
  /** The ad's current words, as context for an image request. */
  adCopy?: { primaryText: string; headline: string } | null;
}

export interface CreativeGeneratePayload extends WorkspaceJobPayloadBase {
  target: "copy" | "image";
  metaPipelineId: string;
  /** Set for `target: "image"` — the `creative_assets` row, and the job key. */
  assetId: string | null;
  /** Set for `target: "copy"` — the generation run, and the job key. */
  batchId: string | null;
  brief: CreativeBriefPayload;
}

export interface ShopifyProductSyncPayload extends WorkspaceJobPayloadBase {
  /**
   * The run id. Every product row this run writes carries it, and it is what
   * lets a COMPLETE run tell "the store no longer lists this" from "this page
   * has not been reached yet". It is also the job key, so a double-pressed
   * Sync is one job.
   */
  syncBatchId: string;
  /** `initial` on the first ever sync, `manual` on a merchant's re-sync. */
  trigger: "initial" | "manual";
}

export interface ShopifyProductRefreshPayload extends WorkspaceJobPayloadBase {
  /** Shopify's product GID, `gid://shopify/Product/<digits>`. */
  shopifyProductId: string;
  /** The `products/create|update` webhook is the only producer. */
  trigger: "webhook";
}

export interface JobPayloadByType {
  "retention.sweep": RetentionSweepPayload;
  "shop.redact": ShopRedactPayload;
  "shopify.token_refresh": ShopifyTokenRefreshPayload;
  "connection.verify": ConnectionVerifyPayload;
  "campaign.launch": CampaignLaunchPayload;
  "meta_campaign.launch": MetaCampaignLaunchPayload;
  "creative.generate": CreativeGeneratePayload;
  "shopify.product_sync": ShopifyProductSyncPayload;
  "shopify.product_refresh": ShopifyProductRefreshPayload;
}

export type AnyJobPayload = JobPayloadByType[JobType];

// ── the scan ────────────────────────────────────────────────────────────────

/**
 * String shapes that are credentials whatever the key is called.
 *
 * The key check catches `{ refreshToken: "…" }`. This catches
 * `{ value: "1//0gVx…" }`, which is the same leak with an innocent name — and
 * an innocent name is the likelier accident, because anyone typing
 * `refreshToken` into a payload is at least thinking about it.
 *
 * Each pattern is a documented provider format, not a guess:
 *   `1//`      Google OAuth refresh token
 *   `ya29.`    Google OAuth access token
 *   `EAA…`     Meta/Facebook access token
 *   `eyJ….….`  a JWT (an `id_token`, which §3.5.2 classes AVOID entirely)
 *   `-----BEGIN`  PEM private key material
 *   `<n>:<b64>`   this project's own TOKEN_ENCRYPTION_KEYS format
 *
 * DELIBERATELY NOT INCLUDED: "long random-looking string" and "64 hex
 * characters". A fingerprint from `workspaceFingerprint` is exactly 64 hex
 * characters and belongs in a payload; refusing it would make the check
 * something people route around, and a check people route around is worse than
 * no check because it also carries a false assurance.
 */
const TOKEN_SHAPES: readonly { pattern: RegExp; what: string }[] = [
  { pattern: /^1\/\/[\w-]{10,}/, what: "a Google OAuth refresh token" },
  { pattern: /^ya29\./, what: "a Google OAuth access token" },
  { pattern: /^EAA[A-Za-z0-9]{20,}/, what: "a Meta access token" },
  { pattern: /^eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\./, what: "a JWT / id_token" },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, what: "PEM private key material" },
  { pattern: /^\d+:[A-Za-z0-9+/]{40,}={0,2}$/, what: "a TOKEN_ENCRYPTION_KEYS entry" },
];

/** Payloads are small by design. A large one means somebody embedded a document. */
export const MAX_PAYLOAD_BYTES = 8 * 1024;
export const MAX_PAYLOAD_DEPTH = 6;

/**
 * Refuse a payload that carries anything credential-shaped, is not
 * round-trippable through JSON, or is missing its `workspaceId`.
 *
 * Returns the payload unchanged so it can be used inline at an enqueue site,
 * which makes the check hard to forget and impossible to "check and then send
 * something else".
 */
export function assertJobPayloadSafe<T extends WorkspaceJobPayloadBase>(payload: T): T {
  scan(payload, "payload", 0);

  const workspaceId = (payload as WorkspaceJobPayloadBase).workspaceId;
  if (typeof workspaceId !== "string" || workspaceId.length === 0) {
    throw new JobPayloadError(
      "missing_workspace_id",
      "payload.workspaceId",
      "every job payload must carry the Workspace it acts on (tenancy invariant 6).",
    );
  }
  // Throws KeyScopeError for a non-UUID, which is the same refusal the key
  // builders make — one definition of "is this a workspace id".
  assertWorkspaceId(workspaceId);
  assertKeySegment(payload.jobKey, "job key");

  const bytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  if (bytes > MAX_PAYLOAD_BYTES) {
    throw new JobPayloadError(
      "too_large",
      "payload",
      `${bytes} bytes exceeds the ${MAX_PAYLOAD_BYTES}-byte cap — pass ids and let the ` +
        "handler read the documents, rather than embedding them.",
    );
  }

  return payload;
}

function scan(value: unknown, path: string, depth: number): void {
  if (depth > MAX_PAYLOAD_DEPTH) {
    throw new JobPayloadError(
      "too_deep",
      path,
      `nesting deeper than ${MAX_PAYLOAD_DEPTH} levels is refused — a payload is ids, ` +
        "not a document tree.",
    );
  }

  if (value === null) return;

  switch (typeof value) {
    case "string":
      for (const { pattern, what } of TOKEN_SHAPES) {
        if (pattern.test(value)) {
          // The value is NOT in the message. See the file header.
          throw new JobPayloadError(
            "token_shaped_value",
            path,
            `the value looks like ${what}. Redis is a persistence boundary; pass the ` +
              "workspace id and let the worker resolve the credential.",
          );
        }
      }
      return;
    case "number":
      if (!Number.isFinite(value)) {
        throw new JobPayloadError(
          "not_serializable",
          path,
          "NaN and Infinity become null in JSON, so the worker would receive a " +
            "different value than the enqueuer sent.",
        );
      }
      return;
    case "boolean":
      return;
    case "undefined":
      // `JSON.stringify` drops an undefined member silently, so the worker gets
      // a payload with a missing key and no indication anything was lost.
      throw new JobPayloadError(
        "not_serializable",
        path,
        "`undefined` is dropped by JSON serialization — use null explicitly.",
      );
    case "bigint":
    case "function":
    case "symbol":
      throw new JobPayloadError(
        "not_serializable",
        path,
        `a ${typeof value} cannot survive Redis.`,
      );
    default:
      break;
  }

  if (value instanceof Date) {
    // A Date arrives at the worker as a string, so the handler's types would
    // lie. Serialize it at the enqueue site where the intent is visible.
    throw new JobPayloadError(
      "not_serializable",
      path,
      "a Date is revived as a string — pass `date.toISOString()` explicitly.",
    );
  }

  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    throw new JobPayloadError(
      "not_serializable",
      path,
      "binary has no place in a payload — put the bytes in workspace-scoped storage " +
        "and pass the key.",
    );
  }

  if (isCredentialEnvelope(value)) {
    // An envelope is not plaintext, and putting one in Redis is still wrong: it
    // is a ciphertext outside the collection whose AAD binds it, replicated to
    // a store with a different lifetime and different access control.
    throw new JobPayloadError(
      "credential_envelope",
      path,
      "this is a credential envelope. An envelope in Redis is a ciphertext copied " +
        "out of the collection its AAD binds it to (decision D14).",
    );
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => scan(item, `${path}[${index}]`, depth + 1));
    return;
  }

  for (const [key, member] of Object.entries(value as Record<string, unknown>)) {
    if (isDeniedKey(key)) {
      throw new JobPayloadError(
        "denied_key",
        `${path}.${key}`,
        "the key matches the shared credential deny-list (lib/db/serialize.ts).",
      );
    }
    scan(member, `${path}.${key}`, depth + 1);
  }
}

/**
 * Validate a payload that came BACK from Redis.
 *
 * Re-running the scan on dequeue is not paranoia about our own enqueue path: a
 * payload can be added to Redis by anything holding the connection string —
 * another deployment, an older build, a debugging session, `redis-cli`. The
 * worker treats what it reads from Redis as INPUT, and the guarantee it needs is
 * about what it is holding now, not about what somebody intended to write.
 *
 * It also re-establishes the type, which `JSON.parse` cannot.
 */
export function parseJobPayload<K extends JobType>(
  jobType: K,
  raw: unknown,
): JobPayloadByType[K] {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new JobPayloadError("not_serializable", "payload", "a payload must be an object.");
  }

  const candidate = raw as Record<string, unknown>;
  assertJobPayloadSafe(candidate as unknown as WorkspaceJobPayloadBase);

  if (typeof candidate.enqueuedAt !== "string") {
    throw new JobPayloadError("not_serializable", "payload.enqueuedAt", "expected an ISO string.");
  }
  if (candidate.enqueuedByUserId !== null && typeof candidate.enqueuedByUserId !== "string") {
    throw new JobPayloadError(
      "not_serializable",
      "payload.enqueuedByUserId",
      "expected a user id or null.",
    );
  }

  switch (jobType) {
    case "retention.sweep":
      if (candidate.trigger !== "cron" && candidate.trigger !== "manual") {
        throw new JobPayloadError("not_serializable", "payload.trigger", 'expected "cron" or "manual".');
      }
      break;
    case "shop.redact":
      if (candidate.trigger !== "shop_redact" && candidate.trigger !== "backstop") {
        throw new JobPayloadError("not_serializable", "payload.trigger", 'expected "shop_redact" or "backstop".');
      }
      if (typeof candidate.uninstalledAt !== "string") {
        throw new JobPayloadError("not_serializable", "payload.uninstalledAt", "expected an ISO string.");
      }
      break;
    case "shopify.token_refresh":
      if (candidate.trigger !== "cron") {
        throw new JobPayloadError("not_serializable", "payload.trigger", 'expected "cron".');
      }
      break;
    case "shopify.product_refresh":
      if (
        typeof candidate.shopifyProductId !== "string" ||
        !/^gid:\/\/shopify\/Product\/\d{1,20}$/.test(candidate.shopifyProductId)
      ) {
        throw new JobPayloadError(
          "not_serializable",
          "payload.shopifyProductId",
          "expected a Shopify product GID.",
        );
      }
      if (candidate.trigger !== "webhook") {
        throw new JobPayloadError("not_serializable", "payload.trigger", 'expected "webhook".');
      }
      break;
    case "campaign.launch":
      if (typeof candidate.pipelineId !== "string" || candidate.pipelineId.length === 0) {
        throw new JobPayloadError(
          "not_serializable",
          "payload.pipelineId",
          "expected a pipeline id.",
        );
      }
      if (
        typeof candidate.workspaceWebsiteUrl !== "string" ||
        !candidate.workspaceWebsiteUrl.startsWith("https://")
      ) {
        throw new JobPayloadError(
          "not_serializable",
          "payload.workspaceWebsiteUrl",
          "expected an https URL.",
        );
      }
      // ABSENT IS A LAUNCH, and that is deliberate rather than lax: every job
      // enqueued before this field existed is a launch, and refusing them would
      // strand whatever is already in the queue. A value that is present must
      // be a Google campaign id — anything else would reach a GAQL read.
      if (
        candidate.relaunchOfGoogleCampaignId !== undefined &&
        candidate.relaunchOfGoogleCampaignId !== null &&
        (typeof candidate.relaunchOfGoogleCampaignId !== "string" ||
          !/^\d+$/.test(candidate.relaunchOfGoogleCampaignId))
      ) {
        throw new JobPayloadError(
          "not_serializable",
          "payload.relaunchOfGoogleCampaignId",
          "expected a Google campaign id, or null for a first launch.",
        );
      }
      break;
    case "meta_campaign.launch":
      if (typeof candidate.metaPipelineId !== "string" || candidate.metaPipelineId.length === 0) {
        throw new JobPayloadError(
          "not_serializable",
          "payload.metaPipelineId",
          "expected a Meta pipeline id.",
        );
      }
      if (
        typeof candidate.workspaceWebsiteUrl !== "string" ||
        !candidate.workspaceWebsiteUrl.startsWith("https://")
      ) {
        throw new JobPayloadError(
          "not_serializable",
          "payload.workspaceWebsiteUrl",
          "expected an https URL.",
        );
      }
      break;
    case "shopify.product_sync": {
      if (typeof candidate.syncBatchId !== "string" || candidate.syncBatchId.length === 0) {
        throw new JobPayloadError(
          "not_serializable",
          "payload.syncBatchId",
          "expected the id of the sync run this job belongs to.",
        );
      }
      // THE JOB KEY MUST BE THE RUN ID. The key is what makes a double-pressed
      // Sync one job; if the two could differ, two runs would write two batch
      // ids and the second's completion would delete the first's rows.
      if (candidate.jobKey !== candidate.syncBatchId) {
        throw new JobPayloadError(
          "not_serializable",
          "payload.jobKey",
          "expected the job key to be the sync run id.",
        );
      }
      if (candidate.trigger !== "initial" && candidate.trigger !== "manual") {
        throw new JobPayloadError(
          "not_serializable",
          "payload.trigger",
          'expected "initial" or "manual".',
        );
      }
      break;
    }
    case "creative.generate": {
      if (candidate.target !== "copy" && candidate.target !== "image") {
        throw new JobPayloadError(
          "not_serializable",
          "payload.target",
          'expected "copy" or "image".',
        );
      }
      if (typeof candidate.metaPipelineId !== "string" || candidate.metaPipelineId.length === 0) {
        throw new JobPayloadError(
          "not_serializable",
          "payload.metaPipelineId",
          "expected a Meta pipeline id.",
        );
      }
      // THE ID THE JOB KEY IS BUILT FROM MUST MATCH THE TARGET. A copy job
      // carrying an assetId (or the reverse) would claim the right key and then
      // have nothing to write to.
      const rowId = candidate.target === "image" ? candidate.assetId : candidate.batchId;
      if (typeof rowId !== "string" || rowId.length === 0) {
        throw new JobPayloadError(
          "not_serializable",
          candidate.target === "image" ? "payload.assetId" : "payload.batchId",
          "expected the id of the row this generation was requested against.",
        );
      }
      if (rowId !== candidate.jobKey) {
        throw new JobPayloadError(
          "not_serializable",
          "payload.jobKey",
          "the job key must be the row this generation was requested against.",
        );
      }
      const brief = candidate.brief;
      if (brief === null || typeof brief !== "object" || Array.isArray(brief)) {
        throw new JobPayloadError("not_serializable", "payload.brief", "expected an object.");
      }
      const briefRecord = brief as Record<string, unknown>;
      if (typeof briefRecord.businessName !== "string") {
        throw new JobPayloadError(
          "not_serializable",
          "payload.brief.businessName",
          "expected a string.",
        );
      }
      for (const key of ["productFacts", "policyFacts"] as const) {
        const facts = briefRecord[key];
        if (!Array.isArray(facts) || facts.some((fact) => typeof fact !== "string")) {
          throw new JobPayloadError(
            "not_serializable",
            `payload.brief.${key}`,
            "expected an array of strings.",
          );
        }
      }
      if (typeof briefRecord.callToAction !== "string" || typeof briefRecord.placement !== "string") {
        throw new JobPayloadError(
          "not_serializable",
          "payload.brief",
          "expected a call-to-action and a placement.",
        );
      }
      if (
        (briefRecord.offering !== undefined &&
          briefRecord.offering !== null &&
          typeof briefRecord.offering !== "string")
      ) {
        throw new JobPayloadError(
          "not_serializable",
          "payload.brief.offering",
          "expected a string or null.",
        );
      }
      if (
        typeof briefRecord.variantCount !== "number" ||
        !Number.isInteger(briefRecord.variantCount)
      ) {
        throw new JobPayloadError(
          "not_serializable",
          "payload.brief.variantCount",
          "expected an integer.",
        );
      }
      break;
    }
    case "connection.verify":
      if (candidate.platform !== "google") {
        throw new JobPayloadError("not_serializable", "payload.platform", 'expected "google".');
      }
      if (!JOB_GRANT_VALUES.includes(candidate.grantSelector as JobGrant)) {
        throw new JobPayloadError(
          "not_serializable",
          "payload.grantSelector",
          'expected "ads" or "merchant".',
        );
      }
      break;
    default:
      break;
  }

  return candidate as unknown as JobPayloadByType[K];
}
