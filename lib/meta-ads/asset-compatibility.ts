// ─────────────────────────────────────────────────────────────────────────────
// CAN THIS AD ACCOUNT RUN ADS FROM THIS PAGE? Pure — the reads are elsewhere
// (`asset-check.ts`); this decides, from Meta's own answers only.
//
// ── WHAT WAS MEASURED, AND WHY THE RULES ARE THESE (2026-09-25) ──
//
// The failing selection was ad account `Pixelfex_ads` (Business 2076877153266896)
// with Page `Pixelfex` (owned by a DIFFERENT Business, 2977466162450254 — both
// named "Pixelfex Art"). A name check would call that incompatible and be WRONG:
// Business 2076877153266896 lists the Page in its `client_pages`, i.e. it was
// shared with the ad account's Business, which is exactly how an agency runs
// ads for a client's Page. And a validate-only ad creative was refused
// (#200/1487194) for the SAME-business Page too — while the ad account reported
// `account_status: 3` (UNSETTLED) with an outstanding balance. So:
//
//   · the Page relationship is judged from Meta's relationship edges
//     (`promote_pages`, the Business's `owned_pages` / `client_pages`) and the
//     user's `tasks` on the Page — never from names;
//   · the ad account's status is its own, separate blocker.
//
// A read that FAILED is not a finding: the verdict is `unconfirmed`, which warns
// and never blocks. Meta's own validate-only pass still runs after this.
// ─────────────────────────────────────────────────────────────────────────────

export interface BusinessRef {
  id: string;
  name: string | null;
}

export interface AccountFacts {
  accountId: string;
  name: string | null;
  status: number | null;
  business: BusinessRef | null;
}

export interface PageFacts {
  id: string;
  name: string | null;
  business: BusinessRef | null;
  /** Null when Meta did not report them — unknown, not "none". */
  tasks: readonly string[] | null;
}

/** Meta's relationship edges. Each is null when its read failed. */
export interface RelationshipFacts {
  /** `act_<id>/promote_pages`. */
  promotablePageIds: ReadonlySet<string> | null;
  /** The ad account's Business: `owned_pages`. Null also for a personal account. */
  businessOwnedPageIds: ReadonlySet<string> | null;
  /** The ad account's Business: `client_pages` (partner access). */
  businessClientPageIds: ReadonlySet<string> | null;
}

// ── the ad account's own status ─────────────────────────────────────────────

export interface AccountStatusVerdict {
  status: number;
  label: string;
  blocking: boolean;
  message: string;
}

const BILLING = "In Meta Ads Manager, open Billing for this ad account and settle the balance, then check again.";

/**
 * Meta's documented `account_status` values. A value missing from this table
 * is NAMED, not diagnosed — it warns rather than blocks, because this app does
 * not know what it means.
 */
const ACCOUNT_STATUS: Readonly<Record<number, { label: string; blocking: boolean; message: string }>> = {
  1: { label: "Active", blocking: false, message: "" },
  201: { label: "Active", blocking: false, message: "" },
  2: {
    label: "Disabled",
    blocking: true,
    message: "Meta has disabled this ad account, so it cannot run ads. Check Account Quality in Meta for the reason, or choose another ad account.",
  },
  3: {
    label: "Unsettled — unpaid balance",
    blocking: true,
    message: `Meta reports this ad account as unsettled: it has an unpaid balance, and Meta will not create or run ads on it until that is paid. ${BILLING}`,
  },
  7: {
    label: "Pending risk review",
    blocking: true,
    message: "Meta is reviewing this ad account and will not run ads on it until the review ends. Check Account Quality in Meta, or choose another ad account.",
  },
  8: {
    label: "Pending settlement",
    blocking: true,
    message: `Meta reports a payment on this ad account is pending settlement, and ads will not run until it clears. ${BILLING}`,
  },
  9: {
    label: "In grace period",
    blocking: false,
    message: "Meta reports this ad account is in a billing grace period. Ads can still run, but settle the balance soon or Meta will stop them.",
  },
  100: {
    label: "Pending closure",
    blocking: true,
    message: "This ad account is being closed on Meta and cannot run new ads. Choose another ad account.",
  },
  101: { label: "Closed", blocking: true, message: "This ad account is closed on Meta and cannot run ads. Choose another ad account." },
  202: { label: "Closed", blocking: true, message: "This ad account is closed on Meta and cannot run ads. Choose another ad account." },
};

export function accountStatusVerdict(status: number | null): AccountStatusVerdict | null {
  if (status === null) return null;
  const known = ACCOUNT_STATUS[status];
  if (known) return { status, ...known };
  return {
    status,
    label: `Status ${status}`,
    blocking: false,
    message: `Meta reports account status ${status} for this ad account, which AutoAds AI does not recognise. Check the account in Meta Ads Manager before launching.`,
  };
}

// ── the Page against the ad account ─────────────────────────────────────────

export type PageRelationship =
  | "same_business"
  | "shared_with_account_business"
  | "personal_account"
  | "promotable"
  | "page_cannot_advertise"
  | "not_promotable"
  | "different_business"
  | "no_business_relationship"
  | "unknown";

export interface PageCompatibility {
  pageId: string;
  verdict: "compatible" | "incompatible" | "unconfirmed";
  relationship: PageRelationship;
  message: string;
}

function businessLabel(b: BusinessRef): string {
  return `${b.name ?? "Unnamed business"} (${b.id})`;
}

export function pageCompatibility(account: AccountFacts, page: PageFacts, facts: RelationshipFacts): PageCompatibility {
  const base = { pageId: page.id };
  const pageName = page.name ?? page.id;

  // 1. The user's own role on the Page. An ad runs FROM the Page.
  if (page.tasks !== null && !page.tasks.includes("ADVERTISE")) {
    return {
      ...base,
      verdict: "incompatible",
      relationship: "page_cannot_advertise",
      message: `Your Facebook account cannot advertise for "${pageName}" — its role on the Page does not include advertising. Ask a Page admin for the Advertise task, or choose another Page.`,
    };
  }

  // 2. Meta's own list of Pages this ad account can promote.
  //
  // ONLY A NON-EMPTY LIST IS EVIDENCE (changed 2026-12-11, user-approved). MEASURED live
  // on 2026-12-11: `promote_pages` answered an EMPTY list for all three ad accounts of a
  // connected user — including an ad account whose own Business owns the Page and has it in
  // the same Business asset group, and a personal ad account. An edge that is empty for
  // every account says nothing about any one Page, so an empty list is treated like an
  // unreadable one: it does not block, and the Business relationship edges below decide.
  // Meta's own validate-only pass still runs before anything is created. A list that has
  // entries but omits this Page is still Meta saying "not this one".
  if (facts.promotablePageIds !== null && facts.promotablePageIds.size > 0 && !facts.promotablePageIds.has(page.id)) {
    return {
      ...base,
      verdict: "incompatible",
      relationship: "not_promotable",
      message: `Meta says this ad account cannot promote "${pageName}". Choose a Page this ad account can advertise for, or give its Business access to the Page in Meta Business settings.`,
    };
  }

  const accountBusiness = account.business;
  if (accountBusiness) {
    // 3a. Same owner.
    if (page.business?.id === accountBusiness.id || facts.businessOwnedPageIds?.has(page.id)) {
      return { ...base, verdict: "compatible", relationship: "same_business", message: `Both belong to ${businessLabel(accountBusiness)}.` };
    }
    // 3b. Shared: the Page is a CLIENT page of the ad account's Business.
    if (facts.businessClientPageIds?.has(page.id)) {
      return {
        ...base,
        verdict: "compatible",
        relationship: "shared_with_account_business",
        message: `The Page is owned by ${page.business ? businessLabel(page.business) : "another business"} and shared with ${businessLabel(accountBusiness)}, which owns this ad account.`,
      };
    }
    // 3c. Both edges were read and neither lists it: no relationship.
    if (facts.businessOwnedPageIds !== null && facts.businessClientPageIds !== null) {
      return page.business
        ? {
            ...base,
            verdict: "incompatible",
            relationship: "different_business",
            message: `"${pageName}" belongs to ${businessLabel(page.business)}, but this ad account belongs to ${businessLabel(accountBusiness)}, and the Page has not been shared with it. Choose a Page from ${businessLabel(accountBusiness)}, or in Meta Business settings share the Page with that business.`,
          }
        : {
            ...base,
            verdict: "incompatible",
            relationship: "no_business_relationship",
            message: `"${pageName}" is not in any Meta business, and it has not been added to ${businessLabel(accountBusiness)}, which owns this ad account. Add the Page to that business in Meta Business settings, or choose another Page.`,
          };
    }
    return {
      ...base,
      verdict: "unconfirmed",
      relationship: "unknown",
      message: `AutoAds AI could not read which Pages ${businessLabel(accountBusiness)} can use, so this pairing is not confirmed. Meta will still check it before anything is created.`,
    };
  }

  // 4. A personal ad account (no Business). Meta's promote list is the answer.
  if (facts.promotablePageIds?.has(page.id)) {
    return { ...base, verdict: "compatible", relationship: "personal_account", message: "A personal ad account that Meta says can promote this Page." };
  }
  return {
    ...base,
    verdict: "unconfirmed",
    relationship: "unknown",
    message: "AutoAds AI could not confirm this ad account can promote this Page. Meta will still check it before anything is created.",
  };
}

// ── the launch preflight's findings ─────────────────────────────────────────

export interface AssetFinding {
  kind: "account_status" | "page_relationship" | "page_not_available";
  field: string;
  problem: string;
  blocking: boolean;
}

export function assetFindings(input: {
  account: AccountFacts;
  page: PageFacts | null;
  pageId: string;
  facts: RelationshipFacts;
}): AssetFinding[] {
  const findings: AssetFinding[] = [];
  const status = accountStatusVerdict(input.account.status);
  if (status && status.message) {
    findings.push({ kind: "account_status", field: `Ad account status — ${status.label}`, problem: status.message, blocking: status.blocking });
  }
  if (!input.page) {
    findings.push({
      kind: "page_not_available",
      field: "Facebook Page",
      problem: "The Facebook Page this campaign uses is not one your Meta connection can use any more. Choose a Page again on the Meta connection screen.",
      blocking: true,
    });
    return findings;
  }
  const pair = pageCompatibility(input.account, input.page, input.facts);
  if (pair.verdict !== "compatible") {
    findings.push({
      kind: "page_relationship",
      field: "Facebook Page and ad account",
      problem: pair.message,
      blocking: pair.verdict === "incompatible",
    });
  }
  return findings;
}
