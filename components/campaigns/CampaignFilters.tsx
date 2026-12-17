"use client";

import { useRouter } from "next/navigation";
import type { FormEvent } from "react";
import type { CampaignFilter } from "./campaign-filter";
import { isFiltering } from "./campaign-filter";
import { META_ADS_ENABLED } from "@/lib/ui/features";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/CampaignFilters.tsx.
//
// The filter still lives in the URL (`?q=` and `?platform=`), so a filtered view can be
// bookmarked and needs no client state. Changed only where the conversion forces it:
//   · S3: no `workspaceId` prop; "Clear" links to `/app/campaigns`.
//   · The native GET submit is replaced by `router.push` to the same URL on submit: a plain
//     form GET inside the admin iframe would navigate without the embedded app's own query
//     params and session token, while a client navigation carries the token (S12). The
//     values are read from the form on submit — still no state, no per-keystroke handler.
//   · Markup: `<input type="search">` → `s-search-field`, `<select>` → `s-select`, Button →
//     `s-button type="submit"`.
// ─────────────────────────────────────────────────────────────────────────────

export function CampaignFilters({ filter }: { filter: CampaignFilter }) {
  const router = useRouter();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const query = String(data.get("q") ?? "").trim();
    const platform = String(data.get("platform") ?? "all");
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    if (platform === "google" || platform === "meta") params.set("platform", platform);
    const qs = params.toString();
    router.push(qs ? `/app/campaigns?${qs}` : "/app/campaigns");
  }

  return (
    <form method="get" role="search" aria-label="Filter campaigns" onSubmit={submit}>
      <s-grid gridTemplateColumns="minmax(14rem, 1fr) minmax(10rem, 14rem) auto auto" gap="small-300" alignItems="end">
        {/* FIXED 2026-12-07 (found live: hydration mismatch on `defaultValue`). React renders
            `defaultValue` on a custom element differently on the server (attribute) and the
            client (property), so it never hydrates cleanly. `value` is the initial value the
            web component starts from (as on the `s-select` beside it); the component keeps
            what the merchant types, and `key` resets it when the URL's filter changes. */}
        <s-search-field
          key={filter.query}
          name="q"
          label="Search campaigns by name"
          labelAccessibilityVisibility="exclusive"
          value={filter.query}
          placeholder="Search campaigns by name"
        />
        <s-select name="platform" label="Platform" labelAccessibilityVisibility="exclusive" value={filter.platform}>
          <s-option value="all">All platforms</s-option>
          <s-option value="google">Google Ads</s-option>
          {META_ADS_ENABLED ? <s-option value="meta">Meta Ads</s-option> : null}
        </s-select>
        <s-button type="submit" variant="secondary">
          Search
        </s-button>
        {isFiltering(filter) ? <s-link href="/app/campaigns">Clear</s-link> : <s-text />}
      </s-grid>
    </form>
  );
}
