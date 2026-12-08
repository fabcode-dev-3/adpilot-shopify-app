import type { RecordFlowInput } from "../db/repo/oauth-flows";
import { issueOAuthState, OAUTH_STATE_TTL_SECONDS, type OAuthFlow } from "./state";
import { generateLaunchTicket, hashValue, launchUrlFor, LAUNCH_TICKET_TTL_SECONDS } from "./launch";

// ─────────────────────────────────────────────────────────────────────────────
// The shared tail of the Google and Meta `start` routes (S7, Phase 6).
//
// The SaaS start routes issued the state, wrote the flow row and returned the provider
// URL for `window.location`. Here the provider URL never reaches the browser: it is
// stored on the flow row, and the browser gets a 60-second single-use LAUNCH URL on the
// redirect URI's origin instead (lib/oauth/launch.ts). Everything the routes checked
// BEFORE this point (configuration, redirect URI, scopes, prerequisites) is unchanged.
//
// ORDER: the provider URL is built FIRST (it throws on a forbidden scope, before any
// row exists), then the row is written, then the launch URL is returned. A row that
// failed to write means no launch URL, so the merchant is never sent anywhere that
// cannot complete.
// ─────────────────────────────────────────────────────────────────────────────

export interface BeginFlowInput {
  workspaceId: string;
  shop: string;
  userId: string | null;
  flow: OAuthFlow;
  redirectUri: string;
  requestedScopes: readonly string[];
  /** Google: the PKCE verifier. Meta has no PKCE: a random value that is never used. */
  codeVerifier: string;
  /** Builds the provider consent URL from the signed state. May throw. */
  buildAuthUrl: (state: string) => string;
  secret: string;
  now: number;
}

export async function beginOAuthFlow(
  input: BeginFlowInput,
  record: (row: RecordFlowInput) => Promise<void>,
): Promise<{ launchUrl: string }> {
  const { state, payload } = issueOAuthState({
    workspaceId: input.workspaceId,
    shop: input.shop,
    userId: input.userId,
    flow: input.flow,
    secret: input.secret,
    now: input.now,
  });
  const authUrl = input.buildAuthUrl(state);
  const ticket = generateLaunchTicket();

  await record({
    nonce: payload.nonce,
    workspaceId: input.workspaceId,
    shopDomain: input.shop,
    userId: input.userId,
    flow: input.flow,
    codeVerifier: input.codeVerifier,
    redirectUri: input.redirectUri,
    requestedScopes: input.requestedScopes,
    authUrl,
    launchTicketHash: hashValue(ticket),
    launchTicketExpiresAt: new Date(input.now + LAUNCH_TICKET_TTL_SECONDS * 1000),
    expiresAt: new Date(input.now + OAUTH_STATE_TTL_SECONDS * 1000),
  });

  return { launchUrl: launchUrlFor(input.redirectUri, ticket) };
}
