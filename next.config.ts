import path from "node:path";
import type { NextConfig } from "next";
import { META_ADS_ENABLED } from "./lib/ui/features";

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
  // 3. META ADS IS SWITCHED OFF (lib/ui/features.ts). Its pages and APIs stay in the tree but
  //    answer 404 (a rewrite to a path that does not exist), so nothing can reach them and no
  //    code was removed. Flip the switch to `true` and these rewrites disappear.
  async rewrites() {
    if (META_ADS_ENABLED) return [];
    const gone = "/feature-disabled";
    // `beforeFiles`: a plain rewrite loses to a route that already matches (every Meta route does).
    return {
      beforeFiles: [
        { source: "/api/meta-pipelines", destination: gone },
        { source: "/api/meta-pipelines/:path*", destination: gone },
        { source: "/api/meta-campaigns", destination: gone },
        { source: "/api/meta-campaigns/:path*", destination: gone },
        { source: "/api/connections/meta/:path*", destination: gone },
        { source: "/api/oauth/meta/:path*", destination: gone },
        { source: "/app/meta-pipelines/:path*", destination: gone },
        { source: "/app/meta-campaigns/:path*", destination: gone },
        { source: "/app/connections/meta", destination: gone },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
};

export default nextConfig;
