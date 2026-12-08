import type { ReactNode } from "react";

// The embedded app frame: the admin's left-hand app navigation (App Bridge s-app-nav).
//
// ONE "Campaigns" module (user decision, 2026-12-08), following the Shopify admin's own
// pattern (Products → "Add product"): the nav has a single Campaigns entry, and creating a
// campaign is the Campaigns page's PRIMARY ACTION (title bar), also offered on its empty
// state and on the Dashboard. The wizard lives at `/app/campaigns/new`, under the
// Campaigns path, with a breadcrumb back to Campaigns — so the module is one place, not
// two sibling menu items. (A separate "Create campaign" nav item existed 2026-12-07.)
//
// Labels: "Dashboard" (was "Home", 2026-12-07). "Getting started" (briefly "Setup" on
// 2026-12-07, renamed back at the user's request on 2026-12-08).
// The Assistant arrives with its page (Phase 9): a link to a page that does not exist is
// not added.
export default function AppFrame({ children }: { children: ReactNode }) {
  return (
    <>
      <s-app-nav>
        <s-link href="/app">Dashboard</s-link>
        <s-link href="/app/campaigns">Campaigns</s-link>
        <s-link href="/app/recommendations">Optimization</s-link>
        <s-link href="/app/reports">Reports</s-link>
        <s-link href="/app/setup">Getting started</s-link>
        <s-link href="/app/settings">Settings</s-link>
      </s-app-nav>
      {children}
    </>
  );
}
