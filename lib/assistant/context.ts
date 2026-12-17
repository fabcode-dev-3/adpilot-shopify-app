import { z } from "zod";
import { META_ADS_ENABLED } from "../ui/features";

// ─────────────────────────────────────────────────────────────────────────────
// THE ASSISTANT'S CONTEXT — the pure half. No I/O, no mongoose, relative imports
// only, so the client drawer and the tests can both load it.
//
// ── THE WORKSPACE IS THE BOUNDARY; EVERYTHING ELSE IS A HINT ──
//
// The assistant is ALWAYS workspace-scoped: the workspace comes from the URL
// segment and is authorized by `assertWorkspaceAccess` before anything here is
// consulted. Campaign / ad group / ad set / ad / page context is OPTIONAL and
// arrives from the browser as a HINT — a claim about what the user is looking
// at, never a fact. `resolve-context.ts` turns a hint into a context by reading
// every id `{ _id, workspaceId }`, so an id from another workspace is simply not
// found. Nothing in this file decides access.
//
// ── GOOGLE AND META KEEP THEIR OWN WORDS ──
//
// A Google campaign has AD GROUPS, a Meta campaign has AD SETS (D50: calling a
// Meta ad set an "ad group" is the small lie that costs an hour later). So the
// hint carries `adGroupId` and `adSetId` as separate fields, and each is refused
// on the other platform rather than silently reinterpreted.
// ─────────────────────────────────────────────────────────────────────────────

export const ASSISTANT_PLATFORMS = ["google", "meta"] as const;
export type AssistantPlatform = (typeof ASSISTANT_PLATFORMS)[number];

/** Our own ids are string UUIDs. Anything else is refused, not sanitised. */
const ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Not a valid id.");

export const MAX_PAGE_PATH_CHARS = 512;

/**
 * What the browser may claim. `.strict()`: an unknown key is a 400, not
 * ignored — a field nobody validates is a field somebody later trusts.
 */
export const contextHintSchema = z
  .object({
    platform: z.enum(ASSISTANT_PLATFORMS).optional(),
    campaignId: ID.optional(),
    adGroupId: ID.optional(),
    adSetId: ID.optional(),
    adId: ID.optional(),
    // An EXISTING campaign — one on the ad account that AutoAds AI did not create.
    // Its id is the PLATFORM's (digits), not ours, so it is a separate pair of
    // fields; both are required together and neither may be combined with ours.
    externalPlatform: z.enum(ASSISTANT_PLATFORMS).optional(),
    externalCampaignId: z.string().regex(/^\d{1,32}$/, "Not a valid campaign id.").optional(),
    pagePath: z.string().max(MAX_PAGE_PATH_CHARS).optional(),
  })
  .strict();

export type AssistantContextHint = z.infer<typeof contextHintSchema>;

export type PageKind =
  | "dashboard"
  | "campaigns"
  | "campaign_stats"
  | "meta_campaign_stats"
  | "campaign_build"
  | "existing_campaign"
  | "meta_campaign_build"
  | "optimization"
  | "reports"
  | "setup"
  | "settings"
  | "connections"
  | "other";

const PAGE_LABELS: Record<PageKind, string> = {
  dashboard: "Dashboard",
  campaigns: "Campaigns",
  campaign_stats: "Campaign stats",
  meta_campaign_stats: "Campaign stats",
  campaign_build: "Campaign builder",
  existing_campaign: "Existing campaign",
  meta_campaign_build: "Campaign builder",
  optimization: "Optimization",
  reports: "Reports",
  setup: "Setup",
  settings: "Settings",
  connections: "Connections",
  other: "This page",
};

export function pageLabel(kind: PageKind): string {
  return PAGE_LABELS[kind];
}

/** The resolved context — every name here was read from THIS workspace's rows. */
export interface AssistantContext {
  platform: AssistantPlatform | null;
  campaign: { id: string; name: string; status: string | null } | null;
  /** Google only. */
  adGroup: { id: string; name: string } | null;
  /** Meta only. */
  adSet: { id: string; name: string } | null;
  ad: { id: string; name: string } | null;
  page: { path: string; kind: PageKind } | null;
  /**
   * True when `campaign` is a campaign that already exists on the ad account and
   * was NOT created in AutoAds AI. Its `id` is then the platform's id and its name was
   * read live — neither is ours, and neither is ever stored (see `storableContext`).
   */
  external?: boolean;
}

export const EMPTY_CONTEXT: AssistantContext = {
  platform: null,
  campaign: null,
  adGroup: null,
  adSet: null,
  ad: null,
  page: null,
};

// ── the page path ───────────────────────────────────────────────────────────

export type PagePathResult = { ok: true; path: string } | { ok: false; reason: string };

/**
 * Accept a page path only if it is a clean in-app path INSIDE THIS WORKSPACE.
 *
 * Refused, never rewritten: a path naming another workspace, a scheme or host,
 * `..` / `//` / `\`, control characters. The query and fragment are dropped —
 * a pathname is all the context needs, and an arbitrary query string is
 * nothing we should persist.
 */
export function normalisePagePath(workspaceId: string, raw: string): PagePathResult {
  const refused = { ok: false as const, reason: "That page is not part of this business." };
  if (raw.length === 0 || raw.length > MAX_PAGE_PATH_CHARS) return refused;
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return refused;

  const path = raw.split(/[?#]/, 1)[0];
  if (!path.startsWith("/") || path.startsWith("//")) return refused;
  if (path.includes("//") || path.split("/").some((seg) => seg === ".." || seg === ".")) return refused;

  // Phase 3: every page lives under `/app` (S3). The workspace is the session's, so a
  // path can no longer name another workspace; `workspaceId` stays in the signature
  // for the ported callers.
  void workspaceId;
  const root = "/app";
  if (path !== root && !path.startsWith(`${root}/`)) return refused;
  return { ok: true, path: path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path };
}

/** What kind of page a (normalised) workspace path is. */
export function classifyPage(path: string): PageKind {
  const rest = path.replace(/^\/app/, "");
  if (rest === "") return "dashboard";
  if (rest === "/campaigns" || rest === "/campaigns/new") return "campaigns";
  if (/^\/campaigns\/[^/]+\/stats$/.test(rest)) return "campaign_stats";
  // Meta Ads is switched off (lib/ui/features.ts): its pages are not recognised.
  if (META_ADS_ENABLED && /^\/meta-campaigns\/[^/]+\/stats$/.test(rest)) return "meta_campaign_stats";
  if (rest.startsWith("/campaigns/existing/")) return "existing_campaign";
  if (rest.startsWith("/pipelines/")) return "campaign_build";
  if (META_ADS_ENABLED && rest.startsWith("/meta-pipelines/")) return "meta_campaign_build";
  if (rest.startsWith("/recommendations")) return "optimization";
  if (rest.startsWith("/reports")) return "reports";
  if (rest.startsWith("/setup")) return "setup";
  if (rest.startsWith("/settings")) return "settings";
  if (rest.startsWith("/connections")) return "connections";
  return "other";
}

/** The campaign a workspace path names, if any. `/campaigns/new` names none. */
export function campaignFromPath(
  path: string,
): { platform: AssistantPlatform; campaignId: string } | null {
  const match = /^\/app\/(campaigns|meta-campaigns)\/([^/]+)(?:\/|$)/.exec(path);
  if (!match || match[2] === "new" || match[2] === "existing") return null;
  if (!META_ADS_ENABLED && match[1] !== "campaigns") return null;
  return { platform: match[1] === "campaigns" ? "google" : "meta", campaignId: match[2] };
}

/**
 * The hint the drawer sends for the page it was opened on. The CLIENT half of
 * automatic campaign context: the stats pages are `/campaigns/:id/…` and
 * `/meta-campaigns/:id/…`, so the campaign comes from the URL; an ad group, ad
 * set or ad comes from `?adGroupId=` / `?adSetId=` / `?adId=`. The server
 * re-validates every part of it.
 */
export function contextHintFromLocation(pathname: string, search: string): AssistantContextHint {
  const hint: AssistantContextHint = { pagePath: pathname.slice(0, MAX_PAGE_PATH_CHARS) };
  // A campaign that already exists on the ad account: its page names the platform and the
  // platform's own campaign id, so the assistant is on it without the user picking it.
  const existing = (META_ADS_ENABLED
    ? /^\/app\/campaigns\/existing\/(google|meta)\/(\d{1,32})(?:\/|$)/
    : /^\/app\/campaigns\/existing\/(google)\/(\d{1,32})(?:\/|$)/
  ).exec(pathname);
  if (existing) {
    hint.externalPlatform = existing[1] as AssistantPlatform;
    hint.externalCampaignId = existing[2];
    return hint;
  }
  const campaign = campaignFromPath(pathname);
  if (!campaign) return hint;

  hint.platform = campaign.platform;
  hint.campaignId = campaign.campaignId;
  const params = new URLSearchParams(search);
  const adId = params.get("adId");
  if (campaign.platform === "google") {
    const adGroupId = params.get("adGroupId");
    if (adGroupId) hint.adGroupId = adGroupId;
  } else {
    const adSetId = params.get("adSetId");
    if (adSetId) hint.adSetId = adSetId;
  }
  if (adId) hint.adId = adId;
  return hint;
}

/**
 * The parts `describeContext` reads. A stored snapshot carries no campaign
 * status (status is "as last confirmed", not something to freeze on a message),
 * so the describer takes this narrower shape and serves both.
 */
export interface DescribableContext {
  platform: AssistantPlatform | null;
  campaign: { name: string } | null;
  adGroup: { name: string } | null;
  adSet: { name: string } | null;
  ad: { name: string } | null;
  page: { kind: PageKind } | null;
  external?: boolean;
}

/** One line naming the context, for the drawer header and the notice. */
export function describeContext(context: DescribableContext): string {
  const parts: string[] = [];
  if (context.campaign) {
    const platform = context.platform === "meta" ? "Meta" : "Google Ads";
    parts.push(`${context.external ? "Existing " : ""}${platform} campaign “${context.campaign.name}”`);
  }
  if (context.adGroup) parts.push(`ad group “${context.adGroup.name}”`);
  if (context.adSet) parts.push(`ad set “${context.adSet.name}”`);
  if (context.ad) parts.push(`ad “${context.ad.name}”`);
  if (context.page && parts.length === 0) parts.push(`the ${pageLabel(context.page.kind)} page`);
  return parts.length > 0 ? parts.join(" · ") : "This business as a whole";
}

/** The name stored in place of a live platform campaign's own name. */
export const EXTERNAL_CAMPAIGN_STORED_NAME = "Existing campaign";

/**
 * The context as it may be SAVED on a message or conversation.
 *
 * For an existing campaign the platform's name (and its status) are
 * platform-returned data, which §3.5.2 does not let us keep, so the stored
 * snapshot carries only the platform id (configuration, like any campaign id
 * we persist) and a neutral label. The live name is in the RESPONSE only.
 */
export function storableContext(context: AssistantContext): AssistantContext {
  if (!context.external || !context.campaign) return context;
  return { ...context, campaign: { id: context.campaign.id, name: EXTERNAL_CAMPAIGN_STORED_NAME, status: null } };
}
