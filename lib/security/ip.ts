// ─────────────────────────────────────────────────────────────────────────────
// Is this address one a server-side fetch is allowed to reach?
//
// PURE: no DNS, no I/O, no clock. The resolving half lives in ./url.ts; this is
// the part worth asserting on exhaustively, and a guard whose classification
// cannot be tested is not a guard.
//
// `Workspace.websiteUrl` and (later) `Pipeline.landingPageUrl` are
// user-supplied and are then fetched — by Firecrawl, and directly by the copy
// layer's own page reads. So they are an SSRF surface, and the interesting
// targets are not exotic: the cloud metadata endpoint, the loopback interface,
// and whatever else is reachable from inside the deployment's network.
// ─────────────────────────────────────────────────────────────────────────────

export type IpBlockReason =
  | "loopback"
  | "private"
  | "link_local"
  | "cgnat"
  | "unspecified"
  | "broadcast"
  | "multicast"
  | "reserved"
  | "cloud_metadata"
  | "unique_local"
  | "ipv4_mapped"
  | "unparseable";

/** The address every SSRF write-up starts with, and for good reason. */
export const CLOUD_METADATA_IPV4 = "169.254.169.254";

export function parseIpv4(value: string): number[] | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;

  const octets: number[] = [];
  for (const part of parts) {
    // Reject empty, non-numeric, and LEADING ZEROS. `0177.0.0.1` is octal for
    // 127.0.0.1 to some parsers and decimal 177 to others; a value two parsers
    // disagree about must not reach a fetch.
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets;
}

/** Why this IPv4 address is not fetchable, or null when it is fine. */
export function blockedIpv4Reason(value: string): IpBlockReason | null {
  const o = parseIpv4(value);
  if (!o) return "unparseable";
  const [a, b] = o;

  if (value === CLOUD_METADATA_IPV4) return "cloud_metadata";

  if (a === 0) return "unspecified"; // 0.0.0.0/8
  if (a === 127) return "loopback"; // 127.0.0.0/8
  if (a === 10) return "private"; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return "private"; // 172.16.0.0/12
  if (a === 192 && b === 168) return "private"; // 192.168.0.0/16
  if (a === 169 && b === 254) return "link_local"; // 169.254.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return "cgnat"; // 100.64.0.0/10
  if (a === 192 && b === 0) return "reserved"; // 192.0.0.0/24 + 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return "reserved"; // benchmarking
  if (a === 198 && b === 51) return "reserved"; // documentation
  if (a === 203 && b === 0) return "reserved"; // documentation
  if (a >= 224 && a <= 239) return "multicast"; // 224.0.0.0/4
  if (a >= 240) return "reserved"; // 240.0.0.0/4 + broadcast
  if (o.join(".") === "255.255.255.255") return "broadcast";

  return null;
}

/** Why this IPv6 address is not fetchable, or null when it is fine. */
export function blockedIpv6Reason(value: string): IpBlockReason | null {
  const raw = value.trim().replace(/^\[|\]$/g, "");
  const lower = raw.toLowerCase();

  if (lower.length === 0) return "unparseable";
  if (!/^[0-9a-f:.]+$/.test(lower)) return "unparseable";

  // Normalize the obvious equivalents rather than implementing full expansion:
  // the classification below keys on prefixes, and a partial expansion that got
  // a prefix wrong would be worse than refusing.
  if (lower === "::" || lower === "::0") return "unspecified";
  if (lower === "::1") return "loopback";

  // IPv4-mapped (::ffff:a.b.c.d) — classify by the embedded IPv4, because
  // ::ffff:127.0.0.1 reaches loopback exactly as 127.0.0.1 does.
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) {
    return blockedIpv4Reason(mapped[1]) ?? "ipv4_mapped";
  }
  if (/^::ffff:/.test(lower)) return "ipv4_mapped";

  if (/^fe[89ab]/.test(lower)) return "link_local"; // fe80::/10
  if (/^f[cd]/.test(lower)) return "unique_local"; // fc00::/7
  if (/^ff/.test(lower)) return "multicast"; // ff00::/8
  if (/^(2001:db8|64:ff9b|100:)/.test(lower)) return "reserved";

  return null;
}

/** Family-agnostic. `family` comes from the DNS resolver in ./url.ts. */
export function blockedIpReason(value: string, family: 4 | 6): IpBlockReason | null {
  return family === 4 ? blockedIpv4Reason(value) : blockedIpv6Reason(value);
}

export function describeIpBlockReason(reason: IpBlockReason): string {
  switch (reason) {
    case "cloud_metadata":
      return "the cloud instance metadata endpoint";
    case "loopback":
      return "a loopback address";
    case "private":
      return "a private network address";
    case "link_local":
      return "a link-local address";
    case "cgnat":
      return "a carrier-grade NAT address";
    case "unique_local":
      return "a unique-local address";
    case "multicast":
      return "a multicast address";
    case "broadcast":
      return "a broadcast address";
    case "unspecified":
      return "an unspecified address";
    case "reserved":
      return "a reserved address";
    case "ipv4_mapped":
      return "an IPv4-mapped address";
    case "unparseable":
      return "an address that could not be parsed";
  }
}
