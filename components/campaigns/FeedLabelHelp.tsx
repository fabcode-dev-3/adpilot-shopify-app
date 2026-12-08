"use client";

import { useState } from "react";

// ─────────────────────────────────────────────────────────────────────────────
// Ported from the SaaS `components/campaigns/FeedLabelHelp.tsx` (Phase 7). Same export, same
// prop, same words and the same numbered steps.
//
// CHANGED (conversion-forced): the SaaS used a native `<details>`. Polaris has no
// `s-details`, so per PLAN.md §5 it is an `s-button` toggling an `s-box` — which needs one
// piece of state, hence "use client". The external link is an `s-link target="_blank"`:
// Polaris' `s-link` has no `rel` prop, so the SaaS's explicit `rel="noopener noreferrer"`
// cannot be written here (the link still opens in a new tab and carries nothing of ours).
//
// "Where do I find my feed label?" — numbered steps, for someone who has never opened
// Merchant Center. Plain markup, so the create form, the Edit dialog and the
// Next step banner all show the same words.
//
// The menu names below are Merchant Center's as we understand them; Google renames menus
// from time to time, so the steps say so and give a safe fallback (the country code), which
// is what a feed uses when no label was ever set.
// ─────────────────────────────────────────────────────────────────────────────

export function FeedLabelHelp({ merchantCenterId }: { merchantCenterId?: string | null }) {
  const [open, setOpen] = useState(false);
  return (
    <s-stack gap="small-200">
      <s-box>
        <s-button
          variant="tertiary"
          icon={open ? "chevron-up" : "chevron-down"}
          accessibilityLabel="Where do I find my feed label?"
          onClick={() => setOpen((value) => !value)}
        >
          Where do I find my feed label?
        </s-button>
      </s-box>
      {open ? (
        <s-box padding="small-300" border="base" borderRadius="base">
          <s-stack gap="small-200">
            <s-paragraph>
              The feed label is a short name Google Merchant Center puts on a product list, like a folder name. Ads use
              it to pick which products to show.
            </s-paragraph>
            <s-ordered-list>
              <s-list-item>
                Open{" "}
                <s-link href="https://merchants.google.com/" target="_blank">
                  Google Merchant Center
                </s-link>{" "}
                and sign in with the Google account that owns your products.
              </s-list-item>
              {merchantCenterId ? (
                <s-list-item>
                  Make sure the account <s-text type="strong">{merchantCenterId}</s-text> is selected (the account
                  picker is at the top). That is the one linked to this business.
                </s-list-item>
              ) : null}
              <s-list-item>
                Go to <s-text type="strong">Products</s-text>, then open your product list (it may be called{" "}
                <s-text type="strong">Data sources</s-text> or <s-text type="strong">Feeds</s-text>).
              </s-list-item>
              <s-list-item>
                Open your product list and look for <s-text type="strong">Feed label</s-text>. Copy it exactly as
                written.
              </s-list-item>
            </s-ordered-list>
            <s-paragraph>
              Can&apos;t find one, or never set one? Use your country code, like <s-text type="strong">IN</s-text>.
              That is what Merchant Center uses when no label was chosen. Menu names can differ a little, so if yours
              looks different, search the page for &quot;feed label&quot;.
            </s-paragraph>
          </s-stack>
        </s-box>
      ) : null}
    </s-stack>
  );
}
