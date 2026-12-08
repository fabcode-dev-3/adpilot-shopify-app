import { timingSafeEqual } from "node:crypto";

// ─────────────────────────────────────────────────────────────────────────────
// The cron bearer check (spec §3.6.2), and it is deliberately NOT the
// reference's version.
//
// `google-adsPilot` writes, in four cron routes:
//
//     if (auth !== `Bearer ${process.env.CRON_SECRET}`) return 401;
//
// Two problems, and the second is the serious one:
//
//   1. A `!==` on strings short-circuits at the first differing byte, so its
//      timing leaks a prefix. Marginal for a high-entropy secret over the
//      internet — and free to fix.
//   2. WHEN `CRON_SECRET` IS UNSET, that template produces the literal
//      `"Bearer undefined"` — so anyone who sends that header authenticates. A
//      misconfigured deployment does not fail closed; it ships an open endpoint
//      that enumerates every Workspace. This project refuses when the secret is
//      absent or implausibly short, and says which.
//
// AND THE ROUTE MUST BE IN `proxy.ts`'s PUBLIC LIST. CLAUDE.md records the
// reference shipping `/api/cron/pacing` missing from it: Vercel Cron
// authenticates with a bearer header, `auth()` does not recognise it, so the
// request was redirected to /login and THE ROUTE'S OWN SECRET CHECK NEVER RAN.
// Listing the path is not a relaxation — this comparison stays the gate.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Short enough to be brute-forced is not a secret. 24 characters is well below
 * anything a generator produces and well above anything typed by hand, so it
 * catches a placeholder without rejecting a real value.
 */
export const MIN_CRON_SECRET_LENGTH = 24;

export type CronAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 503; code: "not_configured" | "secret_too_short" | "bad_token"; message: string };

export function checkCronAuth(authorizationHeader: string | null): CronAuthResult {
  const secret = process.env.CRON_SECRET;

  if (typeof secret !== "string" || secret.length === 0) {
    // 503, NOT 401. The caller's credential is not the problem — the server is
    // misconfigured, and answering 401 would send an operator hunting for a
    // wrong secret instead of a missing one.
    return {
      ok: false,
      status: 503,
      code: "not_configured",
      message:
        "CRON_SECRET is not configured, so this endpoint refuses every request. It does " +
        "not fall back to an unauthenticated mode.",
    };
  }

  if (secret.length < MIN_CRON_SECRET_LENGTH) {
    return {
      ok: false,
      status: 503,
      code: "secret_too_short",
      message: `CRON_SECRET is shorter than ${MIN_CRON_SECRET_LENGTH} characters and was refused.`,
    };
  }

  const expected = Buffer.from(`Bearer ${secret}`, "utf8");
  const presented = Buffer.from(authorizationHeader ?? "", "utf8");

  // `timingSafeEqual` THROWS on a length mismatch, which would itself be a
  // timing signal and an unhandled exception. Compared first, and the length is
  // not a secret — it is the same for every request.
  const equal =
    presented.length === expected.length && timingSafeEqual(presented, expected);

  if (!equal) {
    return {
      ok: false,
      status: 401,
      code: "bad_token",
      // One message for a missing header, a malformed one and a wrong secret.
      // A caller that could tell them apart could probe the shape.
      message: "Unauthorized.",
    };
  }

  return { ok: true };
}
