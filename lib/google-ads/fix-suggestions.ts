import type { RefusalIssue } from "./refusal-location";

// ─────────────────────────────────────────────────────────────────────────────
// SUGGESTED FIXES FOR A GOOGLE REFUSAL, as CHANGES THE APP CAN APPLY.
//
// DETERMINISTIC CODE decides what may be changed and checks it; nothing here is
// written by a model. Each change is one of a CLOSED set, acts on this campaign's own
// saved settings only, and is validated again by `validateChanges` when it is applied.
// The AI is used elsewhere, only to EXPLAIN reasons these rules do not cover, and what it
// says can never be applied.
//
// MONEY IS NEVER INVENTED. A bid per click comes from a number the merchant types (or
// their own Bid Cap, offered as a starting point they still confirm). Pure: no I/O.
// ─────────────────────────────────────────────────────────────────────────────

export type FixChange =
  | { kind: "rename_campaign"; name: string }
  | { kind: "rename_ad_group"; adGroupId: string; name: string }
  | { kind: "set_feed_label"; label: string }
  | { kind: "set_ad_group_bid"; adGroupId: string; bidMicros: number };

/** What the person must still type before a proposal can be applied. */
export type FixInput =
  | { field: "feed_label"; label: string; placeholder: string; suggestion: string | null }
  | { field: "bid"; label: string; /** The merchant's own Bid Cap, offered as a starting point. */ suggestionMicros: number | null };

export interface FixProposal {
  id: string;
  title: string;
  /** Why this fixes the refusal, in plain words. */
  why: string;
  /** What will change, one line each, for the person to read before pressing Apply. */
  summary: string[];
  /** Ready to apply as they are. Empty while `input` is still waiting for an answer. */
  changes: FixChange[];
  input: FixInput | null;
  /** Ad groups the bid applies to, so the apply step can build one change per group. */
  adGroupIds?: string[];
}

export interface FixState {
  campaignType: string;
  campaignName: string;
  feedLabel: string | null;
  bidCapMicros: number | null;
  /** Country code of the target market, offered as a feed label suggestion. */
  marketCountryCode: string | null;
  adGroups: { id: string; name: string; cpcBidMicros: number | null }[];
}

const NAME_MAX = 120;
const FEED_LABEL = /^[A-Za-z0-9_-]{1,20}$/;
/** A bid per click above this is refused as a typing mistake (10,000 in account currency). */
export const MAX_BID_MICROS = 10_000 * 1_000_000;

/** `Name` -> `Name 2`, `Name 2` -> `Name 3`, kept inside the length limit and not already taken. */
export function nextFreeName(name: string, taken: readonly string[]): string {
  const base = name.replace(/\s+\d+$/, "").trim() || name;
  const used = new Set(taken.map((t) => t.toLowerCase()));
  for (let n = 2; n < 1000; n += 1) {
    const suffix = ` ${n}`;
    const candidate = `${base.slice(0, NAME_MAX - suffix.length)}${suffix}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return name;
}

/** The proposals a set of issues allows. Issues no rule covers produce none (the AI explains those). */
export function proposeFixes(issues: readonly RefusalIssue[], state: FixState): FixProposal[] {
  const out: FixProposal[] = [];

  if (issues.some((i) => i.code === "DUPLICATE_CAMPAIGN_NAME")) {
    const name = nextFreeName(state.campaignName, [state.campaignName]);
    out.push({
      id: "rename_campaign",
      title: "Give the campaign a new name",
      why: "An account keeps the name of every campaign it ever had, even a removed one, and will not accept the same name twice.",
      summary: [`Rename the campaign from “${state.campaignName}” to “${name}”.`],
      changes: [{ kind: "rename_campaign", name }],
      input: null,
    });
  }

  const dupGroups = [...new Set(issues.filter((i) => i.code === "DUPLICATE_ADGROUP_NAME" && i.adGroupName).map((i) => i.adGroupName as string))];
  if (dupGroups.length > 0) {
    const taken = state.adGroups.map((g) => g.name);
    const changes: FixChange[] = [];
    const summary: string[] = [];
    for (const group of state.adGroups.filter((g) => dupGroups.includes(g.name))) {
      const name = nextFreeName(group.name, taken);
      taken.push(name);
      changes.push({ kind: "rename_ad_group", adGroupId: group.id, name });
      summary.push(`Rename ad group “${group.name}” to “${name}”.`);
    }
    if (changes.length > 0) {
      out.push({
        id: "rename_ad_groups",
        title: "Give the repeated ad groups their own names",
        why: "Two ad groups in one campaign cannot share a name.",
        summary,
        changes,
        input: null,
      });
    }
  }

  const missingFeedLabel =
    state.campaignType === "shopping" &&
    !state.feedLabel?.trim() &&
    issues.some((i) => i.field === "feed_label" || (i.part === "campaign" && i.code === "REQUIRED" && i.field === "shopping_setting"));
  if (missingFeedLabel) {
    out.push({
      id: "set_feed_label",
      title: "Add your product feed label",
      why: "Google needs to know which products to show.",
      summary: ["Save the feed label you enter below on this campaign."],
      changes: [],
      input: { field: "feed_label", label: "Product feed label", placeholder: "IN", suggestion: state.marketCountryCode },
    });
  }

  const bidGroups = [
    ...new Set(
      issues
        .filter((i) => i.field === "cpc_bid_micros" && i.part === "listing_group")
        .map((i) => i.adGroupName)
        .filter((n): n is string => n !== null),
    ),
  ];
  const groupsToBid = state.adGroups.filter((g) => bidGroups.includes(g.name));
  if (state.campaignType === "shopping" && groupsToBid.length > 0) {
    out.push({
      id: "set_ad_group_bid",
      title: `Set a bid per click for ${groupsToBid.length === 1 ? "this ad group" : `these ${groupsToBid.length} ad groups`}`,
      why: "A bid per click is the most you will pay when someone clicks a product. Google needs one on each group of products.",
      summary: groupsToBid.map((g) => `Set the bid per click for ad group “${g.name}”.`),
      changes: [],
      input: { field: "bid", label: "Bid per click (in your account's currency)", suggestionMicros: state.bidCapMicros },
      adGroupIds: groupsToBid.map((g) => g.id),
    });
  }

  return out;
}

/** The changes a proposal becomes once the person has answered its input. */
export function changesFromInput(proposal: FixProposal, answer: string): { ok: true; changes: FixChange[] } | { ok: false; message: string } {
  const input = proposal.input;
  if (!input) return { ok: true, changes: proposal.changes };
  const text = answer.trim();
  if (input.field === "feed_label") {
    if (!FEED_LABEL.test(text)) return { ok: false, message: "Use up to 20 letters, numbers, - or _ (for example IN)." };
    return { ok: true, changes: [{ kind: "set_feed_label", label: text }] };
  }
  const amount = Number(text);
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, message: "Enter a bid per click greater than zero." };
  const micros = Math.round(amount * 1_000_000);
  if (micros > MAX_BID_MICROS) return { ok: false, message: "That bid per click looks too high. Check the number." };
  return { ok: true, changes: (proposal.adGroupIds ?? []).map((adGroupId) => ({ kind: "set_ad_group_bid" as const, adGroupId, bidMicros: micros })) };
}

/** Re-checks changes received from a client against the real saved state. Returns the reason, or null. */
export function validateChanges(changes: readonly FixChange[], state: FixState): string | null {
  if (changes.length === 0) return "There is nothing to apply.";
  if (changes.length > 50) return "That is too many changes at once.";
  const groupIds = new Set(state.adGroups.map((g) => g.id));
  const finalNames = new Map(state.adGroups.map((g) => [g.id, g.name.toLowerCase()]));
  for (const change of changes) {
    switch (change.kind) {
      case "rename_campaign":
        if (!change.name.trim() || change.name.length > NAME_MAX) return "The campaign name must be 1 to 120 characters.";
        break;
      case "rename_ad_group":
        if (!groupIds.has(change.adGroupId)) return "That ad group is not part of this campaign.";
        if (!change.name.trim() || change.name.length > NAME_MAX) return "An ad group name must be 1 to 120 characters.";
        finalNames.set(change.adGroupId, change.name.trim().toLowerCase());
        break;
      case "set_feed_label":
        if (state.campaignType !== "shopping") return "Only a Shopping campaign has a feed label.";
        if (!FEED_LABEL.test(change.label)) return "A feed label is up to 20 letters, numbers, - or _.";
        break;
      case "set_ad_group_bid":
        if (!groupIds.has(change.adGroupId)) return "That ad group is not part of this campaign.";
        if (!Number.isInteger(change.bidMicros) || change.bidMicros <= 0 || change.bidMicros > MAX_BID_MICROS) {
          return "A bid per click must be greater than zero and not unreasonably high.";
        }
        break;
    }
  }
  // Renames must leave every ad group with a different name.
  const seen = new Set<string>();
  for (const name of finalNames.values()) {
    if (seen.has(name)) return "Two ad groups would end up with the same name.";
    seen.add(name);
  }
  return null;
}
