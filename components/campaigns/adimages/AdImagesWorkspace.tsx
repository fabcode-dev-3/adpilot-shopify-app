"use client";

import { useEffect, useEffectEvent, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import { AD_IMAGE_SLOTS } from "@/lib/meta-ads/ad-images";
import type { AdImageScope, AdImageView, AdImageRatioView } from "@/lib/meta-ads/ad-images";
import { productPhotosToUse } from "./bulk-photos";
import { StoredImage } from "./StoredImage";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD IMAGES SCREEN.
//
// ── IT DECIDES NOTHING ──
//
// Which products are here, what each one resolves to, and whether the step is
// done all come from the server — `loadAdImagesView` and the pure functions
// behind it. This component renders that answer and sends the merchant's
// presses back. A second opinion computed here would eventually disagree with
// the readiness gate, and the merchant would be reading the one that is not the
// gate.
//
// ── THREE SHAPES, ONE CARD, ONE APPROVAL ──
//
// A generated or uploaded image is ONE thing with three tabs, because that is
// the decision a merchant made. Approving is per card, never per tab.
//
// ── Phase 8 port (Polaris) ──
// Rebuilt from ../adpilot-saas/components/campaigns/adimages/AdImagesWorkspace.tsx. State,
// effects, handlers, helpers and copy are the SaaS's. Changed only where the conversion
// forces it:
//   · no `workspaceId` prop (S3); the API base is `/api/meta-pipelines/{id}/ad-images`;
//   · Card → s-section; Badge → s-badge; Alert → ProblemBanner / s-banner; the product
//     list's buttons → s-clickable; the ratio tabs → s-press-button;
//   · each upload shape's hidden file input → an `s-drop-zone` (same accepted types,
//     same one-file-per-shape request);
//   · stored pictures (`/api/creative-assets/{id}/content`) are drawn by `StoredImage`,
//     which fetches them with the session token — an `<img src>` to our API carries none;
//     a store photo (Shopify CDN) is an `s-image` / `StoredImage` pass-through;
//   · the image poll's timer body is a `useEffectEvent` (same 2.5 s interval, same
//     48-poll bound, same stop conditions);
//   · a disabled button's `title` tooltip (generation unavailable, Continue blocked) is
//     shown as visible text instead.
// ─────────────────────────────────────────────────────────────────────────────

/** Long enough that a finished job is picked up; short enough to feel live. */
const IMAGE_POLL_INTERVAL_MS = 2_500;
/** ~2 minutes. A generation that has not landed by then is not landing. */
const MAX_IMAGE_POLLS = 48;

/** Meta's own accepted still formats — the upload route refuses anything else. */
const UPLOAD_ACCEPT = "image/jpeg,image/png,image/webp";

export interface AdImagesView {
  format: string;
  scopes: AdImageScope[];
  readiness: { ready: number; total: number; missing: string[]; complete: boolean };
  resolution: Record<
    string,
    { kind: "approved"; imageId: string; source: string } | { kind: "product_photo"; url: string } | { kind: "none" }
  >;
  imageGenerationAvailable: boolean;
  locked: boolean;
}

export function AdImagesWorkspace({
  metaPipelineId,
  initial,
  nextHref,
  backHref,
}: {
  metaPipelineId: string;
  initial: AdImagesView;
  nextHref: string;
  backHref: string;
}) {
  const router = useRouter();
  const base = `/api/meta-pipelines/${metaPipelineId}/ad-images`;

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  // WHICH CARD IS OPEN. The one piece of state this screen holds — everything
  // else is the server's answer, re-read after each change.
  const [activeKey, setActiveKey] = useState<string>(
    scopeKeyOf(initial.scopes[0]?.productRef ?? null),
  );

  const carousel = initial.format === "carousel";
  const active =
    initial.scopes.find((scope) => scopeKeyOf(scope.productRef) === activeKey) ?? initial.scopes[0];

  /** Re-read the server's answer. Nothing here mutates the view locally. */
  function refresh() {
    startTransition(() => router.refresh());
  }

  // ── A QUEUED RATIO HAS TO BE RE-READ, NOT WAITED ON ─────────────────────
  //
  // `generate` ENQUEUES and the route answers 202 immediately, so the single
  // `refresh()` after it runs while all three assets are still `queued` — the
  // server correctly reports "no bytes yet" and the screen then sat on that
  // stale answer forever. The jobs finish ten seconds later and nothing ever
  // looked again, which is why a finished generation still read
  // "Still being made…" until a manual reload.
  //
  // So: while the SERVER still reports an unresolved ratio, re-read it. The
  // view is unchanged — this only asks the same question again, which is what
  // makes it safe for a screen that decides nothing.
  const awaitingBytes = initial.scopes.some((scope) =>
    scope.images.some((image) =>
      image.ratios.some((ratio) => ratio.contentPath === null && ratio.status !== "failed"),
    ),
  );
  const [polls, setPolls] = useState(0);
  const photoChoices = productPhotosToUse(initial.scopes, initial.resolution, scopeKeyOf);
  // BOUNDED. A job nothing consumes never settles, and a screen that polls a
  // dead queue forever is a worse lie than one that says it stopped looking.
  const stalled = polls >= MAX_IMAGE_POLLS;

  /** One re-read of the server's answer (the SaaS timer body). */
  const pollImages = useEffectEvent(() => {
    setPolls((count) => count + 1);
    router.refresh();
  });

  useEffect(() => {
    if (!awaitingBytes || stalled || initial.locked) return;
    const timer = setTimeout(() => pollImages(), IMAGE_POLL_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [awaitingBytes, stalled, initial]);

  async function send(url: string, init: RequestInit, failure: string) {
    setError(null);
    try {
      const res = await fetch(url, init);
      const payload = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setError(payload?.error ?? failure);
        return false;
      }
      refresh();
      return true;
    } catch {
      setError(failure);
      return false;
    }
  }

  async function generate(scope: AdImageScope) {
    setBusy(`generate:${scopeKeyOf(scope.productRef)}`);
    // A NEW RUN GETS A FRESH BUDGET, so an earlier stall does not stop this
    // one from ever being looked at.
    setPolls(0);
    await send(
      `${base}/generate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shopifyProductRef: scope.productRef }),
      },
      "That picture could not be requested. Nothing has been spent.",
    );
    setBusy(null);
  }

  async function approve(image: AdImageView, approved: boolean) {
    setBusy(`approve:${image.id}`);
    await send(
      `${base}/${image.id}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approved }),
      },
      "That picture could not be approved.",
    );
    setBusy(null);
  }

  async function remove(image: AdImageView) {
    setBusy(`delete:${image.id}`);
    await send(`${base}/${image.id}`, { method: "DELETE" }, "That picture could not be removed.");
    setBusy(null);
  }

  /**
   * USE EACH CARD'S OWN STORE PHOTO, in one press.
   *
   * It goes through the SAME route a single choice does, one card at a time, so
   * every card gets the identical checks (the photo must be one the product row
   * names; it is copied into storage and approved). It stops at the first
   * failure and says which product failed — a bulk action that carries on past
   * an error would leave a merchant guessing which cards are done. Cards that
   * already have an approved image are never touched.
   */
  async function applyAllProductPhotos() {
    const choices = productPhotosToUse(initial.scopes, initial.resolution, scopeKeyOf);
    if (choices.length === 0 || busy) return;
    setBusy("photos:all");
    setError(null);
    let done = 0;
    for (const choice of choices) {
      let failure: string | null = null;
      try {
        const res = await fetch(`${base}/product-photo`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ shopifyProductRef: choice.productRef, imageUrl: choice.imageUrl }),
        });
        if (!res.ok) {
          const payload = (await res.json().catch(() => null)) as { error?: string } | null;
          failure = payload?.error ?? "That photo could not be saved.";
        }
      } catch {
        failure = "That photo could not be saved.";
      }
      if (failure) {
        setError(
          `${done} of ${choices.length} photos were set. ${choice.productTitle ?? "A product"} stopped it: ${failure} ` +
            "The rest were not changed.",
        );
        break;
      }
      done += 1;
    }
    setBusy(null);
    refresh();
  }

  async function chooseProductPhoto(scope: AdImageScope, url: string | null) {
    setBusy(`photo:${scopeKeyOf(scope.productRef)}:${url ?? ""}`);
    await send(
      `${base}/product-photo`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shopifyProductRef: scope.productRef, imageUrl: url }),
      },
      "That photo could not be saved.",
    );
    setBusy(null);
  }

  async function upload(scope: AdImageScope, placement: string, file: File, adImageId?: string) {
    setBusy(`upload:${placement}`);
    const form = new FormData();
    form.append("file", file);
    form.append("placement", placement);
    if (scope.productRef) form.append("shopifyProductRef", scope.productRef);
    if (adImageId) form.append("adImageId", adImageId);
    await send(`${base}/upload`, { method: "POST", body: form }, "That upload did not work.");
    setBusy(null);
  }

  const uploadTarget = active?.images.find((image) => image.source === "upload");
  const uploadedCount =
    uploadTarget?.ratios.filter((ratio) => ratio.contentPath !== null).length ?? 0;

  return (
    <s-stack gap="large">
      {error ? <ProblemBanner tone="critical" message={error} onDismiss={() => setError(null)} /> : null}

      {/* ── which product we are picturing ─────────────────────────────────── */}
      <s-section heading={carousel ? "Carousel products" : "Your product"}>
        <s-stack gap="base">
          <s-paragraph>
            {carousel
              ? "Each carousel card uses its product photo by default. Generate or upload one only if you want a different picture for that card."
              : "This ad's product uses its own photo by default. Generate or upload one to use something else."}
          </s-paragraph>
          <s-text type="strong" tone={initial.readiness.complete ? "success" : undefined} color="subdued">
            {initial.readiness.ready} of {initial.readiness.total} products have an image
          </s-text>

          <s-grid gridTemplateColumns="repeat(auto-fill, minmax(14rem, 1fr))" gap="small-200">
            {initial.scopes.map((scope) => {
              const key = scopeKeyOf(scope.productRef);
              const resolved = initial.resolution[key] ?? { kind: "none" as const };
              const isActive = key === activeKey;
              return (
                <s-clickable
                  key={key}
                  onClick={() => setActiveKey(key)}
                  border={isActive ? "base strong" : "base"}
                  borderRadius="base"
                  padding="small-200"
                  background={isActive ? "strong" : "subdued"}
                  accessibilityLabel={scope.productTitle ?? "This ad"}
                >
                  <s-grid gridTemplateColumns="36px minmax(0, 1fr)" gap="small-200" alignItems="center">
                    <s-box inlineSize="36px" borderRadius="small" overflow="hidden" background="strong">
                      <ScopeThumb scope={scope} resolved={resolved} />
                    </s-box>
                    <s-stack gap="none">
                      <s-text type="strong">{scope.productTitle ?? "This ad"}</s-text>
                      {/* THE TWO STATES A MERCHANT READS, and they are the
                          server's verdict rather than a guess from what is on
                          screen. */}
                      {/* THE SOURCE IS NAMED, not just the fact that there is
                          one. "Image approved" left a merchant unable to tell
                          their own upload from a generated picture from the
                          shop's own photo — three different decisions that
                          look identical once something is on screen. */}
                      {resolved.kind === "approved" ? (
                        <s-text tone="success">
                          {resolved.source === "upload"
                            ? "Using your uploaded image"
                            : resolved.source === "product_photo"
                              ? "Using product photo"
                              : "Using generated image"}
                        </s-text>
                      ) : resolved.kind === "product_photo" ? (
                        // SHOWN, NOT CHOSEN. The store's photo is on screen but
                        // nothing has been copied in, so the launch cannot send it.
                        <s-text tone="warning">Product photo not selected yet</s-text>
                      ) : (
                        <s-text tone="critical">Needs an image</s-text>
                      )}
                    </s-stack>
                  </s-grid>
                </s-clickable>
              );
            })}
          </s-grid>

          {photoChoices.length > 0 && !initial.locked ? (
            <s-box border="base" borderRadius="base" padding="small-200" background="subdued">
              <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="base" alignItems="center">
                <s-text color="subdued">
                  {photoChoices.length === 1
                    ? "1 product is showing its store photo but has not chosen it yet."
                    : `${photoChoices.length} products are showing their store photo but have not chosen it yet.`}{" "}
                  Cards that already have an image are left as they are.
                </s-text>
                <s-button
                  onClick={() => void applyAllProductPhotos()}
                  loading={busy === "photos:all"}
                  disabled={busy !== null}
                >
                  {busy === "photos:all" ? "Setting photos…" : `Use product photos for all ${photoChoices.length} cards`}
                </s-button>
              </s-grid>
            </s-box>
          ) : null}

          {/* MISSING IS NAMED, NOT COUNTED. "One card has no picture" sends a
              merchant hunting; naming it does not. */}
          {initial.readiness.missing.length > 0 ? (
            <s-banner tone="warning">
              <s-paragraph>
                {initial.readiness.missing.length === 1
                  ? `${initial.readiness.missing[0]} has no image yet.`
                  : `${initial.readiness.missing.length} products have no image yet: ${initial.readiness.missing.join(", ")}.`}{" "}
                Every product in the ad needs one — Meta shows every card. A product photo
                counts once you choose &ldquo;Use this product photo&rdquo;.
              </s-paragraph>
              <AskAssistantButton />
            </s-banner>
          ) : null}
        </s-stack>
      </s-section>

      {active ? (
        <>
          {/* ── the product's own photos ─────────────────────────────────── */}
          {active.productImages.length > 0 ? (
            <s-section heading={`Photo for ${active.productTitle ?? "this product"}`}>
              <s-stack gap="base">
                <s-paragraph>
                  Pick which of this product&rsquo;s own photos the card uses. Nothing is copied or
                  re-cropped — it is the picture from your store.
                </s-paragraph>
                {/* ── WHAT THIS CARD IS ACTUALLY USING, and from where ──────
                    The ring below marks the photo this card is SET to, which
                    is not the same as the photo it would SEND: an approved
                    upload or generated image wins (`resolveScopeImage`). Both
                    marked and neither explained is how a merchant comes to
                    believe a product photo is live when it is not. */}
                {(() => {
                  const resolved = initial.resolution[activeKey] ?? { kind: "none" as const };
                  const selectedPhoto = selectedProductPhoto(active);
                  const photo =
                    selectedPhoto ?? active.chosenProductImage ?? active.productImages[0] ?? null;
                  return (
                    <s-box border="base" borderRadius="base" padding="small-200" background="subdued">
                      <s-grid gridTemplateColumns="40px minmax(0, 1fr)" gap="small-200" alignItems="center">
                        <s-box inlineSize="40px" borderRadius="small" overflow="hidden" background="strong">
                          {photo ? <s-image src={photo} alt="" aspectRatio="1/1" objectFit="cover" inlineSize="fill" /> : null}
                        </s-box>
                        <s-stack gap="none">
                          {resolved.kind === "approved" && resolved.source === "product_photo" ? (
                            <s-text type="strong" tone="success">
                              Selected — stored and ready to send
                            </s-text>
                          ) : resolved.kind === "product_photo" ? (
                            <s-text type="strong" tone="warning">
                              Not selected yet — choose a photo so it can be sent to Meta
                            </s-text>
                          ) : resolved.kind === "approved" ? (
                            <s-text type="strong" color="subdued">
                              Not in use —{" "}
                              {resolved.source === "upload"
                                ? "your uploaded image is approved for this card"
                                : "a generated image is approved for this card"}
                            </s-text>
                          ) : (
                            <s-text type="strong" color="subdued">
                              No photo chosen yet
                            </s-text>
                          )}
                          {/* THE EXACT SHOPIFY TITLE, so the association between
                              this photo and the product is never inferred. */}
                          <s-text color="subdued">{active.productTitle ?? "This ad"}</s-text>
                        </s-stack>
                      </s-grid>
                    </s-box>
                  );
                })()}

                {/* ONE CLICK IS THE DECISION — no separate Approve step. Choosing
                    copies the photo in as this card's own stored image, which is
                    what the launch can send; the border marks the one in use. */}
                <s-grid gridTemplateColumns="repeat(auto-fill, minmax(8rem, 1fr))" gap="base">
                  {active.productImages.map((url) => {
                    const selected = selectedProductPhoto(active) === url;
                    return (
                      <s-stack key={url} gap="small-200" alignItems="center">
                        <s-box
                          inlineSize="100%"
                          border={selected ? "large-100 base" : "base"}
                          borderRadius="small"
                          overflow="hidden"
                        >
                          <s-image src={url} alt="" aspectRatio="1/1" objectFit="cover" inlineSize="fill" />
                        </s-box>
                        {selected ? (
                          <s-badge tone="success">Selected</s-badge>
                        ) : (
                          <s-button
                            disabled={initial.locked || busy !== null}
                            loading={busy === `photo:${scopeKeyOf(active.productRef)}:${url}`}
                            onClick={() => void chooseProductPhoto(active, url)}
                          >
                            Use this product photo
                          </s-button>
                        )}
                      </s-stack>
                    );
                  })}
                </s-grid>
              </s-stack>
            </s-section>
          ) : null}

          {/* ── generated and uploaded versions ──────────────────────────── */}
          <s-section heading="Ad images">
            <s-stack gap="base">
              <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="base" alignItems="center">
                <s-paragraph>
                  One image, in the three shapes Meta runs. Approve the one this card should use.
                </s-paragraph>
                {initial.locked ? null : (
                  <s-button
                    icon="magic"
                    disabled={!initial.imageGenerationAvailable}
                    loading={busy === `generate:${scopeKeyOf(active.productRef)}`}
                    onClick={() => void generate(active)}
                  >
                    {active.images.some((image) => image.source === "generated")
                      ? "Generate another"
                      : "Generate with AI"}
                  </s-button>
                )}
              </s-grid>
              {!initial.locked && !initial.imageGenerationAvailable ? (
                <s-text color="subdued">Image generation is not configured for this deployment.</s-text>
              ) : null}

              {active.images.filter((image) => image.source !== "product_photo").length === 0 ? (
                <s-box border="base" borderRadius="base" padding="base" background="subdued">
                  <s-text color="subdued">
                    No image made yet.{" "}
                    {active.productImages.length > 0
                      ? "This card will use the product photo above, which is enough to run the ad."
                      : "Generate one or upload your own — this card has no product photo to fall back on."}
                  </s-text>
                </s-box>
              ) : (
                <s-grid gridTemplateColumns="repeat(auto-fill, minmax(16rem, 1fr))" gap="base">
                  {/* A chosen product photo is shown in its own card above,
                      not here — this list is generated and uploaded images. */}
                  {active.images
                    .filter((image) => image.source !== "product_photo")
                    .map((image) => (
                      <AdImageCard
                        key={image.id}
                        image={image}
                        locked={initial.locked}
                        stalled={stalled}
                        busy={busy}
                        onApprove={() => void approve(image, true)}
                        onUnapprove={() => void approve(image, false)}
                        onDelete={() => void remove(image)}
                      />
                    ))}
                </s-grid>
              )}
            </s-stack>
          </s-section>

          {/* ── upload your own ──────────────────────────────────────────── */}
          <s-section heading="Upload your own creative">
            <s-stack gap="base">
              <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="base" alignItems="center">
                <s-paragraph>
                  One file per shape. Your design is stored exactly as you made it — this app never
                  crops or re-frames it.
                </s-paragraph>
                {/* REMOVAL IS FOR THE WHOLE UPLOAD, and the label says so. The
                    routes store one uploaded creative per card with a file per
                    shape, and deleting is per creative — so a per-shape
                    "Remove" would be a button that quietly cleared the others. */}
                {uploadTarget && !initial.locked ? (
                  <s-button
                    variant="tertiary"
                    tone="critical"
                    loading={busy === `delete:${uploadTarget.id}`}
                    onClick={() => void remove(uploadTarget)}
                  >
                    Remove upload ({uploadedCount} {uploadedCount === 1 ? "shape" : "shapes"})
                  </s-button>
                ) : null}
              </s-grid>
              <s-grid gridTemplateColumns="repeat(auto-fill, minmax(12rem, 1fr))" gap="base">
                {AD_IMAGE_SLOTS.map((slot) => (
                  <s-box key={slot.placement}>
                    <UploadSlot
                      slot={slot}
                      // ONLY THE UPLOADED CREATIVE IS READ HERE. A generated
                      // image and the product's own photo are different
                      // sources with their own sections — showing either one
                      // in this card would make "Uploaded" a claim about a
                      // file the merchant never uploaded.
                      ratio={
                        uploadTarget?.ratios.find((entry) => entry.placement === slot.placement) ??
                        null
                      }
                      uploading={busy === `upload:${slot.placement}`}
                      disabled={initial.locked || busy !== null}
                      onFile={(file) =>
                        void upload(active, slot.placement, file, uploadTarget?.id)
                      }
                    />
                  </s-box>
                ))}
              </s-grid>
            </s-stack>
          </s-section>
        </>
      ) : null}

      {/* ── where this step goes next ─────────────────────────────────────── */}
      <s-stack gap="small-200">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-button onClick={() => router.push(backHref)}>Back to the ad</s-button>
          <s-button
            variant="primary"
            onClick={() => router.push(nextHref)}
            disabled={!initial.readiness.complete}
          >
            Continue to review
          </s-button>
        </s-stack>
        {initial.readiness.complete ? null : (
          <s-text color="subdued">Every product in this ad needs a picture first.</s-text>
        )}
        <s-text color="subdued">
          {pending ? "Refreshing…" : "Nothing here reaches Meta until you launch."}
        </s-text>
      </s-stack>
    </s-stack>
  );
}

/**
 * The store photo this card is ACTUALLY using: the one whose stored copy is the
 * card's approved image. Null when no product photo has been chosen and copied
 * in — even if one is being shown — because only a stored copy can be sent.
 */
function selectedProductPhoto(scope: AdImageScope): string | null {
  const chosen = scope.images.find((image) => image.approved && image.source === "product_photo");
  return chosen?.sourceImageUrl ?? null;
}

function scopeKeyOf(productRef: string | null): string {
  return productRef ?? "__ad__";
}

/**
 * ONE SHAPE OF THE MERCHANT'S OWN UPLOAD — filled, or plainly empty.
 *
 * ── WHY THIS IS NOT ONE DROPZONE THAT NEVER CHANGES ──
 *
 * Every shape used to render as the same dashed box whether or not a file was
 * in it, so a merchant who had just uploaded a 1:1 saw exactly what they saw
 * before uploading. The upload had worked; the screen simply never said so.
 *
 * ── THE THREE SHAPES ARE INDEPENDENT, AND NOTHING IS FAKED ──
 *
 * A filled shape shows ITS OWN file. An empty one says "No image uploaded" and
 * offers Upload — it never borrows the picture from a sibling shape, from the
 * generated image, or from the product photo, because a shape with no file is
 * a shape Meta will not run and saying otherwise would hide that.
 */
function UploadSlot({
  slot,
  ratio,
  uploading,
  disabled,
  onFile,
}: {
  slot: (typeof AD_IMAGE_SLOTS)[number];
  /** This shape's ratio of the UPLOADED creative only. Null when unfilled. */
  ratio: AdImageRatioView | null;
  uploading: boolean;
  disabled: boolean;
  onFile: (file: File) => void;
}) {
  // A new drop zone after each pick, so choosing the same file again still fires
  // (the SaaS cleared its hidden input's value for the same reason).
  const [pickKey, setPickKey] = useState(0);
  const filled = ratio?.contentPath != null;
  // MEASURED PIXELS WHEN THEY WERE MEASURED, otherwise the size this shape
  // asks for — and the two are labelled differently, because one describes the
  // merchant's file and the other describes the slot.
  const measured =
    typeof ratio?.width === "number" && typeof ratio?.height === "number"
      ? `${ratio.width}×${ratio.height}`
      : null;

  function picked(files: readonly File[] | undefined) {
    const file = files?.[0];
    setPickKey((key) => key + 1);
    if (file) onFile(file);
  }

  return (
    <s-stack gap="small-200">
      <s-stack direction="inline" gap="small-200" alignItems="center">
        <s-text type="strong">{slot.label}</s-text>
        <s-text color="subdued">{slot.sublabel}</s-text>
        {filled ? <s-badge tone="success">Uploaded</s-badge> : null}
      </s-stack>

      {filled ? (
        <>
          <s-box border="base" borderRadius="base" overflow="hidden" background="strong">
            <StoredImage
              src={ratio!.contentPath!}
              alt={`Your uploaded ${slot.label} creative`}
              aspectRatio="1/1"
              objectFit="contain"
            />
          </s-box>
          <s-text color="subdued">{measured ? measured : `${slot.size} slot`}</s-text>
          <s-drop-zone
            key={pickKey}
            label={uploading ? "Replacing…" : "Replace"}
            accessibilityLabel={`Replace your ${slot.label} creative`}
            accept={UPLOAD_ACCEPT}
            disabled={disabled}
            onChange={(event) => picked(event.currentTarget.files)}
          />
        </>
      ) : (
        <>
          <s-box border="base" borderRadius="base" padding="base" background="subdued">
            <s-stack gap="small-200" alignItems="center">
              <s-text color="subdued">{uploading ? "Uploading…" : "No image uploaded"}</s-text>
              <s-text color="subdued">{slot.size}</s-text>
              <s-drop-zone
                key={pickKey}
                label="Upload"
                accessibilityLabel={`Upload a ${slot.label} creative`}
                accept={UPLOAD_ACCEPT}
                disabled={disabled}
                onChange={(event) => picked(event.currentTarget.files)}
              />
            </s-stack>
          </s-box>
          <s-text color="subdued">JPEG, PNG or WebP</s-text>
        </>
      )}
    </s-stack>
  );
}

function ScopeThumb({
  scope,
  resolved,
}: {
  scope: AdImageScope;
  resolved: { kind: string };
}) {
  const approved = scope.images.find((image) => image.approved);
  const path = approved?.ratios.find((ratio) => ratio.contentPath)?.contentPath ?? null;
  const url =
    resolved.kind === "approved" && path
      ? path
      : (scope.chosenProductImage ?? scope.productImages[0] ?? null);
  if (!url) return null;
  return <StoredImage src={url} alt="" aspectRatio="1/1" />;
}

/**
 * ONE LOGICAL IMAGE — three shapes behind tabs, and one approval.
 *
 * The tab is local state and nothing else: switching shapes is looking at the
 * same decision from another angle, not making a different one.
 */
function AdImageCard({
  image,
  locked,
  stalled,
  busy,
  onApprove,
  onUnapprove,
  onDelete,
}: {
  image: AdImageView;
  locked: boolean;
  /** True once the screen has stopped re-reading — see `MAX_IMAGE_POLLS`. */
  stalled: boolean;
  busy: string | null;
  onApprove: () => void;
  onUnapprove: () => void;
  onDelete: () => void;
}) {
  const [activePlacement, setActivePlacement] = useState(AD_IMAGE_SLOTS[0].placement);
  const slot = AD_IMAGE_SLOTS.find((entry) => entry.placement === activePlacement)!;
  const ratio = image.ratios.find((entry) => entry.placement === activePlacement) ?? null;

  return (
    <s-box
      border={image.approved ? "large-100 base" : "base"}
      borderRadius="base"
      padding="small-200"
      background={image.approved ? "base" : "subdued"}
    >
      <s-stack gap="small-200">
        <s-grid gridTemplateColumns="repeat(3, minmax(0, 1fr))" gap="small-100">
          {/* THE BUTTON HOLDS ONLY THE RATIO. "4:5 Portrait Feed" and "9:16 Stories • Reels" are one
              unbroken line inside a button, and a third of a narrow card cannot hold them: the three
              labels ran into each other. The placement name is a caption under its button, where it
              can wrap. */}
          {AD_IMAGE_SLOTS.map((entry) => (
            <s-stack key={entry.placement} gap="small-100" alignItems="center">
              <s-press-button
                pressed={entry.placement === activePlacement}
                onClick={() => setActivePlacement(entry.placement)}
                accessibilityLabel={`${entry.label} · ${entry.sublabel}`}
                inlineSize="fill"
              >
                {entry.label}
              </s-press-button>
              <s-text color="subdued">{entry.sublabel}</s-text>
            </s-stack>
          ))}
        </s-grid>

        <s-box borderRadius="small" overflow="hidden" background="strong" minBlockSize="128px">
          {ratio?.contentPath ? (
            <StoredImage src={ratio.contentPath} alt={`Ad image ${slot.label}`} objectFit="contain" />
          ) : (
            <s-box padding="large">
              <s-text color="subdued">
                {/* THE REAL FAILURE, NAMED. The classified code is already on the
                    row; reporting only "could not be made" threw away the one
                    thing that says what to do about it. An unrecognised code is
                    NAMED, never diagnosed. */}
                {ratio?.status === "failed"
                  ? `This shape could not be made${
                      ratio.failureCode ? ` (${ratio.failureCode.replace(/_/g, " ")})` : ""
                    }. Generate again, or upload one.`
                  : ratio && stalled
                    ? "This shape has not reported back. It may still be running — reload to look again, or generate it again."
                    : ratio
                      ? "Still being made…"
                      : "This shape has not been made."}
              </s-text>
            </s-box>
          )}
        </s-box>

        <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="small-200" alignItems="center">
          <s-text color="subdued">{slot.size}</s-text>
          <s-badge tone={image.approved ? "success" : "neutral"}>
            {image.approved ? "Approved" : image.source === "upload" ? "Uploaded" : "Generated"}
          </s-badge>
        </s-grid>

        {locked ? null : (
          <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="small-200">
            {image.approved ? (
              <s-button loading={busy === `approve:${image.id}`} onClick={onUnapprove}>
                Un-approve
              </s-button>
            ) : (
              <s-button variant="primary" loading={busy === `approve:${image.id}`} onClick={onApprove}>
                Use this image
              </s-button>
            )}
            <s-button
              variant="tertiary"
              tone="critical"
              loading={busy === `delete:${image.id}`}
              onClick={onDelete}
            >
              Delete
            </s-button>
          </s-grid>
        )}
      </s-stack>
    </s-box>
  );
}
