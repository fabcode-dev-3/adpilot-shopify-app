"use client";

import { useEffect, useState, useRef } from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/polaris/useToast";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import {
  LOCAL_IMAGE_SPECS,
  sourceAllowedFor,
  type LocalImageRole,
  type LocalImageSource,
} from "@/lib/google-ads/local-campaign";
import { useAdminModal, type ModalElement } from "../useAdminModal";
import { ImageCropper } from "./ImageCropper";

// ─────────────────────────────────────────────────────────────────────────────
// THE IMAGES STEP for a Local store visits (Performance Max) or YouTube campaign.
//
// Three roles, each with what Google needs. Every source — upload, AI, or a
// Shopify product photo — opens the same crop, and only the merchant's
// confirmed crop is saved. The logo is upload-only (an AI or product image is
// not the business's logo). This component decides nothing about validity: the
// server re-checks every image and its sentence is shown verbatim.
//
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/localimages/
// LocalImagesWorkspace.tsx. State, handlers and copy are the SaaS's. Changed only where the
// conversion forces it:
//   · no `workspaceId` prop (S3); the API base is `/api/pipelines/{id}/images`;
//   · the hidden file input → one `s-drop-zone` per role ("Upload");
//   · the crop is option A (see `ImageCropper`): the chosen original is handed to the
//     cropper as a Blob, and the cropper saves the approved crop on the server, so
//     `saveCrop(blob)` became `onCropSaved(images)`;
//   · stored images are fetched with the session token (App Bridge adds it to `fetch`) and
//     shown as `data:` URLs in `s-image` — an `<img src>` to our API carries no token;
//   · Card → s-section, Badge → s-badge, Alert → ProblemBanner / s-banner, Modal → s-modal.
// ─────────────────────────────────────────────────────────────────────────────

export interface LocalImageView {
  id: string;
  role: LocalImageRole;
  source: LocalImageSource;
  width: number;
  height: number;
}

export interface ProductPhotoOption {
  url: string;
  title: string;
}

const ROLE_HINT: Readonly<Record<LocalImageRole, string>> = {
  landscape: "Shown wide across Google's sites and YouTube. At least 600×314.",
  square: "Shown in square spaces such as Gmail and Discover. At least 300×300.",
  logo: "Your own logo — upload only. At least 128×128; a PNG with a transparent background works best.",
};

const SOURCE_LABEL: Readonly<Record<LocalImageSource, string>> = {
  upload: "Uploaded",
  generated: "AI-generated",
  product_photo: "Shopify photo",
};

type Cropping = { role: LocalImageRole; original: Blob; source: LocalImageSource; sourceImageUrl: string | null };

export function LocalImagesWorkspace({
  pipelineId,
  images: initialImages,
  roles,
  productPhotos,
  locked,
}: {
  pipelineId: string;
  images: LocalImageView[];
  /** Which images this campaign takes (`imageRolesFor`). */
  roles: readonly LocalImageRole[];
  productPhotos: ProductPhotoOption[];
  locked: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const base = `/api/pipelines/${pipelineId}/images`;
  const [images, setImages] = useState(initialImages);
  const [cropping, setCropping] = useState<Cropping | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pickingPhoto, setPickingPhoto] = useState<LocalImageRole | null>(null);
  /** Remounts the drop zones after a pick, so choosing the same file again still opens the crop. */
  const [dropKey, setDropKey] = useState(0);

  function openCrop(next: Cropping) {
    setError(null);
    setCropping(next);
  }
  function closeCrop() {
    setCropping(null);
  }

  function onFile(role: LocalImageRole, files: readonly File[] | undefined) {
    const file = files?.[0];
    setDropKey((key) => key + 1);
    if (!file) return;
    openCrop({ role, original: file, source: "upload", sourceImageUrl: null });
  }

  async function generate(role: LocalImageRole) {
    setBusy(`generate:${role}`);
    setError(null);
    try {
      const res = await fetch(`${base}/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? "The image could not be generated. Try again.");
        return;
      }
      const blob = await res.blob();
      openCrop({ role, original: blob, source: "generated", sourceImageUrl: null });
    } catch {
      setError("The image could not be generated. Check your connection and try again.");
    } finally {
      setBusy(null);
    }
  }

  async function choosePhoto(role: LocalImageRole, url: string) {
    setPickingPhoto(null);
    setBusy(`photo:${role}`);
    setError(null);
    try {
      const res = await fetch(`${base}/product-photo?url=${encodeURIComponent(url)}`);
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? "That photo could not be loaded.");
        return;
      }
      const blob = await res.blob();
      openCrop({ role, original: blob, source: "product_photo", sourceImageUrl: url });
    } catch {
      setError("That photo could not be loaded. Check your connection and try again.");
    } finally {
      setBusy(null);
    }
  }

  function onCropSaved(next: LocalImageView[]) {
    if (!cropping) return;
    if (next.length > 0) setImages(next);
    toast.notify({ id: `local-image:${cropping.role}`, tone: "success", title: `${LOCAL_IMAGE_SPECS[cropping.role].label} saved` });
    closeCrop();
    router.refresh();
  }

  async function remove(image: LocalImageView) {
    setBusy(`remove:${image.id}`);
    setError(null);
    const res = await fetch(`${base}/${image.id}`, { method: "DELETE" });
    setBusy(null);
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      setError(body?.error ?? "The image could not be removed.");
      return;
    }
    setImages((current) => current.filter((row) => row.id !== image.id));
    router.refresh();
  }

  return (
    <s-stack gap="base">
      {error ? <ProblemBanner tone="critical" message={error} onDismiss={() => setError(null)} /> : null}
      {locked ? (
        <s-banner tone="info">
          <s-paragraph>
            This campaign has been sent to Google, so its images are shown here and can no longer be changed.
          </s-paragraph>
        </s-banner>
      ) : null}

      {roles.map((role) => {
        const spec = LOCAL_IMAGE_SPECS[role];
        const ofRole = images.filter((image) => image.role === role);
        const canAdd = !locked && ofRole.length < spec.max;
        return (
          <s-section key={role} heading={`${spec.label} (${spec.ratioLabel})`}>
            <s-stack gap="base">
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-badge tone={ofRole.length > 0 ? "success" : "neutral"}>
                  {ofRole.length > 0 ? `${ofRole.length} added` : "Required"}
                </s-badge>
                <s-text color="subdued">{ROLE_HINT[role]}</s-text>
              </s-stack>

              {ofRole.length > 0 ? (
                <s-grid gridTemplateColumns="repeat(auto-fill, minmax(12rem, 1fr))" gap="base">
                  {ofRole.map((image) => (
                    <s-box key={image.id} border="base" borderRadius="base" padding="small-200">
                      <s-stack gap="small-200">
                        <StoredImage
                          src={`${base}/${image.id}/content`}
                          alt={`${spec.label} ${image.width}×${image.height}`}
                          aspectRatio={`${image.width}/${image.height}`}
                        />
                        <s-stack direction="inline" gap="small-200" alignItems="center" justifyContent="space-between">
                          <s-text color="subdued">
                            {`${SOURCE_LABEL[image.source]} · ${image.width}×${image.height}`}
                          </s-text>
                          {!locked ? (
                            <s-button
                              variant="tertiary"
                              loading={busy === `remove:${image.id}`}
                              onClick={() => void remove(image)}
                            >
                              Remove
                            </s-button>
                          ) : null}
                        </s-stack>
                      </s-stack>
                    </s-box>
                  ))}
                </s-grid>
              ) : (
                <s-paragraph>
                  <s-text color="subdued">None yet. Google needs at least one before this campaign can launch.</s-text>
                </s-paragraph>
              )}

              {canAdd ? (
                <s-stack gap="small-200">
                  <s-drop-zone
                    key={`${role}:${dropKey}`}
                    label="Upload"
                    accessibilityLabel={`Upload a ${spec.label.toLowerCase()}`}
                    accept="image/jpeg,image/png"
                    disabled={busy !== null}
                    onChange={(event) => onFile(role, event.currentTarget.files)}
                  />
                  <s-stack direction="inline" gap="small-200">
                    {sourceAllowedFor(role, "generated") ? (
                      <s-button
                        loading={busy === `generate:${role}`}
                        onClick={() => void generate(role)}
                        disabled={busy !== null && busy !== `generate:${role}`}
                      >
                        {busy === `generate:${role}` ? "Generating…" : "Generate with AI"}
                      </s-button>
                    ) : null}
                    {sourceAllowedFor(role, "product_photo") && productPhotos.length > 0 ? (
                      <s-button
                        loading={busy === `photo:${role}`}
                        onClick={() => setPickingPhoto(role)}
                        disabled={busy !== null && busy !== `photo:${role}`}
                      >
                        Use a Shopify photo
                      </s-button>
                    ) : null}
                  </s-stack>
                </s-stack>
              ) : null}
            </s-stack>
          </s-section>
        );
      })}

      <ProductPhotoPicker
        open={pickingPhoto !== null}
        photos={productPhotos}
        onClose={() => setPickingPhoto(null)}
        onChoose={(url) => {
          if (pickingPhoto) void choosePhoto(pickingPhoto, url);
        }}
      />

      {cropping ? (
        <ImageCropper
          pipelineId={pipelineId}
          original={cropping.original}
          role={cropping.role}
          source={cropping.source}
          sourceImageUrl={cropping.sourceImageUrl}
          onCancel={closeCrop}
          onSaved={onCropSaved}
        />
      ) : null}
    </s-stack>
  );
}

/** The SaaS product-photo `Modal`, as an `s-modal` driven by id (see `useAdminModal`). */
function ProductPhotoPicker({
  open,
  photos,
  onClose,
  onChoose,
}: {
  open: boolean;
  photos: ProductPhotoOption[];
  onClose: () => void;
  onChoose: (url: string) => void;
}) {
  const modalRef = useRef<ModalElement | null>(null);
  const modalId = useAdminModal(modalRef, open, onClose, "product-photo-picker");
  return (
    <s-modal id={modalId} ref={modalRef} heading="Choose a product photo" size="large">
      <s-stack gap="base">
        <s-paragraph>
          From your synced Shopify store. You crop it to the right shape next; nothing is saved until you confirm.
        </s-paragraph>
        <s-grid gridTemplateColumns="repeat(auto-fill, minmax(9rem, 1fr))" gap="base">
          {photos.map((photo) => (
            <s-box key={photo.url} border="base" borderRadius="base" padding="small-200">
              <s-stack gap="small-200">
                <s-image src={photo.url} alt="" aspectRatio="1/1" objectFit="cover" inlineSize="fill" />
                <s-text color="subdued">{photo.title}</s-text>
                <s-button onClick={() => onChoose(photo.url)}>Use this photo</s-button>
              </s-stack>
            </s-box>
          ))}
        </s-grid>
      </s-stack>
      <s-button slot="secondary-actions" commandFor={modalId} command="--hide">
        Cancel
      </s-button>
    </s-modal>
  );
}

/**
 * One stored image, read through its authenticated content route. The SaaS used
 * `<img src>`, which sent its session cookie; here the session token travels only on
 * `fetch`, so the bytes are fetched and shown as a `data:` URL.
 */
function StoredImage({ src, alt, aspectRatio }: { src: string; alt: string; aspectRatio: `${number}/${number}` }) {
  const [loaded, setLoaded] = useState<{ for: string; data: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(src);
        if (!res.ok) return;
        const blob = await res.blob();
        const data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error("unreadable"));
          reader.readAsDataURL(blob);
        });
        if (!cancelled) setLoaded({ for: src, data });
      } catch {
        // Left as the placeholder: the image's details are still listed beside it.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [src]);

  // With no `src`, s-image draws its own placeholder while loading.
  return (
    <s-image
      src={loaded?.for === src ? loaded.data : undefined}
      alt={alt}
      aspectRatio={aspectRatio}
      objectFit="contain"
      inlineSize="fill"
    />
  );
}
