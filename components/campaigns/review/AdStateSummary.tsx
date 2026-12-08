import { imageSourceLabel, type AdState } from "@/lib/meta-ads/ad-state";
import { StoredImage } from "@/components/campaigns/adimages/StoredImage";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT IS ABOUT TO BE SENT — rendered beneath the verdict.
//
// ── A SERVER COMPONENT, AND IT HAS TO BE ──
//
// Every value is already resolved by the time it gets here, there is no state
// and nothing is fetched, so there is nothing for a client bundle to do. It
// also means the picture paths never reach a browser as anything but the
// authenticated route the server chose.
//
// ── IT DECIDES NOTHING ──
//
// `buildAdState` is pure and tested; this arranges its answer and adds no
// judgement. No readiness is computed here, no status is derived and no row is
// re-checked — the panel above owns the verdict and the launch owns the gate.
//
// ── ABSENCE IS DRAWN, NOT LEFT BLANK ──
//
// A missing market and a market are the same shape of row, so a `missing` row
// is drawn in the faint voice with its own note. A field nobody filled in must
// not be able to look like a field somebody tidied.
//
// ── IT IS A SUMMARY, NOT A NAVIGATION DASHBOARD ──
//
// No per-section Edit buttons. The step rail already links every step, and each
// finding above carries its own Edit to the screen that owns its field — a third
// set of links made the Review screen read as a menu rather than a check.
//
// ── THE PICTURE IS THE ONE THAT WOULD ACTUALLY RUN ──
//
// Resolved server-side by the same precedence the Ad images step applies, and
// served by the authenticated content route (D56). No bucket URL, no signed
// URL, and nothing built from a product handle.
//
// ── Phase 8 port (Polaris) ──
// Rebuilt from ../adpilot-saas/components/campaigns/review/AdStateSummary.tsx; still a
// server component, same props and copy. Card → s-section; the `dl` rows → bordered
// s-box rows in an s-grid; Badge → s-badge. The picture is drawn by the client
// `StoredImage` leaf: a stored image's path is our authenticated API, and only a `fetch`
// carries the App Bridge session token (an `<img src>` to it would carry none).
// ─────────────────────────────────────────────────────────────────────────────

export function AdStateSummary({ state }: { state: AdState }) {
  return (
    <s-stack gap="base">
      {state.sections.map((section) => (
        <s-section key={section.id} heading={section.title}>
          <s-stack gap="small-200">
            {section.description ? <s-paragraph>{section.description}</s-paragraph> : null}
            <s-box border="base" borderRadius="base">
              {section.rows.map((row, index) => (
                <s-box
                  key={row.label}
                  padding="small-200"
                  borderWidth={index === 0 ? "none" : "base none none none"}
                  borderColor="base"
                >
                  <s-grid gridTemplateColumns="minmax(0, 12rem) minmax(0, 1fr)" gap="base">
                    <s-text color="subdued">{row.label}</s-text>
                    <s-stack gap="none">
                      {row.missing ? (
                        <s-text color="subdued">{row.value}</s-text>
                      ) : (
                        <s-text type="strong">{row.value}</s-text>
                      )}
                      {row.note ? <s-text color="subdued">{row.note}</s-text> : null}
                    </s-stack>
                  </s-grid>
                </s-box>
              ))}
            </s-box>
          </s-stack>
        </s-section>
      ))}

      {/* ── THE PRODUCTS, AND THE PICTURE EACH ONE WOULD SHOW ───────────────
          Its own card rather than a row, because a picture is the one thing on
          this screen a merchant checks by looking rather than by reading. */}
      {state.products.length > 0 ? (
        <s-section
          heading={
            state.isCarousel
              ? `Products (${state.products.length} cards)`
              : `Product (${state.products.length})`
          }
        >
          <s-stack gap="small-200">
            <s-paragraph>
              {state.isCarousel
                ? "Each one is a card in this ad, in the order Meta will show them."
                : "What this ad advertises, and the picture it would use."}
            </s-paragraph>
            <s-grid gridTemplateColumns="repeat(auto-fill, minmax(16rem, 1fr))" gap="small-200">
              {state.products.map((product, index) => (
                <s-box
                  key={`${product.title}:${index}`}
                  border="base"
                  borderRadius="base"
                  padding="small-200"
                  background="subdued"
                >
                  <s-grid gridTemplateColumns="56px minmax(0, 1fr)" gap="small-200">
                    <s-box inlineSize="56px" borderRadius="small" overflow="hidden" background="strong">
                      {product.imageUrl ? (
                        <StoredImage src={product.imageUrl} alt="" aspectRatio="1/1" />
                      ) : (
                        <s-box padding="small-200">
                          <s-text color="subdued">None</s-text>
                        </s-box>
                      )}
                    </s-box>
                    <s-stack gap="none">
                      {/* THE EXACT STORE TITLE, never a paraphrase — it is how a
                          merchant recognises which of their products this is. */}
                      <s-text type="strong">{product.title}</s-text>
                      {product.headline ? <s-text color="subdued">{product.headline}</s-text> : null}
                      {product.description ? <s-text color="subdued">{product.description}</s-text> : null}
                      <s-box paddingBlockStart="small-200">
                        <s-badge tone={product.source === "none" ? "warning" : "neutral"}>
                          {imageSourceLabel(product.source)}
                        </s-badge>
                      </s-box>
                    </s-stack>
                  </s-grid>
                </s-box>
              ))}
            </s-grid>
          </s-stack>
        </s-section>
      ) : null}
    </s-stack>
  );
}
