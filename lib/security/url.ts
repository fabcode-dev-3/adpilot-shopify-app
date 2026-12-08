import { lookup } from "node:dns/promises";
import { blockedIpReason, describeIpBlockReason, type IpBlockReason } from "./ip";

// ─────────────────────────────────────────────────────────────────────────────
// assertPublicHttpUrl — the one validator every user-supplied URL passes,
// BEFORE it is fetched AND before it is persisted.
//
// Before it is PERSISTED as well as fetched, because a stored URL is a URL that
// something will eventually request. Validating only at the fetch means the bad
// value sits in the database until some later code path — a cron, a queue
// worker, a report — picks it up without checking.
//
// Applies to `Workspace.websiteUrl` now, and to `Pipeline.landingPageUrl` from
// Step 5.
//
// HONEST LIMITS, STATED RATHER THAN IMPLIED:
//
//  · Firecrawl performs its own egress. Validation there is about refusing to
//    ASK a third party to fetch an internal address — it is not a control over
//    our own network position, because the request does not leave from here.
//    The copy layer's own page reads (Step 5) DO leave from here, and that is
//    where this matters most.
//
//  · DNS REBINDING IS NOT FULLY MITIGATED. This resolves the host and checks
//    every returned address, but `fetch` resolves again independently, so a
//    record with a one-second TTL can answer differently for the two lookups.
//    Closing that needs a pinned-IP fetch (resolve once, connect to the address,
//    send the Host header), which Node's `fetch` does not expose. RECORDED AS A
//    RESIDUAL RISK rather than papered over — see the note in CLAUDE.md.
// ─────────────────────────────────────────────────────────────────────────────

export type UrlRejectionCode =
  | "empty"
  | "unparseable"
  | "scheme_not_https"
  | "has_credentials"
  | "port_not_allowed"
  | "host_is_ip"
  | "host_not_public"
  | "dns_failed"
  | "resolves_to_blocked_address";

export interface UrlRejection {
  ok: false;
  code: UrlRejectionCode;
  /** Safe to show a user. Names what was refused and why. */
  message: string;
}

export interface UrlAcceptance {
  ok: true;
  /** Normalized: lowercased host, no fragment, no trailing dot. */
  url: string;
  host: string;
  addresses: string[];
}

export type UrlCheck = UrlAcceptance | UrlRejection;

export class UnsafeUrlError extends Error {
  readonly code: UrlRejectionCode;
  constructor(rejection: UrlRejection) {
    super(rejection.message);
    this.name = "UnsafeUrlError";
    this.code = rejection.code;
  }
}

/** Only 443. A website on another port is not a case this product serves. */
const ALLOWED_PORTS = new Set(["", "443"]);

/**
 * The synchronous half: everything decidable without touching the network.
 *
 * Separated so a form can validate as the user types without issuing a DNS
 * query per keystroke, and so the shape rules are testable without a resolver.
 */
export function checkUrlShape(raw: string): UrlRejection | { ok: true; url: URL } {
  const trimmed = raw.trim();

  if (trimmed.length === 0) {
    return { ok: false, code: "empty", message: "Enter a website address." };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return {
      ok: false,
      code: "unparseable",
      message: "That is not a valid web address. It should look like https://example.com.",
    };
  }

  if (url.protocol !== "https:") {
    return {
      ok: false,
      code: "scheme_not_https",
      message:
        `Only https addresses are supported (this one uses "${url.protocol.replace(":", "")}").`,
    };
  }

  if (url.username.length > 0 || url.password.length > 0) {
    return {
      ok: false,
      code: "has_credentials",
      message: "Remove the username and password from the address.",
    };
  }

  if (!ALLOWED_PORTS.has(url.port)) {
    return {
      ok: false,
      code: "port_not_allowed",
      message: `Only the standard https port is supported (this one uses port ${url.port}).`,
    };
  }

  const host = url.hostname.toLowerCase().replace(/\.$/, "");

  // A literal IP is refused outright rather than range-checked. A public IP
  // would pass the range check, but a website address is a hostname, and
  // accepting literals means maintaining two code paths for no product benefit.
  // `URL` reports IPv6 literals in brackets.
  if (/^\[|^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) {
    return {
      ok: false,
      code: "host_is_ip",
      message: "Enter a domain name rather than an IP address.",
    };
  }

  // Must look like a public DNS name: at least one dot, and no trailing
  // single-label host (`localhost`, `intranet`, a container name).
  if (!host.includes(".") || host.endsWith(".local") || host.endsWith(".internal") || host === "localhost") {
    return {
      ok: false,
      code: "host_not_public",
      message: "Enter a public domain name.",
    };
  }

  url.hash = "";
  url.hostname = host;

  return { ok: true, url };
}

/**
 * The full check: shape, then DNS, then every returned address.
 *
 * `verbatim: true` and `all: true` are both load-bearing. `all` means a host
 * that resolves to one public and one private address is refused rather than
 * accepted on the first record; `verbatim` stops the resolver reordering
 * families and hiding one.
 */
export async function checkPublicHttpUrl(raw: string): Promise<UrlCheck> {
  const shape = checkUrlShape(raw);
  if (!shape.ok) return shape;

  const url = shape.url;
  const host = url.hostname;

  let records: { address: string; family: number }[];
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    return {
      ok: false,
      code: "dns_failed",
      message: `We could not look up "${host}". Check the address is correct and public.`,
    };
  }

  if (records.length === 0) {
    return {
      ok: false,
      code: "dns_failed",
      message: `"${host}" did not resolve to any address.`,
    };
  }

  // EVERY address must be acceptable, not just the first. A split-horizon or
  // deliberately mixed record set is exactly the case a first-record check misses.
  const blocked: { address: string; reason: IpBlockReason }[] = [];
  for (const record of records) {
    const family = record.family === 6 ? 6 : 4;
    const reason = blockedIpReason(record.address, family);
    if (reason) blocked.push({ address: record.address, reason });
  }

  if (blocked.length > 0) {
    const first = blocked[0];
    return {
      ok: false,
      code: "resolves_to_blocked_address",
      message:
        `"${host}" resolves to ${describeIpBlockReason(first.reason)}, which cannot be ` +
        "read from here. Enter a publicly reachable website.",
    };
  }

  return {
    ok: true,
    url: url.toString(),
    host,
    addresses: records.map((r) => r.address),
  };
}

/** The throwing form, for call sites with nothing to do but stop. */
export async function assertPublicHttpUrl(raw: string): Promise<UrlAcceptance> {
  const check = await checkPublicHttpUrl(raw);
  if (!check.ok) throw new UnsafeUrlError(check);
  return check;
}
