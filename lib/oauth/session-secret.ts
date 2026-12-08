// The key that signs OAuth state. Ported from ../adpilot-saas/lib/oauth/session-secret.ts
// (Phase 6). CHANGED: there is no NextAuth here (S13), so the SaaS fallback to
// `NEXTAUTH_SECRET` is gone. `OAUTH_STATE_SECRET` is this app's own, newly generated value
// (never the SaaS one) and it is required.
export function loadOAuthStateSecret(env: NodeJS.ProcessEnv = process.env): string {
  const dedicated = env.OAUTH_STATE_SECRET?.trim();
  if (dedicated && dedicated.length >= 16) return dedicated;
  throw new Error("No OAuth state signing secret. Set OAUTH_STATE_SECRET to a value of at least 16 characters.");
}
