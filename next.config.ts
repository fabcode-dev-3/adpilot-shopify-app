import path from "node:path";
import type { NextConfig } from "next";

// Deliberately minimal, as in the SaaS. Options are added at the phase that needs them,
// with the reason stated.
//
// 1. `turbopack.root` is an ISOLATION CONTROL (SaaS D17). Without it Next walks up looking
//    for a lockfile and may pick a parent directory that also contains ../adpilot-saas,
//    the read-only reference project. A build rooted above this folder can resolve and
//    trace files from outside it.
//
// 2. `allowedDevOrigins` (development only; Next ignores it in production). Through a
//    tunnel, Next's dev server answers 403 to every /_next/* asset whose Origin it does not
//    recognise, so the client bundle never loads. `shopify app dev` serves through a
//    rotating Cloudflare tunnel, so its subdomain is matched with a wildcard. The Phase 0b
//    spike ran with this setting and hydrated through the tunnel; running without it was
//    not tried.
const nextConfig: NextConfig = {
  turbopack: {
    root: path.resolve(import.meta.dirname),
  },
  allowedDevOrigins: ["*.trycloudflare.com"],
};

export default nextConfig;
