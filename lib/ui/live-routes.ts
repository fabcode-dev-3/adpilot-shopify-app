// ─────────────────────────────────────────────────────────────────────────────
// WHICH /app pages exist yet (Phase 6, extended in Phase 7).
//
// The ported setup and recommendation projections link to every page the SaaS had,
// including campaign lists and Meta pages that arrive in later phases. A link to a page
// that does not exist yet is never rendered (the rule since Phase 2): the action is shown
// as text with its sentence intact, and `liveHref` returns null for it. Each phase adds
// its prefixes here; when the last one lands this module goes.
//
// Phase 7 (2026-12-07): the create-campaign wizard and the Google build pages
// (`/app/pipelines/{id}` with keywords, ad-copy and images), the Campaigns list with
// campaign stats and existing campaigns (`/app/campaigns/...`), Recommendations, Reports.
// Phase 8 (2026-12-08): the Meta build pages (`/app/meta-pipelines/{id}` with ad-set, ad,
// ad-images, review, preview) and Meta campaign stats (`/app/meta-campaigns/{id}/stats`).
// Phase 9 (2026-12-09): the assistant page (`/app/assistant`).
// ─────────────────────────────────────────────────────────────────────────────

import { META_ADS_ENABLED } from "./features";

const LIVE_EXACT = new Set([
  "/app",
  "/app/settings",
  "/app/setup",
  "/app/campaigns",
  "/app/campaigns/new",
  "/app/recommendations",
  "/app/reports",
  "/app/assistant",
]);
const META_PREFIXES = ["/app/connections/meta", "/app/meta-pipelines/", "/app/meta-campaigns/"];
const ALL_PREFIXES = [
  "/app/settings#",
  "/app/settings?",
  "/app/connections/google",
  "/app/campaigns/",
  "/app/campaigns?",
  "/app/pipelines/",
  "/app/assistant?",
];
// Meta paths are live only while the switch is on (lib/ui/features.ts).
const LIVE_PREFIXES = META_ADS_ENABLED ? [...ALL_PREFIXES, ...META_PREFIXES] : ALL_PREFIXES;

export function liveHref(href: string | null | undefined): string | null {
  if (!href) return null;
  if (LIVE_EXACT.has(href)) return href;
  return LIVE_PREFIXES.some((prefix) => href.startsWith(prefix)) ? href : null;
}
