// ─────────────────────────────────────────────────────────────────────────────
// FEATURE SWITCHES. Pure constants: importable from a server file, a client
// component and `next.config.ts` alike.
//
// META ADS IS SWITCHED OFF (user decision 2026-12-17: "we don't need Meta Ads in this
// project; don't delete the code, just take it out of the app").
//
// Every Meta file, route, repo, model and test is still here, untouched. This one switch
// removes Meta from what a merchant can reach:
//   · the pages and APIs answer 404 (`next.config.ts` rewrites),
//   · the wizard, lists, filters, Settings, Getting started and the dashboard do not offer
//     or show it,
//   · `lib/ui/live-routes.ts` treats every Meta path as not live.
// To bring Meta back, set NEXT_PUBLIC_META_ADS_ENABLED=true (or change the default below);
// nothing else needs to change. The `NEXT_PUBLIC_` name is deliberate: Next.js inlines it into
// the browser bundle, so the server and the client always agree. The test suite is run both ways
// (`npm test` with Meta off; with it on: `NEXT_PUBLIC_META_ADS_ENABLED=true npm test`).
// ─────────────────────────────────────────────────────────────────────────────

export const META_ADS_ENABLED = process.env.NEXT_PUBLIC_META_ADS_ENABLED === "true";
