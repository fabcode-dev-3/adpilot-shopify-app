import { listBusinessPageIds, listPages, listPromotablePageIds, readAdAccount, type MetaAdAccount, type MetaApiResult, type MetaPage } from "./api";
import {
  accountStatusVerdict,
  assetFindings,
  pageCompatibility,
  type AccountStatusVerdict,
  type AssetFinding,
  type PageCompatibility,
  type RelationshipFacts,
} from "./asset-compatibility";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD-ACCOUNT / PAGE CHECK, READ LIVE FROM META. TRANSIENT: nothing read
// here is stored — the business ids and relationship edges are read for this
// decision and discarded, like the picker's own lists (§3.5.2).
//
// Every read goes through the named Graph functions in `api.ts` (the one
// metered door). A read that fails leaves its fact `null`, which the pure rules
// treat as UNCONFIRMED — a warning, never a blocker.
// ─────────────────────────────────────────────────────────────────────────────

export interface AssetCheckPorts {
  readAdAccount: (workspaceId: string, adAccountId: string) => Promise<MetaApiResult<MetaAdAccount>>;
  listPages: (workspaceId: string) => Promise<MetaApiResult<MetaPage[]>>;
  listPromotablePageIds: (workspaceId: string, adAccountId: string) => Promise<MetaApiResult<string[]>>;
  listBusinessPageIds: (workspaceId: string, businessId: string, relation: "owned_pages" | "client_pages") => Promise<MetaApiResult<string[]>>;
}

export const productionAssetCheckPorts: AssetCheckPorts = { readAdAccount, listPages, listPromotablePageIds, listBusinessPageIds };

const asSet = (result: MetaApiResult<string[]>): ReadonlySet<string> | null => (result.ok ? new Set(result.value) : null);

async function relationshipFacts(ports: AssetCheckPorts, workspaceId: string, account: MetaAdAccount): Promise<RelationshipFacts> {
  const businessId = account.business?.id ?? null;
  const [promotable, owned, client] = await Promise.all([
    ports.listPromotablePageIds(workspaceId, account.id),
    businessId ? ports.listBusinessPageIds(workspaceId, businessId, "owned_pages") : Promise.resolve(null),
    businessId ? ports.listBusinessPageIds(workspaceId, businessId, "client_pages") : Promise.resolve(null),
  ]);
  return {
    promotablePageIds: asSet(promotable),
    businessOwnedPageIds: owned ? asSet(owned) : null,
    businessClientPageIds: client ? asSet(client) : null,
  };
}

export type AssetCheck =
  | {
      ok: true;
      account: MetaAdAccount;
      page: MetaPage | null;
      pair: PageCompatibility | null;
      findings: AssetFinding[];
      /** Blocking findings only — what stops a launch. */
      blockers: AssetFinding[];
    }
  /** The ad account itself could not be read. Not a finding — Meta's own check still runs. */
  | { ok: false; message: string };

/** The launch preflight: the SAVED ad account and Page, as Meta reports them now. */
export async function checkMetaAssets(
  input: { workspaceId: string; adAccountId: string; pageId: string },
  ports: AssetCheckPorts = productionAssetCheckPorts,
): Promise<AssetCheck> {
  const account = await ports.readAdAccount(input.workspaceId, input.adAccountId);
  if (!account.ok) return { ok: false, message: account.message };

  const [pages, facts] = await Promise.all([ports.listPages(input.workspaceId), relationshipFacts(ports, input.workspaceId, account.value)]);
  // A failed Page list is unconfirmed, not "the Page is gone".
  const page = pages.ok ? (pages.value.find((p) => p.id === input.pageId) ?? null) : { id: input.pageId, name: null, business: null, tasks: null };
  const findings = assetFindings({ account: account.value, page, pageId: input.pageId, facts });
  return {
    ok: true,
    account: account.value,
    page,
    pair: page ? pageCompatibility(account.value, page, facts) : null,
    findings,
    blockers: findings.filter((f) => f.blocking),
  };
}

export interface PickerCompatibility {
  adAccountId: string;
  business: MetaAdAccount["business"];
  status: AccountStatusVerdict | null;
  pages: PageCompatibility[];
}

/** The picker: one ad account against every Page the connection can use. */
export async function pickerCompatibility(
  input: { workspaceId: string; account: MetaAdAccount; pages: readonly MetaPage[] },
  ports: AssetCheckPorts = productionAssetCheckPorts,
): Promise<PickerCompatibility> {
  const facts = await relationshipFacts(ports, input.workspaceId, input.account);
  return {
    adAccountId: input.account.id,
    business: input.account.business,
    status: accountStatusVerdict(input.account.status),
    pages: input.pages.map((page) => pageCompatibility(input.account, page, facts)),
  };
}
