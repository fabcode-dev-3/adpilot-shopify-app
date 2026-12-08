// ─────────────────────────────────────────────────────────────────────────────
// MERCHANT CENTER DETECTION for the Workspace's SELECTED Google Ads customer.
//
// PURE: no I/O, no DB, no clock. The two reads are injected, which is what makes
// every branch below testable without Google.
//
// TWO SOURCES, AND WHAT EACH IS ALLOWED TO CLAIM:
//
//   1. THE ADS-SIDE LINK — `product_link` rows of type MERCHANT_CENTER on the
//      selected customer (Google Ads API, `adwords` scope — the grant every
//      Google connection already has). This is the ONLY source that may say
//      "this Merchant Center is linked to this Ads account", and it is what
//      Shopping and Performance Max actually need. Verified against
//      googleapis' own `v25/resources/product_link.proto` (register item V5).
//
//   2. THE MERCHANT API ACCOUNT LIST — `GET merchantapi/accounts/v1/accounts`
//      (`content` scope — the SEPARATE, incremental grant, D3). It supplies the
//      real account NAME, and says whether the login that granted feed access
//      can read the account. It is read ONLY when that grant exists: a call
//      that can only fail is a call not made.
//
// NEVER INVENTED. Every id offered here came out of one of those two reads. A
// row with no parseable id is dropped, never repaired, and nothing is
// synthesised to fill an empty list.
//
// A FAILED READ IS NEVER A FINDING. A failed link read is `unreadable` — never
// `none_linked` — because "we could not ask Google" and "this Ads account has
// no Merchant Center" are different facts with different fixes. `none_linked`
// is reachable ONLY from a link read that SUCCEEDED and returned nothing.
// ─────────────────────────────────────────────────────────────────────────────

/** The outcome of the Ads-side `product_link` read. */
export type LinkedMerchantRead =
  | { ok: true; merchantCenterIds: string[] }
  | { ok: false; reason: string; needsReconnect: boolean };

export interface MerchantAccountSummary {
  merchantCenterId: string;
  /** Merchant Center's own display name, or null when it returned none. */
  name: string | null;
}

/** The outcome of the Merchant API account-list read. */
export type MerchantAccountsRead =
  /** No `content` grant — the list was not requested. Not a failure. */
  | { status: "not_granted" }
  /**
   * `complete: false` means Google said there were more pages than we read, so
   * an account's ABSENCE from `accounts` proves nothing.
   */
  | { status: "ok"; accounts: MerchantAccountSummary[]; complete: boolean }
  | { status: "failed"; reason: string; needsReconnect: boolean };

export interface MerchantCenterCandidate {
  merchantCenterId: string;
  name: string | null;
  /**
   * `true`  — Google Ads reports this account linked to the selected customer.
   * `false` — the link read SUCCEEDED and this account is not among the links.
   * `null`  — the link read failed; nothing is concluded.
   */
  linkedToAdsAccount: boolean | null;
  /**
   * Can the login that granted product-feed access read this account?
   * `null` whenever that was not established (no grant, a failed read, or an
   * incomplete list).
   */
  feedReadable: boolean | null;
  selectable: boolean;
  /** Non-null on EXACTLY the unselectable candidates. Rendered visibly. */
  reason: string | null;
  /** A caveat on a selectable candidate, or null. */
  note: string | null;
}

export type MerchantDetectionState = "found" | "none_linked" | "unreadable";

export interface MerchantDetection {
  /** The Ads customer this detection is FOR. A different customer is a different answer. */
  customerId: string;
  state: MerchantDetectionState;
  headline: string;
  detail: string;
  /** A credential is dead — a re-consent is the fix, not a retry. */
  needsReconnect: boolean;
  candidates: MerchantCenterCandidate[];
  /** Why names are missing, when they are. */
  namesNote: string | null;
  /** The Merchant Center id already recorded on the workspace, if any. */
  selected: {
    merchantCenterId: string;
    /** Is the recorded id among the accounts linked to THIS customer? null = unknown. */
    linkedToAdsAccount: boolean | null;
  } | null;
}

/**
 * Normalize a Merchant Center id: digits only. `accounts/123` (the Merchant
 * API's resource-name form) and spaced/dashed input are accepted. Returns null
 * for anything that is not a plausible id — never a "best guess".
 */
export function normalizeMerchantCenterId(raw: unknown): string | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : null;
  }
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^accounts\//, "").replace(/[\s-]/g, "");
  if (!/^[0-9]{1,20}$/.test(cleaned)) return null;
  // A leading-zero or all-zero value is not an id Google issues.
  if (/^0/.test(cleaned)) return null;
  return cleaned;
}

/**
 * Pull Merchant Center ids out of `product_link` GAQL rows.
 *
 * REST returns int64 as a STRING (`"5790336351"`), and a number is accepted
 * too. Rows of another link type, or with no parseable id, are DROPPED — never
 * repaired. Order is preserved; duplicates are removed.
 */
export function parseProductLinkRows(rows: readonly Record<string, unknown>[]): string[] {
  const ids: string[] = [];
  for (const row of rows) {
    const link = row.productLink;
    if (link === null || typeof link !== "object") continue;
    const l = link as { type?: unknown; merchantCenter?: unknown };
    if (l.type !== "MERCHANT_CENTER") continue;
    if (l.merchantCenter === null || typeof l.merchantCenter !== "object") continue;
    const id = normalizeMerchantCenterId(
      (l.merchantCenter as { merchantCenterId?: unknown }).merchantCenterId,
    );
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * Parse one page of `accounts.list`. Throws on a body that is not the expected
 * shape, so the transport reports `malformed_response` rather than "no accounts".
 */
export function parseMerchantAccountsPage(payload: unknown): {
  accounts: MerchantAccountSummary[];
  nextPageToken: string | null;
} {
  if (payload === null || typeof payload !== "object") {
    throw new Error("malformed Merchant API accounts response");
  }
  const page = payload as { accounts?: unknown; nextPageToken?: unknown };
  if (page.accounts !== undefined && !Array.isArray(page.accounts)) {
    throw new Error("malformed Merchant API accounts response");
  }

  const accounts: MerchantAccountSummary[] = [];
  for (const entry of (page.accounts as unknown[] | undefined) ?? []) {
    if (entry === null || typeof entry !== "object") continue;
    const a = entry as { accountId?: unknown; name?: unknown; accountName?: unknown };
    const id = normalizeMerchantCenterId(a.accountId) ?? normalizeMerchantCenterId(a.name);
    if (!id || accounts.some((x) => x.merchantCenterId === id)) continue;
    const name =
      typeof a.accountName === "string" && a.accountName.trim().length > 0
        ? a.accountName.trim()
        : null;
    accounts.push({ merchantCenterId: id, name });
  }

  return {
    accounts,
    nextPageToken:
      typeof page.nextPageToken === "string" && page.nextPageToken.length > 0
        ? page.nextPageToken
        : null,
  };
}

/** `1234567890` → `123-456-7890`, the form Google Ads shows. */
function formatAdsId(customerId: string): string {
  return /^\d{10}$/.test(customerId)
    ? `${customerId.slice(0, 3)}-${customerId.slice(3, 6)}-${customerId.slice(6)}`
    : customerId;
}

/**
 * Combine the two reads into one answer. Pure and total.
 */
export function combineMerchantDetection(input: {
  customerId: string;
  links: LinkedMerchantRead;
  accounts: MerchantAccountsRead;
  recordedMerchantCenterId: string | null;
}): MerchantDetection {
  const { customerId, links, accounts } = input;
  const ads = formatAdsId(customerId);

  const accountList = accounts.status === "ok" ? accounts.accounts : [];
  const nameOf = (id: string) =>
    accountList.find((a) => a.merchantCenterId === id)?.name ?? null;

  const feedReadableOf = (id: string): boolean | null => {
    if (accounts.status !== "ok") return null;
    if (accountList.some((a) => a.merchantCenterId === id)) return true;
    // Absent from an INCOMPLETE list proves nothing.
    return accounts.complete ? false : null;
  };

  const candidates: MerchantCenterCandidate[] = [];

  if (links.ok) {
    for (const id of links.merchantCenterIds) {
      const feedReadable = feedReadableOf(id);
      candidates.push({
        merchantCenterId: id,
        name: nameOf(id),
        linkedToAdsAccount: true,
        feedReadable,
        selectable: true,
        reason: null,
        note:
          feedReadable === false
            ? "Linked to this Ads account, but the Google login that granted product-feed " +
              "access cannot open this Merchant Center account, so its feed cannot be read yet. " +
              "Re-grant feed access with a login that can."
            : null,
      });
    }
    // Accounts the feed grant can see that are NOT linked to this customer.
    // Real accounts, shown so the merchant can tell why they are not offered —
    // but not selectable: Shopping needs the Ads↔Merchant link, and choosing an
    // unlinked account would only fail later, at the launch.
    for (const account of accountList) {
      if (links.merchantCenterIds.includes(account.merchantCenterId)) continue;
      candidates.push({
        merchantCenterId: account.merchantCenterId,
        name: account.name,
        linkedToAdsAccount: false,
        feedReadable: true,
        selectable: false,
        reason:
          `Not linked to Google Ads account ${ads}. Link it in Merchant Center ` +
          `(Settings → Apps & services → Google Ads), then check again.`,
        note: null,
      });
    }
  } else {
    // The link could not be read. Accounts the feed grant CAN see are still
    // real and may be chosen — but the link is unconfirmed, and we say so.
    for (const account of accountList) {
      candidates.push({
        merchantCenterId: account.merchantCenterId,
        name: account.name,
        linkedToAdsAccount: null,
        feedReadable: true,
        selectable: true,
        reason: null,
        note:
          `Its link to Google Ads account ${ads} could not be confirmed, because Google Ads ` +
          "could not be read just now. Choosing it records the ID without confirming the link.",
      });
    }
  }

  const linkedCount = candidates.filter((c) => c.linkedToAdsAccount === true).length;

  let namesNote: string | null = null;
  if (linkedCount > 0) {
    if (accounts.status === "not_granted") {
      namesNote =
        "Account names come from Merchant Center itself, which needs product-feed access — " +
        "not granted for this business. The IDs above are read from Google Ads.";
    } else if (accounts.status === "failed") {
      namesNote = `Account names could not be read from Merchant Center: ${accounts.reason}`;
    }
  }

  const recorded = input.recordedMerchantCenterId
    ? normalizeMerchantCenterId(input.recordedMerchantCenterId)
    : null;
  const selected = recorded
    ? {
        merchantCenterId: recorded,
        linkedToAdsAccount: links.ok ? links.merchantCenterIds.includes(recorded) : null,
      }
    : null;

  if (!links.ok) {
    return {
      customerId,
      state: "unreadable",
      headline: "Linked Merchant Center accounts could not be read",
      detail:
        `${links.reason} Nothing has been concluded — this does not mean Google Ads account ` +
        `${ads} has no Merchant Center. Search campaigns are unaffected.`,
      needsReconnect: links.needsReconnect,
      candidates,
      namesNote:
        accounts.status === "failed"
          ? `Merchant Center could not be read either: ${accounts.reason}`
          : null,
      selected,
    };
  }

  if (linkedCount === 0) {
    return {
      customerId,
      state: "none_linked",
      headline: "No Merchant Center linked to this Ads account",
      detail:
        `Google Ads account ${ads} has no linked Merchant Center account. That is fine for ` +
        "Search campaigns, which do not need one. Shopping and Performance Max do — link a " +
        "Merchant Center account to this Ads account first, then check again.",
      needsReconnect: accounts.status === "failed" && accounts.needsReconnect,
      candidates,
      namesNote:
        accounts.status === "failed"
          ? `Merchant Center could not be read for other accounts: ${accounts.reason}`
          : null,
      selected,
    };
  }

  return {
    customerId,
    state: "found",
    headline:
      linkedCount === 1
        ? "One Merchant Center account is linked"
        : `${linkedCount} Merchant Center accounts are linked`,
    detail:
      linkedCount === 1
        ? `Google Ads account ${ads} is linked to the Merchant Center account below. Choose ` +
          "it to use it for Shopping and Performance Max."
        : `Google Ads account ${ads} is linked to several Merchant Center accounts. Choose the ` +
          "one this business should use for Shopping and Performance Max.",
    needsReconnect: accounts.status === "failed" && accounts.needsReconnect,
    candidates,
    namesNote,
    selected,
  };
}

/**
 * Run both reads and combine them.
 *
 * The account list is requested ONLY when the `content` grant exists. A read
 * that throws is caught and reported as a failure — never as an empty list.
 */
export async function runMerchantDetection(input: {
  customerId: string;
  hasFeedGrant: boolean;
  recordedMerchantCenterId: string | null;
  readLinks: () => Promise<LinkedMerchantRead>;
  readAccounts: () => Promise<MerchantAccountsRead>;
}): Promise<MerchantDetection> {
  const [links, accounts] = await Promise.all([
    input.readLinks().catch(
      (): LinkedMerchantRead => ({
        ok: false,
        reason: "Google Ads could not be read.",
        needsReconnect: false,
      }),
    ),
    input.hasFeedGrant
      ? input.readAccounts().catch(
          (): MerchantAccountsRead => ({
            status: "failed",
            reason: "Merchant Center could not be read.",
            needsReconnect: false,
          }),
        )
      : Promise.resolve<MerchantAccountsRead>({ status: "not_granted" }),
  ]);

  return combineMerchantDetection({
    customerId: input.customerId,
    links,
    accounts,
    recordedMerchantCenterId: input.recordedMerchantCenterId,
  });
}

/**
 * May this id be recorded as the workspace's Merchant Center, from a FRESH
 * detection? The server re-detects on every selection rather than trusting the
 * picker, so an id the client made up — or one linked to a different Ads
 * account — cannot be recorded as verified.
 */
export function merchantSelectionVerdict(
  detection: MerchantDetection,
  merchantCenterId: string,
):
  | { ok: true; linkVerified: boolean }
  | { ok: false; reason: string } {
  const candidate = detection.candidates.find((c) => c.merchantCenterId === merchantCenterId);
  if (!candidate) {
    return {
      ok: false,
      reason:
        detection.state === "unreadable"
          ? "That account could not be confirmed because Google could not be read. Try again, " +
            "or enter the ID manually in settings."
          : "That Merchant Center account is not linked to this Google Ads account.",
    };
  }
  if (!candidate.selectable) {
    return { ok: false, reason: candidate.reason ?? "That account cannot be used." };
  }
  return { ok: true, linkVerified: candidate.linkedToAdsAccount === true };
}
