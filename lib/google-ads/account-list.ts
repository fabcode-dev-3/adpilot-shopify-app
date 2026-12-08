import { findGoogleConnection } from "../db/repo/connections";
import { withGoogleAccessToken } from "./credentials";
import { listAccessibleCustomers, loadDeveloperToken, formatCustomerId } from "./accounts";

// ─────────────────────────────────────────────────────────────────────────────
// The account picker's loader, callable from a SERVER COMPONENT.
//
// WHY THIS EXISTS: the picker's first version fetched from its own API route
// inside a `useEffect`, and lint refused it — `react-hooks/set-state-in-effect`
// flags setting state from an effect at all, not merely synchronously.
//
// The fix is the rule both reference projects arrived at independently: *"The
// page is a server component calling the assemblers directly … so there is no
// client fetch waterfall and no data fetching inside a React effect."* This is
// that assembler. The API route still exists and calls the same function, so
// there is ONE implementation and the two cannot drift.
//
// It also means the credential is never involved on the client at all: the
// server resolves it, calls Google, and passes down a list of ids.
// ─────────────────────────────────────────────────────────────────────────────

export interface PickerCustomer {
  customerId: string;
  display: string;
}

export interface AccountPickerData {
  /** Did the read succeed? `false` is NOT "no accounts" — see below. */
  readable: boolean;
  /** Non-null exactly when `readable` is false. */
  reason: string | null;
  needsReconnect: boolean;
  customers: PickerCustomer[];
  selected: string | null;
}

export type LoadPickerResult =
  | { ok: true; data: AccountPickerData }
  | { ok: false; status: 409; error: string };

/**
 * Load the accounts this Workspace's credential can reach.
 *
 * A FAILED READ IS NOT A FINDING. Every failure returns `readable: false` with
 * a reason — never an empty `customers` array, because an empty list asserts
 * "this Google account has no Ads accounts", which is a claim we have not
 * earned. The picker renders manual entry in that case.
 *
 * `workspaceId` must already be authorized by the caller.
 */
export async function loadAccountPickerData(
  workspaceId: string,
): Promise<LoadPickerResult> {
  const connection = await findGoogleConnection(workspaceId);

  if (!connection || !connection.refreshTokenEnc) {
    return {
      ok: false,
      status: 409,
      error: "Connect a Google account for this workspace first.",
    };
  }

  const selected = connection.customerId.length > 0 ? connection.customerId : null;

  // Optional since Google sunset developer tokens; sent when configured.
  const developerToken = loadDeveloperToken();

  const result = await withGoogleAccessToken(workspaceId, "refreshTokenEnc", (ctx) =>
    listAccessibleCustomers({ accessToken: ctx.accessToken, developerToken }),
  );

  if (!result.ok) {
    return {
      ok: true,
      data: {
        readable: false,
        reason: result.classified.message,
        needsReconnect: result.classified.requiresReconnect,
        customers: [],
        selected,
      },
    };
  }

  if (!result.value.ok) {
    return {
      ok: true,
      data: {
        readable: false,
        reason: result.value.classified.message,
        needsReconnect: result.value.classified.requiresReconnect,
        customers: [],
        selected,
      },
    };
  }

  return {
    ok: true,
    data: {
      readable: true,
      reason: null,
      needsReconnect: false,
      // TRANSIENT: rendered into a picker and discarded. Only the chosen id is
      // ever persisted (§3.5.2 item 14).
      customers: result.value.customers.map((c) => ({
        customerId: c.customerId,
        display: formatCustomerId(c.customerId),
      })),
      selected,
    },
  };
}
