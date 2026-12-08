export const dynamic = "force-dynamic";

// The bounce page (lib/shopify-auth/page.ts). App Bridge, loaded by the root layout, sees
// `?shopify-reload=` and re-requests that path with a fresh session token in the
// Authorization header. This page renders nothing and reads no data.
export default function Bounce() {
  return null;
}
