import { verifyGoogleConnection } from "../../google-ads/credentials";
import type { JobHandler } from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// Prove a Workspace's stored Google credential still works (spec §3.4 Verify).
//
// THIS IS THE JOB THAT EXERCISES THE CREDENTIAL BOUNDARY FROM A WORKER, and it
// is worth reading for that reason rather than for what it does:
//
//   · the PAYLOAD names an authorization — `"ads"` or `"merchant"` — and
//     nothing else. No token, no envelope, no field name (see
//     `JOB_GRANT_VALUES` for why not even the field name);
//   · the mapping from that selector to a database field happens HERE, in
//     application memory, never in Redis;
//   · `verifyGoogleConnection` resolves the connection by `workspaceId` and
//     decrypts inside lib/google-ads/credentials.ts — THE SAME FUNCTION A ROUTE
//     CALLS. §3.6.1: "One code path for credential resolution, not two."
//
// FAILURE ISOLATION IS THE OTHER HALF. A revoked credential classifies as
// `invalid_grant`, which `isTerminalFailure` treats as terminal, so it is NOT
// retried: one Workspace's dead token consumes one attempt and degrades one
// connection, rather than three attempts per cron run against an APP-LEVEL
// developer-token allowance every other Workspace shares.
//
// THE CLASSIFIED CODE IS ALL THAT SURVIVES. `verifyGoogleConnection` returns a
// `ClassifiedGoogleError` from the closed set; the provider's own text never
// reaches this file, the audit row, or the retry decision.
//
// NOT COUNTED AS A GOOGLE ADS API OPERATION. Verification mints an access token
// at Google's OAuth token endpoint; it is not an Ads API call, and counting it
// in the register-item-V1 operation total would inflate that figure with calls
// that do not consume the developer token's allowance. A metric that is wrong
// in our favour is worse than no metric, since V1 is an application we will
// make with these numbers.
// ─────────────────────────────────────────────────────────────────────────────

export const connectionVerifyHandler: JobHandler<"connection.verify"> = async (ctx) => {
  const field =
    ctx.payload.grantSelector === "ads" ? "refreshTokenEnc" : "merchantRefreshTokenEnc";

  const result = await verifyGoogleConnection(ctx.payload.workspaceId, field);

  if (!result.ok) {
    return {
      ok: false,
      // The boundary already degraded the connection's status and recorded the
      // code. This turns it into a retry decision.
      failure: { kind: "platform", code: result.classified.code },
      detail: {
        stage: "verify",
        grantSelector: ctx.payload.grantSelector,
        code: result.classified.code,
        requiresReconnect: result.classified.requiresReconnect,
      },
    };
  }

  return {
    ok: true,
    detail: {
      stage: "verify",
      grantSelector: ctx.payload.grantSelector,
      // The scope LIST, which is our own record of what was granted — not a
      // token and not a provider payload. §3.5.2 classes granted scopes as
      // PERSIST (plaintext config).
      grantedScopes: result.scopes,
    },
  };
};
