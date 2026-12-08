import { test } from "node:test";
import assert from "node:assert/strict";

import { authorizeJob, REDACT_BACKSTOP_WINDOW_MS, type JobGuardPorts } from "./guard";
import type { WorkspaceJobPayloadBase } from "./payload";
import type { WorkspaceAttrs, GoogleAdsConnectionAttrs } from "../db/models";

// ─────────────────────────────────────────────────────────────────────────────
// Ported from ../adpilot-saas/lib/queue/guard.test.ts and REWRITTEN IN PHASE 4 for the
// installation-based guard (see guard.ts):
//   · "soft-deleted" → "uninstalled"; `workspace.hard_delete` → `shop.redact`;
//   · the 7-day D11 window → the 25-day S5 backstop window (backstop trigger only);
//   · the ownership branch (`owner_changed`) is gone: the installation is the authority,
//     and the enqueuer's staff `sub` is provenance only. Its tests became one test that
//     asserts the staff id is NOT an authorization input.
// The connection branch and the "never decrypts / never names the tenant" tests are
// unchanged.
// ─────────────────────────────────────────────────────────────────────────────

const WS = "77777777-7777-4777-8777-777777777777";
const NOW = new Date("2026-09-20T12:00:00.000Z");

function workspace(overrides: Partial<WorkspaceAttrs> = {}): WorkspaceAttrs {
  return {
    _id: WS,
    shopDomain: "guard-test.myshopify.com",
    name: "Test",
    websiteUrl: "https://example.com",
    businessKind: "unknown",
    status: "active",
    installedAt: new Date("2026-01-01T00:00:00.000Z"),
    lastInstalledAt: new Date("2026-01-01T00:00:00.000Z"),
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    uninstalledAt: undefined,
    ...overrides,
  } as WorkspaceAttrs;
}

function connection(overrides: Record<string, unknown> = {}): GoogleAdsConnectionAttrs {
  return {
    _id: "conn-1",
    workspaceId: WS,
    customerId: "1234567890",
    status: "connected",
    refreshTokenEnc: { v: 1, keyVersion: 1, iv: "a", ciphertext: "b", tag: "c" },
    ...overrides,
  } as unknown as GoogleAdsConnectionAttrs;
}

function ports(overrides: Partial<JobGuardPorts> = {}): JobGuardPorts {
  return {
    findWorkspaceAnyState: async () => workspace(),
    findGoogleConnection: async () => connection(),
    ...overrides,
  };
}

function payload(overrides: Record<string, unknown> = {}): WorkspaceJobPayloadBase {
  return {
    workspaceId: WS,
    jobKey: "k",
    enqueuedAt: NOW.toISOString(),
    enqueuedByUserId: null,
    ...overrides,
  } as WorkspaceJobPayloadBase;
}

function redactPayload(trigger: "shop_redact" | "backstop", uninstalledAt: Date): WorkspaceJobPayloadBase {
  return payload({ trigger, uninstalledAt: uninstalledAt.toISOString() });
}

// ── the requirement ─────────────────────────────────────────────────────────

test("an INSTALLED store authorizes a job that needs no connection", async () => {
  const result = await authorizeJob(ports(), { jobType: "retention.sweep", payload: payload(), now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.connection, null, "no connection is resolved when unneeded");
});

test("THE WORKER REFUSES A JOB WHOSE WORKSPACE IS GONE (erased)", async () => {
  const result = await authorizeJob(ports({ findWorkspaceAnyState: async () => null }), {
    jobType: "retention.sweep",
    payload: payload(),
    now: NOW,
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "workspace_gone");
  assert.match(result.ok === false ? result.message : "", /erased/i);
});

test("S5: an UNINSTALLED store refuses every ordinary job type", async () => {
  for (const jobType of [
    "retention.sweep",
    "campaign.launch",
    "meta_campaign.launch",
    "creative.generate",
    "shopify.product_sync",
    "shopify.token_refresh",
    "shopify.product_refresh",
    "connection.verify",
  ] as const) {
    const result = await authorizeJob(
      ports({ findWorkspaceAnyState: async () => workspace({ uninstalledAt: NOW }) }),
      { jobType, payload: payload(), now: NOW },
    );
    assert.equal(result.ok === false && result.code, "workspace_uninstalled", jobType);
  }
});

// ── shop.redact INVERTS the liveness requirement ────────────────────────────

test("shop.redact (Shopify's shop/redact) runs on an uninstalled store with no window of ours", async () => {
  const uninstalledAt = new Date(NOW.getTime() - 48 * 60 * 60 * 1000);
  const result = await authorizeJob(
    ports({ findWorkspaceAnyState: async () => workspace({ uninstalledAt }) }),
    { jobType: "shop.redact", payload: redactPayload("shop_redact", uninstalledAt), now: NOW },
  );
  assert.equal(result.ok, true);
});

test("A REINSTALLED STORE ABORTS ITS OWN PENDING ERASURE", async () => {
  // A job can sit in the queue. Getting this backwards would erase a store that just
  // came back.
  const result = await authorizeJob(
    ports({ findWorkspaceAnyState: async () => workspace({ uninstalledAt: undefined }) }),
    { jobType: "shop.redact", payload: redactPayload("shop_redact", NOW), now: NOW },
  );
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "workspace_reinstalled");
  assert.match(result.ok === false ? result.message : "", /nothing was removed/i);
});

test("the BACKSTOP erasure is refused inside its 25-day window", async () => {
  const uninstalledAt = new Date(NOW.getTime() - REDACT_BACKSTOP_WINDOW_MS + 60_000);
  const result = await authorizeJob(
    ports({ findWorkspaceAnyState: async () => workspace({ uninstalledAt }) }),
    { jobType: "shop.redact", payload: redactPayload("backstop", uninstalledAt), now: NOW },
  );
  assert.equal(result.ok === false && result.code, "workspace_still_in_window");
});

test("the backstop window boundary is exactly 25 days (inside Shopify's 30)", async () => {
  assert.equal(REDACT_BACKSTOP_WINDOW_MS, 25 * 24 * 60 * 60 * 1000);
  assert.ok(REDACT_BACKSTOP_WINDOW_MS < 30 * 24 * 60 * 60 * 1000);

  const exactlyAtBoundary = new Date(NOW.getTime() - REDACT_BACKSTOP_WINDOW_MS);
  const result = await authorizeJob(
    ports({ findWorkspaceAnyState: async () => workspace({ uninstalledAt: exactlyAtBoundary }) }),
    { jobType: "shop.redact", payload: redactPayload("backstop", exactlyAtBoundary), now: NOW },
  );
  assert.equal(result.ok, true, "at exactly 25 days the window has elapsed");
});

test("the window is measured from the STORED uninstall time, not the payload's", async () => {
  // A payload is data, not a fact. A forged or stale `uninstalledAt` cannot open the
  // window early: the guard reads the Workspace row.
  const storedUninstalledAt = new Date(NOW.getTime() - 60_000);
  const claimed = new Date(NOW.getTime() - 2 * REDACT_BACKSTOP_WINDOW_MS);
  const result = await authorizeJob(
    ports({ findWorkspaceAnyState: async () => workspace({ uninstalledAt: storedUninstalledAt }) }),
    { jobType: "shop.redact", payload: redactPayload("backstop", claimed), now: NOW },
  );
  assert.equal(result.ok === false && result.code, "workspace_still_in_window");
});

// ── no ownership branch ─────────────────────────────────────────────────────

test("the enqueuing staff id is provenance only — never an authorization input", async () => {
  // Phase 4: the SaaS `owner_changed` refusal has no equivalent. Who may open the app is
  // decided by Shopify staff permissions, which a worker cannot ask about.
  for (const enqueuedByUserId of [null, "gid-staff-1", "someone-else"]) {
    const result = await authorizeJob(ports(), {
      jobType: "retention.sweep",
      payload: payload({ enqueuedByUserId }),
      now: NOW,
    });
    assert.equal(result.ok, true, String(enqueuedByUserId));
  }
});

// ── the connection branch ───────────────────────────────────────────────────

test("a job that needs Google is refused when nothing is connected", async () => {
  const result = await authorizeJob(ports({ findGoogleConnection: async () => null }), {
    jobType: "connection.verify",
    payload: payload(),
    now: NOW,
  });
  assert.equal(result.ok === false && result.code, "connection_absent");
});

test("a job that needs Google is refused when the credential was destroyed", async () => {
  // The disconnect path deletes `refreshTokenEnc` and keeps the document. A job
  // must be refused BEFORE the boundary is called, rather than surfacing as a
  // decrypt failure that would degrade the connection a second time.
  const result = await authorizeJob(
    ports({ findGoogleConnection: async () => connection({ refreshTokenEnc: undefined }) }),
    { jobType: "connection.verify", payload: payload(), now: NOW },
  );
  assert.equal(result.ok === false && result.code, "connection_no_credential");
  assert.match(result.ok === false ? result.message : "", /reconnected/i);
});

test("a connected store authorizes a Google job and hands over the connection", async () => {
  const result = await authorizeJob(ports(), {
    jobType: "connection.verify",
    payload: payload(),
    now: NOW,
  });
  assert.equal(result.ok, true);
  assert.ok(result.ok && result.connection, "the resolved connection should be handed over");
});

// ── what the guard never does ───────────────────────────────────────────────

test("THE GUARD NEVER DECRYPTS AND NEVER RETURNS PLAINTEXT", async () => {
  const result = await authorizeJob(ports(), {
    jobType: "connection.verify",
    payload: payload(),
    now: NOW,
  });
  assert.ok(result.ok);
  const refusal = await authorizeJob(
    ports({ findGoogleConnection: async () => connection({ refreshTokenEnc: undefined }) }),
    { jobType: "connection.verify", payload: payload(), now: NOW },
  );
  const blob = JSON.stringify(refusal);
  assert.equal(/ciphertext|plaintext|1\/\//.test(blob), false, blob);
});

test("a refusal message never carries a store name, domain or URL", async () => {
  // A refusal is logged and audited. A store's own name, domain and website are
  // tenant data and have no business in either.
  const named = workspace({
    name: "Merchant Secret Name",
    websiteUrl: "https://secret.example",
    shopDomain: "secret-shop.myshopify.com",
    uninstalledAt: NOW,
  });
  for (const jobType of ["retention.sweep", "shop.redact"] as const) {
    const result = await authorizeJob(ports({ findWorkspaceAnyState: async () => named }), {
      jobType,
      payload: redactPayload("backstop", NOW),
      now: NOW,
    });
    assert.equal(result.ok, false, jobType);
    const message = result.ok === false ? result.message : "";
    assert.equal(message.includes("Merchant Secret Name"), false);
    assert.equal(message.includes("secret.example"), false);
    assert.equal(message.includes("secret-shop"), false);
  }
});
