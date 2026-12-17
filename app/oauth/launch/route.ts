import { claimLaunchTicket } from "@/lib/db/repo/oauth-flows";
import { hashValue, nonceCookieHeader } from "@/lib/oauth/launch";

// ─────────────────────────────────────────────────────────────────────────────
// /oauth/launch?ticket=…  — THE TOP-LEVEL STEP OF S7 (Phase 6; see lib/oauth/launch.ts).
//
// Opened with `open(launchUrl, "_top")` from the embedded app. It:
//   1. claims the single-use, 60-second ticket ATOMICALLY (a second load gets nothing);
//   2. sets the first-party `HttpOnly; Secure; SameSite=Lax` cookie holding a HASH of
//      the flow's nonce, on this origin (= the redirect URI's origin);
//   3. 302s to the provider consent URL stored on the flow row.
//
// It authenticates nothing and reveals nothing: an unknown, used or expired ticket gets
// one plain sentence. The provider URL is checked against the two consent hosts this
// app uses, so a tampered row could not turn this into an open redirect.
// ─────────────────────────────────────────────────────────────────────────────

export const dynamic = "force-dynamic";

const CONSENT_HOSTS = new Set(["accounts.google.com", "www.facebook.com"]);
const TICKET = /^[A-Za-z0-9_-]{43}$/;

function refuse(): Response {
  return new Response(
    "This connection link has expired or was already used. Go back to AutoAds AI in your Shopify admin and select Connect again.",
    { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

export async function GET(request: Request) {
  const ticket = new URL(request.url).searchParams.get("ticket");
  if (!ticket || !TICKET.test(ticket)) return refuse();

  const claim = await claimLaunchTicket(hashValue(ticket), new Date());
  if (!claim.ok) return refuse();

  let target: URL;
  try {
    target = new URL(claim.authUrl);
  } catch {
    return refuse();
  }
  if (target.protocol !== "https:" || !CONSENT_HOSTS.has(target.hostname)) return refuse();

  const headers = new Headers({ Location: target.toString(), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  headers.append("Set-Cookie", nonceCookieHeader(claim.flow, claim.nonce));
  return new Response(null, { status: 302, headers });
}
