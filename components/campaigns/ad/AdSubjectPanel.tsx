"use client";

import { useState } from "react";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import { BoundedScrollBox } from "@/components/polaris/BoundedScrollBox";
import type { AdSubjectKind } from "@/lib/shopify/ad-subject";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT IS THIS AD ADVERTISING?
//
// ── IT SITS INSIDE THE AD, NOT BESIDE IT ──
//
// The Meta UX pass removed a standalone Creative Studio precisely because the
// ad's parts were spread over three screens. This is one more part of the same
// ad — what it is about — so it is on the ad's own screen, above the words it
// is meant to inform.
//
// ── THE SHOPIFY LIST LOADS ON DEMAND, NOT ON MOUNT ──
//
// D24's rule, and the one the Meta account picker already follows: nothing
// fetches in an effect. The read is free (it is our own database, not Shopify),
// but a merchant writing a service ad should not pay a request for a catalogue
// they are not going to open.
//
// ── THE SELECTION IS OUR ROW ID ──
//
// `ShopifyProduct._id`, never Shopify's own product id. Ours is
// workspace-scoped and SURVIVES A RE-SYNC — Phase 2's upsert keeps the row —
// which is what makes a choice outlive the next catalogue read.
//
// ── IT PROPOSES NOTHING AND WRITES NOTHING BY ITSELF ──
//
// Choosing a product changes local state; the ad's own Save is what stores it,
// through the same PUT the name and the copy go through.
//
// Rebuilt in Polaris (Phase 8) from ../adpilot-saas/components/campaigns/ad/AdSubjectPanel.tsx.
// State, handlers and copy are the SaaS's. Changed only where the conversion forces it:
//   · no `workspaceId` prop (S3); the list is `/api/shopify/products`;
//   · the three option tiles → an `s-choice-list`; the product list → `s-clickable` rows;
//   · `<img>` → `s-thumbnail` (the store's own public CDN image); Alert → s-banner /
//     ProblemBanner; Field + TextInput → `s-text-field`.
// Not mounted on the ad screen (as in the SaaS): `AdFormatPanel` asks the question there.
// ─────────────────────────────────────────────────────────────────────────────

export interface AdSubjectProduct {
  id: string;
  title: string;
  priceMinMicros: number | null;
  priceMaxMicros: number | null;
  currencyCode: string | null;
  imageUrl: string | null;
  status: string | null;
  availableForAds: boolean;
}

const OPTIONS: { kind: AdSubjectKind; label: string; hint: string }[] = [
  {
    kind: "shopify_product",
    label: "Shopify product",
    hint: "Something from your connected store.",
  },
  {
    kind: "custom_product",
    label: "Custom product",
    hint: "Something you sell that is not in a connected store.",
  },
  { kind: "service", label: "Service", hint: "Work you do rather than an item you ship." },
];

export function AdSubjectPanel({
  kind,
  productRef,
  label,
  locked,
  shopifyConnected,
  selectedProduct,
  onChange,
}: {
  kind: AdSubjectKind;
  productRef: string | null;
  label: string;
  locked: boolean;
  /** False when no store is connected — the option says so rather than failing. */
  shopifyConnected: boolean;
  /** The chosen product, resolved on the server, so it renders before any fetch. */
  selectedProduct: AdSubjectProduct | null;
  onChange: (next: {
    kind: AdSubjectKind;
    productRef: string | null;
    label: string;
  }) => void;
}) {
  const [products, setProducts] = useState<AdSubjectProduct[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadProducts() {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/shopify/products`);
      const body = (await res.json().catch(() => null)) as
        | { products?: AdSubjectProduct[]; error?: string }
        | null;

      if (!res.ok || !body?.products) {
        setError(body?.error ?? "Your products could not be loaded.");
        return;
      }
      setProducts(body.products);
    } finally {
      setLoading(false);
    }
  }

  function choose(next: AdSubjectKind) {
    if (locked) return;
    // CHANGING KIND CLEARS THE OTHER KIND'S VALUE. A row that kept a product
    // reference after switching to "service" would still be pointing at
    // something the merchant is no longer advertising.
    onChange({
      kind: next,
      productRef: next === "shopify_product" ? productRef : null,
      label: next === "shopify_product" ? "" : label,
    });
    if (next === "shopify_product" && shopifyConnected && products === null) {
      void loadProducts();
    }
  }

  const chosen =
    products?.find((product) => product.id === productRef) ??
    (selectedProduct?.id === productRef ? selectedProduct : null);

  return (
    <s-stack gap="base">
      <s-stack gap="small-100">
        <s-text type="strong">What are you advertising?</s-text>
        <s-text color="subdued">
          Naming it lets AutoAds AI write about the real thing rather than guessing from your
          website. You can leave this and write the ad yourself.
        </s-text>
      </s-stack>

      <s-choice-list
        label="What are you advertising?"
        labelAccessibilityVisibility="exclusive"
        values={[kind]}
        disabled={locked}
        onChange={(event) => {
          const next = event.currentTarget.values[0] as AdSubjectKind | undefined;
          if (next) choose(next);
        }}
      >
        {OPTIONS.map((option) => (
          <s-choice key={option.kind} value={option.kind} selected={kind === option.kind}>
            {option.label}
            <s-text slot="details">{option.hint}</s-text>
          </s-choice>
        ))}
      </s-choice-list>

      {kind === "shopify_product" ? (
        !shopifyConnected ? (
          // A STATED REASON, not a dead control. The panel does not decide
          // this — the server passed it in.
          <s-banner tone="info" heading="No Shopify store is connected">
            <s-paragraph>
              Connect your store in Settings to pick a product. You can describe it as a
              custom product in the meantime.
            </s-paragraph>
          </s-banner>
        ) : (
          <s-stack gap="small-300">
            {error ? <ProblemBanner tone="critical" message={error} /> : null}

            {chosen ? (
              <ProductRow product={chosen} selected />
            ) : productRef ? (
              // THE REFERENCE WITHOUT THE ROW. A product removed from the store
              // since it was chosen — said plainly rather than shown as an
              // empty selection, because an ad built on it would be about
              // nothing.
              <s-banner tone="warning" heading="That product is no longer in your catalogue">
                <s-paragraph>
                  It may have been deleted in Shopify, or removed by the last sync. Pick
                  another product, or choose a different option above.
                </s-paragraph>
                <AskAssistantButton />
              </s-banner>
            ) : null}

            <s-stack direction="inline" gap="small-300" alignItems="center">
              {!locked ? (
                <s-button variant="secondary" onClick={loadProducts} loading={loading}>
                  {products === null ? "Choose a product" : "Refresh list"}
                </s-button>
              ) : null}
              {products !== null ? (
                <s-text color="subdued">
                  {`${products.length} product${products.length === 1 ? "" : "s"} you can advertise.`}
                </s-text>
              ) : null}
            </s-stack>

            {products !== null && products.length === 0 ? (
              <s-banner tone="info" heading="No products to choose from">
                <s-paragraph>
                  Nothing in this store is both active and published, or the catalogue has
                  not been synced yet. Sync it in Settings.
                </s-paragraph>
              </s-banner>
            ) : null}

            {products !== null && products.length > 0 && !locked ? (
              <BoundedScrollBox height={320} scroll={products.length > 6} label="Products you can advertise">
                <s-grid gridTemplateColumns="repeat(auto-fill, minmax(16rem, 1fr))" gap="small-200">
                  {products.map((product) => (
                    <s-clickable
                      key={product.id}
                      borderRadius="base"
                      accessibilityLabel={`Choose ${product.title}`}
                      onClick={() => onChange({ kind, productRef: product.id, label: "" })}
                    >
                      <ProductRow product={product} selected={product.id === productRef} />
                    </s-clickable>
                  ))}
                </s-grid>
              </BoundedScrollBox>
            ) : null}
          </s-stack>
        )
      ) : null}

      {kind === "custom_product" || kind === "service" ? (
        <s-text-field
          id="meta-ad-subject-label"
          label={kind === "service" ? "Which service?" : "Which product?"}
          details="Optional. A few words. Leave it blank and AutoAds AI writes from your website as before."
          value={label}
          maxLength={200}
          disabled={locked}
          placeholder={kind === "service" ? "Kitchen fitting" : "Hand-thrown stoneware mugs"}
          onInput={(event) => onChange({ kind, productRef: null, label: event.currentTarget.value })}
        />
      ) : null}
    </s-stack>
  );
}

function ProductRow({
  product,
  selected,
}: {
  product: AdSubjectProduct;
  selected: boolean;
}) {
  return (
    <s-box
      padding="small-200"
      borderRadius="base"
      border="base"
      background={selected ? "subdued" : "base"}
    >
      <s-stack direction="inline" gap="small-300" alignItems="center">
        {/* The store's own CDN image, as Shopify returned it. Normalisation
            already refused anything that was not an https URL. */}
        {product.imageUrl ? (
          <s-thumbnail src={product.imageUrl} alt="" size="small" />
        ) : (
          <s-text color="subdued">No image</s-text>
        )}

        <s-stack gap="none">
          <s-text type="strong">{product.title}</s-text>
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-text color="subdued">{formatPrice(product)}</s-text>
            {product.availableForAds ? null : <s-badge tone="warning">Not available</s-badge>}
          </s-stack>
        </s-stack>

        {selected ? <s-icon type="check" tone="success" /> : null}
      </s-stack>
    </s-box>
  );
}

/**
 * ABSENCE IS ABSENCE. A product whose price we could not read shows an em dash,
 * never `0` — a product listed at nothing is a free one, and the two must not
 * render identically.
 */
function formatPrice(product: AdSubjectProduct): string {
  const { priceMinMicros: min, priceMaxMicros: max, currencyCode } = product;
  if (typeof min !== "number") return "—";

  const currency = currencyCode ? `${currencyCode} ` : "";
  if (typeof max === "number" && max !== min) {
    return `${currency}${money(min)} – ${money(max)}`;
  }
  return `${currency}${money(min)}`;
}

function money(micros: number): string {
  const whole = Math.floor(micros / 1_000_000);
  const fraction = Math.round((micros % 1_000_000) / 10_000);
  return fraction === 0 ? String(whole) : `${whole}.${String(fraction).padStart(2, "0")}`;
}
