"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import { useAdminModal, type ModalElement } from "@/components/polaris/useAdminModal";
import { StoredImage } from "@/components/campaigns/adimages/StoredImage";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD'S IMAGE, ON THE AD'S OWN SCREEN.
//
// ── WHY THIS MOVED ──
//
// The image used to live in a "Creative Studio" panel on the CAMPAIGN page, so
// writing an ad meant: write the words here, go back a screen, find the Studio,
// generate an image, choose it, come back. The ad's own screen could only link
// away and say "choose or generate an image" — which is the split this UX fix
// exists to close. Primary text, headline, description, button and image are
// one thing a person makes, so they are one screen.
//
// ── IT ADDS NO BACKEND AND NO SECOND GENERATOR ──
//
// The same two routes the Studio called: `creative/generate` with
// `target: "image"`, and `creative/assets` to list and to choose. Choosing is
// still what uploads to Meta and records the `image_hash`, unchanged.
//
// ── GENERATION IS QUEUED, AND THE PANEL SAYS SO RATHER THAN POLLING ──
//
// An image generation is tens of seconds against a metered provider. Nothing
// here polls: polling a paid call on somebody's behalf spends their allowance
// while they are looking at another tab. The merchant presses Refresh.
//
// ── NOTHING IS CHOSEN AUTOMATICALLY ──
//
// A generated image sits in the list until a person picks it (D59). The largest
// action this panel takes by itself is to ask for one to be made.
//
// ── THE PRODUCT'S OWN PHOTOS SIT BESIDE THE GENERATED ONES (Phase 4A) ──
//
// When the ad is about a Shopify product, that product's photographs are offered
// here — the merchant's own pictures of the thing they are selling, which for
// most shops are better than anything this app would draw. They are RESOLVED ON
// THE SERVER from the ad's stored `shopifyProductRef` and handed down as props,
// so this component never asks which product the ad is about and never sends a
// product id or a title anywhere.
//
// Using one is TWO explicit requests behind one press, in this order:
//
//   1. `POST …/creative/product-image` copies those bytes into this workspace's
//      own assets, after the server has matched the URL against the product row;
//   2. `POST …/creative/assets` — the SAME call a generated image goes through —
//      uploads it to Meta and makes it this ad's image.
//
// Nothing here is a second media system: step 2 is untouched, so there is still
// exactly one path from "an image exists" to "an ad will send it".
//
// Rebuilt in Polaris (Phase 8) from ../adpilot-saas/components/campaigns/ad/AdMediaPanel.tsx.
// State, handlers and copy are the SaaS's. As in the SaaS it is NOT mounted on the ad screen
// this phase. Changed only where the conversion forces it:
//   · no `workspaceId` prop (S3); the API base is `/api/meta-pipelines/{id}/creative`;
//   · the stored images (this app's `contentPath`s) are drawn by slice C's shared `StoredImage`, which
//     fetches them with the session token — an `<img src>` to our API carries none; the
//     product's own photos are public storefront URLs and go straight into `s-image`;
//   · the shared `Modal` → an `s-modal` driven by `useAdminModal` (Close is
//     `commandFor`/`--hide`); figure/figcaption → `s-box` + an inline `s-stack`; thumbnails →
//     `s-clickable` around a small `s-image`; Skeleton → `s-spinner`; Badge → s-badge
//     (brand → info, outline → neutral); Alert → s-banner / ProblemBanner.
// ─────────────────────────────────────────────────────────────────────────────

export interface AdMediaAsset {
  id: string;
  status: string;
  contentPath: string | null;
  aspectRatio?: string | null;
  /** `generated` | `shopify_product`. Provenance, shown as a label. */
  source?: string | null;
}

/** One photograph on the product this ad is about. Server-resolved. */
export interface AdProductImage {
  url: string;
  altText: string | null;
}

/**
 * What is open in the enlarged preview.
 *
 * Two things can be previewed and they are committed differently: a PRODUCT
 * photo has to be copied in first (`applyProductImage`), an image this ad
 * already has only has to be chosen (`choose`). The discriminator keeps that
 * one decision in one place instead of two near-identical dialogs.
 */
type PreviewTarget =
  | { kind: "product"; url: string; altText: string | null }
  | { kind: "asset"; url: string; altText: string | null; assetId: string };

export function AdMediaPanel({
  metaPipelineId,
  /** The asset currently attached to this ad, from the server. */
  selectedId,
  /**
   * Where to fetch the chosen image's pixels — this app's own authenticated
   * route, never a bucket URL (D56). Null when nothing is chosen, or when the
   * chosen row has no bytes yet.
   */
  selectedImagePath,
  /** Which product photo that asset came from, when it came from one. */
  selectedSourceImageUrl,
  /** What shape suits the ad set's placements. From `suggestedAspectRatio`. */
  suggestedAspectRatio,
  /** Carousel and Dynamic Creative are not modelled — the stated reason. */
  formatNote,
  locked,
  /** False when Meta is not connected far enough to upload an image. */
  available,
  unavailableReason,
  /** The selected product's own photos. Empty when there is no product. */
  productImages,
  /** Null when this ad is not about a Shopify product. */
  productTitle,
}: {
  metaPipelineId: string;
  selectedId: string | null;
  selectedImagePath: string | null;
  selectedSourceImageUrl: string | null;
  suggestedAspectRatio: string;
  formatNote: string;
  locked: boolean;
  available: boolean;
  unavailableReason: string | null;
  productImages: AdProductImage[];
  productTitle: string | null;
}) {
  const router = useRouter();
  const base = `/api/meta-pipelines/${metaPipelineId}/creative`;

  const [assets, setAssets] = useState<AdMediaAsset[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /**
   * Which product photo is open in the enlarged preview.
   *
   * The thumbnails are a CONTACT SHEET — small enough that five of them read as
   * a set rather than filling the screen — and the decision is made in the
   * preview, where the picture is big enough to judge. So "Use this image"
   * lives there and nowhere else: a merchant should not be able to put a photo
   * in an ad from a 96-pixel square they have not actually looked at.
   */
  const [previewing, setPreviewing] = useState<PreviewTarget | null>(null);
  const modalRef = useRef<ModalElement | null>(null);
  const modalId = useAdminModal(modalRef, previewing !== null, () => setPreviewing(null), "ad-media-preview");

  async function load() {
    setBusy("list");
    setError(null);
    try {
      const res = await fetch(`${base}/assets`);
      const payload = (await res.json().catch(() => null)) as {
        assets?: AdMediaAsset[];
        error?: string;
      } | null;
      if (!res.ok) {
        setError(payload?.error ?? "The images could not be loaded.");
        return;
      }
      setAssets(payload?.assets ?? []);
    } finally {
      setBusy(null);
    }
  }

  async function generate() {
    setBusy("generate");
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`${base}/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // THE ROUTE'S OWN DEFAULT PLACEMENT is used, and the panel does NOT
        // pass one. `suggestedAspectRatio` above is shown to the merchant as
        // guidance, not sent: the generate route takes a named PLACEMENT and
        // derives the ratio itself, so passing a ratio would be inventing a
        // parameter it does not have. Wiring the suggestion through to a
        // placement is a real improvement and a behaviour change — it belongs
        // with the generator, not with a UX cleanup.
        body: JSON.stringify({ target: "image" }),
      });
      const payload = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setError(
          payload?.error ?? "An image could not be requested. Nothing about your ad changed.",
        );
        return;
      }
      setNotice(
        "Making an image. It takes about a minute — press Refresh to see it when it is ready.",
      );
      await load();
    } finally {
      setBusy(null);
    }
  }

  /** The one path from "this image exists" to "this ad will send it". */
  async function attach(assetId: string): Promise<boolean> {
    const res = await fetch(`${base}/assets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assetId }),
    });
    const payload = (await res.json().catch(() => null)) as { error?: string } | null;
    if (!res.ok) {
      setError(payload?.error ?? "That image could not be attached.");
      return false;
    }
    return true;
  }

  async function choose(assetId: string) {
    setBusy(`choose:${assetId}`);
    setError(null);
    try {
      if (!(await attach(assetId))) return;
      setPreviewing(null);
      await load();
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  /**
   * COPY THE PRODUCT PHOTO IN, THEN ATTACH IT — one press, two requests, and the
   * second is the same one a generated image goes through. The import is what
   * can fail in an interesting way (the photo moved, the store returned
   * something that is not a JPEG), so its own message is shown rather than a
   * generic one, and the attach is only attempted once there is something to
   * attach.
   */
  async function applyProductImage(imageUrl: string) {
    setBusy(`product:${imageUrl}`);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`${base}/product-image`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ imageUrl }),
      });
      const payload = (await res.json().catch(() => null)) as {
        asset?: { id?: string } | null;
        error?: string;
      } | null;
      if (!res.ok) {
        setError(payload?.error ?? "That product photo could not be used. Your ad is unchanged.");
        return;
      }
      const assetId = payload?.asset?.id;
      if (!assetId) {
        setError("That product photo was copied but could not be attached. Try again.");
        return;
      }
      if (!(await attach(assetId))) return;
      // The decision is made, so the preview closes and the chosen image is
      // shown where the ad's image lives. A dialog left open over the answer is
      // one the merchant has to dismiss to see what they just did.
      setPreviewing(null);
      setNotice("This product photo is now the image this ad will use.");
      await load();
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  /** Take the image off this ad. The picture itself is kept. */
  async function removeImage() {
    setBusy("remove");
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`${base}/assets`, { method: "DELETE" });
      const payload = (await res.json().catch(() => null)) as {
        error?: string;
        message?: string;
      } | null;
      if (!res.ok) {
        setError(payload?.error ?? "That image could not be removed.");
        return;
      }
      setNotice(payload?.message ?? "This ad no longer has an image.");
      await load();
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  // WHERE THE CHOSEN IMAGE'S PIXELS COME FROM. The server resolved one on load;
  // once the list has been fetched its own entry is preferred, because that is
  // the fresher answer after a choose or a remove without a full page refresh.
  const previewPath =
    (selectedId ? assets?.find((asset) => asset.id === selectedId)?.contentPath : null) ??
    selectedImagePath;

  // EVERYTHING EXCEPT THE ONE ALREADY SHOWN ABOVE. The chosen image is the
  // large preview; listing it again below was the duplicate on screen.
  const otherAssets = (assets ?? []).filter((asset) => asset.id !== selectedId);

  return (
    <s-stack gap="base">
      {error ? <ProblemBanner tone="critical" message={error} /> : null}
      {notice ? <s-banner tone="info">{notice}</s-banner> : null}

      {!available && !locked ? (
        <s-banner tone="warning" heading="Images cannot be attached yet">
          {unavailableReason ??
            "This workspace needs a connected Meta ad account and Page before an image can " +
              "be uploaded."}
          <AskAssistantButton />
        </s-banner>
      ) : null}

      {/* ── THE CHOSEN IMAGE IS THE SUBJECT OF THIS SECTION ─────────────────
          It used to be two badges and a paragraph, with the picture itself
          reachable only by pressing "Show images" — so the one thing a person
          is deciding about was the one thing not on screen. The preview is
          CONTAINED rather than scaled to fill: an ad image can be any shape,
          and `objectFit="contain"` inside a bounded box shows the real one
          instead of cropping it to look tidy. */}
      {previewPath ? (
        <s-box padding="base" border="base" borderRadius="base" background="subdued">
          <s-stack gap="small-300">
            <s-box maxBlockSize="320px" maxInlineSize="100%" overflow="hidden">
              {/* Served through this app's own authenticated route, never a
                  bucket URL and never a signed link (D56). */}
              <StoredImage src={previewPath} alt="The image this ad will use" objectFit="contain" />
            </s-box>
            <s-stack direction="inline" gap="small-300" alignItems="center">
              <s-badge tone="info">Single-image ad</s-badge>
              <s-text color="subdued">
                Best fit: {suggestedAspectRatio}
                {selectedSourceImageUrl ? " · From your product photos" : ""}
              </s-text>
              {locked ? null : (
                <s-button variant="tertiary" onClick={removeImage} loading={busy === "remove"}>
                  Remove image
                </s-button>
              )}
            </s-stack>
          </s-stack>
        </s-box>
      ) : (
        <s-box padding="large" border="base" borderRadius="base" background="subdued">
          <s-stack gap="small-200" alignItems="center">
            <s-badge tone="neutral">Single-image ad</s-badge>
            <s-text type="strong">No image selected</s-text>
            <s-text color="subdued">
              {productTitle
                ? "Pick one of your product photos below, or make one with AI."
                : "Make one with AI, or show the images already made for this ad."}
            </s-text>
            <s-text color="subdued">Best fit: {suggestedAspectRatio}</s-text>
          </s-stack>
        </s-box>
      )}

      {/* THE ACTIONS SIT WITH THE VISUAL AREA, not below the product list —
          the empty state above says what to do, and this is where it is done. */}
      {locked ? null : (
        <s-stack direction="inline" gap="small-300" alignItems="center">
          <s-button
            variant="secondary"
            icon="magic"
            onClick={generate}
            loading={busy === "generate"}
            disabled={!available}
          >
            Make an image with AI
          </s-button>
          <s-button variant="tertiary" onClick={load} loading={busy === "list"}>
            {assets === null ? "Show images" : "Refresh"}
          </s-button>
          <s-text color="subdued">Nothing is attached until you choose it.</s-text>
        </s-stack>
      )}

      {/* THE FORMAT LIMITATION IS A FOOTNOTE NOW, not a paragraph above the
          picture. It is still said in full and still blames this app rather
          than the merchant's Meta account — it simply is not the first thing
          read on a screen about one image. */}
      <s-text color="subdued">{formatNote}</s-text>

      {/* ── THE PRODUCT'S OWN PHOTOS ────────────────────────────────────────
          Shown only when the ad is about a Shopify product. A product with no
          usable photo says so and changes nothing else on this panel: making an
          image with AI is still right there, which is the point — this section
          adds an option and never takes one away. */}
      {productTitle ? (
        <s-box padding="base" border="base" borderRadius="base" background="subdued">
          <s-stack gap="small-300">
            <s-stack direction="inline" gap="small-200" alignItems="center" justifyContent="space-between">
              <s-text type="strong">Photos of {productTitle}</s-text>
              <s-text color="subdued">From your Shopify catalogue</s-text>
            </s-stack>

            {productImages.length === 0 ? (
              <s-paragraph>
                This product has no usable photo in your synced catalogue — AutoAds AI keeps only
                images your store serves over https. Add one in Shopify and sync again, or make
                an image with AI below.
              </s-paragraph>
            ) : (
              <>
                {/* A CONTACT SHEET, not a gallery. Five product photos as full
                    cards pushed everything else off the screen; at thumbnail size
                    they read as a set, and the one being considered is opened. */}
                <s-stack direction="inline" gap="small-300">
                  {productImages.map((image) => {
                    const inThisAd = selectedSourceImageUrl === image.url && selectedId !== null;
                    return (
                      <s-clickable
                        key={image.url}
                        inlineSize="80px"
                        blockSize="80px"
                        borderRadius="base"
                        border={inThisAd ? "large-100 strong" : "base"}
                        overflow="hidden"
                        accessibilityLabel={`Preview ${image.altText ?? `photo of ${productTitle}`}`}
                        onClick={() =>
                          setPreviewing({
                            kind: "product",
                            url: image.url,
                            altText: image.altText,
                          })
                        }
                      >
                        {/* The merchant's own storefront image, rendered from
                            the URL their store already serves publicly. */}
                        <s-image
                          src={image.url}
                          alt={image.altText ?? `Photo of ${productTitle}`}
                          aspectRatio="1/1"
                          objectFit="cover"
                          inlineSize="fill"
                        />
                        {inThisAd ? <s-badge tone="info">In this ad</s-badge> : null}
                      </s-clickable>
                    );
                  })}
                </s-stack>
                <s-text color="subdued">
                  Tap a photo to see it larger and use it. Using one copies it into this ad and
                  uploads it to your Meta ad account.
                </s-text>
              </>
            )}
          </s-stack>
        </s-box>
      ) : null}

      {/* ── THE ENLARGED PREVIEW, AND WHERE THE DECISION IS MADE ────────────
          An admin modal driven by `useAdminModal`, so focus trapping, the top
          layer and Escape come from the admin rather than being reimplemented.
          "Use this image" is HERE and only here — the thumbnail opens, it does
          not commit. */}
      <s-modal
        id={modalId}
        ref={modalRef}
        size="large"
        heading={
          previewing?.kind === "asset"
            ? "Image for this ad"
            : productTitle
              ? `Photo of ${productTitle}`
              : "Product photo"
        }
      >
        <s-stack gap="base">
          <s-paragraph>
            {previewing?.kind === "asset"
              ? "This image is already copied into your ad. Using it makes it the one this ad sends."
              : "Using this copies it into your ad and uploads it to your Meta ad account. Nothing goes live until you launch."}
          </s-paragraph>
          {previewing ? (
            <s-box background="subdued" borderRadius="base" padding="small-200">
              {/* Contained, like the chosen-image preview above: a product photo
                  can be any shape, and cropping it here would hide the thing the
                  merchant opened it to look at. */}
              {previewing.kind === "asset" ? (
                <StoredImage
                  src={previewing.url}
                  alt={previewing.altText ?? "Ad image"}
                  objectFit="contain"
                />
              ) : (
                <s-image
                  src={previewing.url}
                  alt={previewing.altText ?? `Photo of ${productTitle}`}
                  objectFit="contain"
                  inlineSize="fill"
                />
              )}
            </s-box>
          ) : null}
        </s-stack>
        <s-button slot="secondary-actions" commandFor={modalId} command="--hide">
          Close
        </s-button>
        {previewing ? (
          locked ? null : previewing.kind === "asset" ? (
            <s-button
              slot="primary-action"
              variant="primary"
              icon="check"
              loading={busy === `choose:${previewing.assetId}`}
              onClick={() => choose(previewing.assetId)}
            >
              Use this image
            </s-button>
          ) : (
            <s-button
              slot="primary-action"
              variant="primary"
              icon="check"
              loading={busy === `product:${previewing.url}`}
              disabled={!available}
              onClick={() => applyProductImage(previewing.url)}
            >
              Use this image
            </s-button>
          )
        ) : null}
      </s-modal>

      {/* ── THE OTHER IMAGES THIS AD HAS ────────────────────────────────────
          THE CHOSEN ONE IS NOT IN HERE. It is the large preview at the top of
          this panel, and rendering it again as a full-size card below was
          simply the same picture twice — the merchant reasonably read it as a
          duplicate. This strip is everything ELSE: earlier generations, other
          product photos already copied in, and anything that failed.

          Thumbnails for the same reason the product photos are: a row of
          alternatives is something to scan, and the one being considered is
          opened. */}
      {busy === "list" && assets === null ? (
        <s-stack direction="inline" gap="small-300">
          <s-spinner accessibilityLabel="Loading images" />
        </s-stack>
      ) : assets === null ? (
        <s-text color="subdued">
          {selectedId
            ? "Show images to swap this for another one."
            : "No image is attached. Show images to pick one, or make one with AI."}
        </s-text>
      ) : otherAssets.length === 0 ? (
        <s-text color="subdued">
          {selectedId
            ? "This ad has no other images. Make one with AI, or copy in another product photo."
            : "No images for this ad yet. A Meta ad usually needs one."}
        </s-text>
      ) : (
        <s-stack gap="small-200">
          <s-text type="strong">Other images for this ad</s-text>
          <s-stack direction="inline" gap="small-300">
            {otherAssets.map((asset) => {
              const uploaded = asset.status === "attached";
              const fromProduct = asset.source === "shopify_product";
              const failed = asset.status === "failed";
              const label = failed
                ? fromProduct
                  ? "Could not be copied"
                  : "Could not be made"
                : fromProduct
                  ? "Still being copied…"
                  : "Still being made…";

              // A picture is a button; a row with no picture is a tile that
              // states what happened and is not pressable.
              if (!asset.contentPath) {
                return (
                  <s-box
                    key={asset.id}
                    inlineSize="80px"
                    blockSize="80px"
                    padding="small-200"
                    border="base"
                    borderRadius="base"
                    background="subdued"
                  >
                    <s-text tone={failed ? "critical" : "neutral"}>{label}</s-text>
                  </s-box>
                );
              }

              const contentPath = asset.contentPath;
              return (
                <s-clickable
                  key={asset.id}
                  inlineSize="80px"
                  blockSize="80px"
                  borderRadius="base"
                  border="base"
                  overflow="hidden"
                  accessibilityLabel={`Preview ${fromProduct ? "product photo" : "generated image"}`}
                  onClick={() =>
                    setPreviewing({
                      kind: "asset",
                      url: contentPath,
                      altText: fromProduct ? "Product photo" : "Generated ad image",
                      assetId: asset.id,
                    })
                  }
                >
                  {/* Served through this app's own authenticated route, never
                      a bucket URL and never a signed link (D56). */}
                  <StoredImage
                    src={contentPath}
                    alt={fromProduct ? "Product photo" : "Generated ad image"}
                    objectFit="cover"
                  />
                  {uploaded ? <s-badge tone="neutral">Uploaded</s-badge> : null}
                </s-clickable>
              );
            })}
          </s-stack>
        </s-stack>
      )}
    </s-stack>
  );
}
