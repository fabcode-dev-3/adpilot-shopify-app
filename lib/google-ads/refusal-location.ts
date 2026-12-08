// ─────────────────────────────────────────────────────────────────────────────
// WHERE GOOGLE FOUND THE PROBLEM, in words a merchant can act on.
//
// A refusal carries, for each reason, the PATH of the field it objected to, e.g.
// `mutate_operations[11] → ad_group_criterion_operation → create → listing_group`. The
// index is a position in OUR request, so it can be turned back into the thing we put
// there: "the listing group in ad group “Canvas & Painting”". Only identifiers (field
// names and positions) come from Google; every name shown comes from our own plan.
//
// Pure: no I/O. Anything not recognised is shown as its field name, never guessed at.
// ─────────────────────────────────────────────────────────────────────────────

export interface RefusalLocation {
  /** Position in `mutateOperations`, when the error named one. */
  index: number | null;
  /** Field names from the path, past the operation, in order. */
  path: string[];
  /** Google's reason for THIS location (an enum name), when it gave one. */
  code?: string;
}

const ENUM_NAME = /^[A-Z][A-Z0-9_]{2,80}$/;

/** What each reason means at a location, in a few plain words. Unlisted codes show their name. */
const ISSUE_WORDS: Record<string, string> = {
  REQUIRED: "required, but empty",
  RESOURCE_NOT_FOUND: "points at something that was not created",
  BAD_RESOURCE_ID: "malformed internal id",
  DUPLICATE_ELEMENT: "appears more than once",
  TOO_LONG: "too long",
  TOO_SHORT: "too short",
};

const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;

/** `errors[].location.fieldPathElements` from a Google error body, sanitised to identifiers. */
export function refusalLocationsOf(item: unknown): RefusalLocation | null {
  const elements = (item as { location?: { fieldPathElements?: unknown } } | null)?.location?.fieldPathElements;
  if (!Array.isArray(elements)) return null;
  let index: number | null = null;
  const path: string[] = [];
  for (const el of elements) {
    if (el === null || typeof el !== "object") continue;
    const name = (el as { fieldName?: unknown }).fieldName;
    const idx = (el as { index?: unknown }).index;
    if (typeof name !== "string" || !FIELD_NAME.test(name)) continue;
    const snake = name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    if (snake === "mutate_operations") {
      if (typeof idx === "number" && Number.isInteger(idx) && idx >= 0 && idx < 10_000) index = idx;
      continue;
    }
    path.push(snake);
  }
  if (index === null && path.length === 0) return null;
  const errorCode = (item as { errorCode?: unknown } | null)?.errorCode;
  let code: string | undefined;
  if (errorCode !== null && typeof errorCode === "object") {
    code = Object.values(errorCode as Record<string, unknown>).find(
      (v): v is string => typeof v === "string" && ENUM_NAME.test(v),
    );
  }
  return code ? { index, path, code } : { index, path };
}

const FIELD_WORDS: Record<string, string> = {
  create: "",
  update: "",
  remove: "",
  shopping_setting: "Shopping setting",
  feed_label: "feed label",
  campaign_priority: "campaign priority",
  cpc_bid_micros: "bid per click",
  sales_country: "sales country",
  merchant_id: "Merchant Center account",
  listing_group: "listing group",
  resource_name: "internal id",
  campaign_budget: "daily budget",
  amount_micros: "daily budget amount",
  geo_target_constant: "location",
  language_constant: "language",
  final_urls: "landing page",
  responsive_search_ad: "ad text",
  headlines: "headlines",
  descriptions: "descriptions",
  keyword: "keyword",
  name: "name",
  target_spend: "bidding",
  maximize_conversions: "bidding",
  contains_eu_political_advertising: "political advertising declaration",
  network_settings: "network settings",
  start_date: "start date",
  end_date: "end date",
};

type Operation = Record<string, { create?: Record<string, unknown>; update?: Record<string, unknown> } | undefined>;

function nameOfAdGroup(ref: unknown, operations: Operation[]): string | null {
  if (typeof ref !== "string") return null;
  for (const op of operations) {
    const create = op.adGroupOperation?.create;
    if (create && create.resourceName === ref && typeof create.name === "string") return create.name;
  }
  return null;
}

/** Which part of the plan an operation is, using the names from our own plan. */
function describeOperation(op: Operation | undefined, operations: Operation[]): string {
  if (!op) return "the request";
  const kind = Object.keys(op)[0];
  const body = op[kind]?.create ?? op[kind]?.update ?? {};
  const group = nameOfAdGroup(body.adGroup, operations);
  const inGroup = group ? ` in ad group “${group}”` : "";
  switch (kind) {
    case "campaignBudgetOperation":
      return "the daily budget";
    case "campaignOperation":
      return "the campaign settings";
    case "campaignCriterionOperation":
      return "a campaign-level setting (location, language or a negative keyword)";
    case "adGroupOperation":
      return `ad group “${typeof body.name === "string" ? body.name : "unnamed"}”`;
    case "adGroupCriterionOperation":
      return body.listingGroup ? `the product listing group${inGroup}` : `a keyword${inGroup}`;
    case "adGroupAdOperation":
      return `the ad${inGroup}`;
    case "assetOperation":
      return "an extension (sitelink, callout or snippet)";
    case "campaignAssetOperation":
      return "the link attaching an extension to the campaign";
    default:
      return "part of the request";
  }
}

/** One short line per distinct location, e.g. “the campaign settings → Shopping setting → feed label”. */
export function describeRefusalLocations(locations: RefusalLocation[] | undefined, operations: unknown): string[] {
  if (!locations || locations.length === 0) return [];
  const ops = Array.isArray(operations) ? (operations as Operation[]) : [];
  const lines: string[] = [];
  for (const loc of locations) {
    const where = loc.index === null ? "the request" : describeOperation(ops[loc.index], ops);
    // Drop the operation wrapper (`campaign_operation`, `ad_group_ad_operation`…): the
    // sentence above already says which part it is.
    const words = loc.path
      .filter((name) => !/_operation$/.test(name))
      .map((name) => (name in FIELD_WORDS ? FIELD_WORDS[name] : name.replace(/_/g, " ")))
      .filter((word) => word.length > 0);
    const issue = loc.code ? ` — ${ISSUE_WORDS[loc.code] ?? loc.code}` : "";
    const line = [where, ...words].join(" → ") + issue;
    if (!lines.includes(line)) lines.push(line);
  }
  return lines.slice(0, 6);
}

// ── the same locations, as data a fix can act on ────────────────────────────

export type RefusalPart = "campaign" | "campaign_setting" | "ad_group" | "listing_group" | "keyword" | "ad" | "extension" | "budget" | "other";

export interface RefusalIssue {
  /** Google's reason for this location (an enum name), when it gave one. */
  code: string | null;
  /** The last field in the path, in snake_case (e.g. `cpc_bid_micros`), or null. */
  field: string | null;
  part: RefusalPart;
  /** The ad group this is about, by the name WE gave it. Null when it is not about one. */
  adGroupName: string | null;
}

function partOf(op: Operation | undefined): { part: RefusalPart; adGroupName: string | null } {
  if (!op) return { part: "other", adGroupName: null };
  const kind = Object.keys(op)[0];
  const body = op[kind]?.create ?? op[kind]?.update ?? {};
  switch (kind) {
    case "campaignBudgetOperation":
      return { part: "budget", adGroupName: null };
    case "campaignOperation":
      return { part: "campaign", adGroupName: null };
    case "campaignCriterionOperation":
      return { part: "campaign_setting", adGroupName: null };
    case "adGroupOperation":
      return { part: "ad_group", adGroupName: typeof body.name === "string" ? body.name : null };
    case "adGroupCriterionOperation":
      return { part: body.listingGroup ? "listing_group" : "keyword", adGroupName: null };
    case "adGroupAdOperation":
      return { part: "ad", adGroupName: null };
    case "assetOperation":
    case "campaignAssetOperation":
      return { part: "extension", adGroupName: null };
    default:
      return { part: "other", adGroupName: null };
  }
}

/** Each refusal location as a typed issue. Names come from our own plan, never from Google. */
export function resolveRefusalIssues(locations: RefusalLocation[] | undefined, operations: unknown): RefusalIssue[] {
  if (!locations || locations.length === 0) return [];
  const ops = Array.isArray(operations) ? (operations as Operation[]) : [];
  const out: RefusalIssue[] = [];
  for (const loc of locations) {
    const op = loc.index === null ? undefined : ops[loc.index];
    const { part, adGroupName } = partOf(op);
    const body = op ? (op[Object.keys(op)[0]]?.create ?? op[Object.keys(op)[0]]?.update ?? {}) : {};
    const group = adGroupName ?? nameOfAdGroup(body.adGroup, ops);
    const field = [...loc.path].reverse().find((name) => !/_operation$/.test(name) && name !== "create" && name !== "update") ?? null;
    const issue: RefusalIssue = { code: loc.code ?? null, field, part, adGroupName: group };
    if (!out.some((o) => o.code === issue.code && o.field === issue.field && o.part === issue.part && o.adGroupName === issue.adGroupName)) out.push(issue);
  }
  return out.slice(0, 20);
}
