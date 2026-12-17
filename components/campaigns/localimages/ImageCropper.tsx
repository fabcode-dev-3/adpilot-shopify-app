"use client";

import { useEffect, useState, useRef } from "react";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import { LOCAL_IMAGE_SPECS, type LocalImageRole, type LocalImageSource } from "@/lib/google-ads/local-campaign";
import { CROP_FOCUS_OPTIONS, isCropFocus, type CropFocus } from "@/lib/google-ads/local-crop-focus";
import { useAdminModal, type ModalElement } from "../useAdminModal";
import type { LocalImageView } from "./LocalImagesWorkspace";

// ─────────────────────────────────────────────────────────────────────────────
// THE CROP — the merchant decides what Google gets.
//
// Rebuilt for Phase 7 from ../adpilot-saas/components/campaigns/localimages/ImageCropper.tsx
// as OPTION A (user decision 2026-12-04, CLAUDE.md §1/§9): the SaaS drew a draggable frame on
// a `<canvas>` and exported it in the browser; Polaris has no canvas, so CLOUDINARY crops on
// its side. What is unchanged: Google's exact shapes, AutoAds AI never crops silently, the
// merchant SEES the result before anything is saved, the too-small refusal (`frameTooSmall`)
// and the server's re-check of the saved file.
//
// CHANGED (forced by option A):
//   · The frame is always the largest of the role's exact ratio (the SaaS cropper's starting
//     frame); the merchant chooses its POSITION with a focus `s-select` (Centre / Top / Bottom /
//     Left / Right / Automatic) instead of dragging it, and there is no frame-size slider.
//   · Props: the original is passed as a `Blob` (`original`, not an object-URL `src`), and the
//     server stores the approved crop itself (`PUT /api/pipelines/{id}/images/crop`), so
//     `onConfirm(blob)` became `onSaved(images)`. The only caller is `LocalImagesWorkspace`.
//   · The preview is shown as a `data:` URL in an `s-image` (the modal is drawn by the admin,
//     so an object URL of this frame cannot be relied on there).
// ─────────────────────────────────────────────────────────────────────────────

interface Staged {
  stagingId: string;
  width: number;
  height: number;
  tooSmall: string | null;
}

function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("unreadable"));
    reader.readAsDataURL(blob);
  });
}

export function ImageCropper({
  pipelineId,
  original,
  role,
  source,
  sourceImageUrl,
  onCancel,
  onSaved,
}: {
  pipelineId: string;
  /** The image as chosen: an upload, an AI image or a Shopify photo. Not stored until approved. */
  original: Blob;
  role: LocalImageRole;
  source: LocalImageSource;
  sourceImageUrl: string | null;
  onCancel: () => void;
  /** The approved crop was saved; the server's fresh list of images. */
  onSaved: (images: LocalImageView[]) => void;
}) {
  const spec = LOCAL_IMAGE_SPECS[role];
  const url = `/api/pipelines/${pipelineId}/images/crop`;
  const [staged, setStaged] = useState<Staged | null>(null);
  const [focus, setFocus] = useState<CropFocus>("center");
  const [preview, setPreview] = useState<{ key: string; src: string } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Cancel drops the staged original (best-effort) and closes. */
  function cancel() {
    if (staged) void fetch(`${url}?stagingId=${encodeURIComponent(staged.stagingId)}`, { method: "DELETE" }).catch(() => undefined);
    onCancel();
  }

  const modalRef = useRef<ModalElement | null>(null);
  const modalId = useAdminModal(modalRef, true, cancel, "image-cropper");

  // Stage the original once, privately, so Cloudinary can crop it.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const form = new FormData();
      form.set("role", role);
      form.set("file", original, "original");
      try {
        const res = await fetch(url, { method: "POST", body: form });
        const body = (await res.json().catch(() => null)) as (Staged & { error?: string }) | null;
        if (cancelled) return;
        if (!res.ok || !body?.stagingId) {
          setLoadError(body?.error ?? "This image could not be opened. Try a JPEG or PNG file.");
          return;
        }
        setStaged({ stagingId: body.stagingId, width: body.width, height: body.height, tooSmall: body.tooSmall });
      } catch {
        if (!cancelled) setLoadError("This image could not be opened. Check your connection and try again.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [original, role, url]);

  // The preview of the crop at the chosen focus, cropped by Cloudinary. Not stored.
  const previewKey = staged && !staged.tooSmall ? `${staged.stagingId}:${focus}` : null;
  useEffect(() => {
    if (!staged || staged.tooSmall) return;
    let cancelled = false;
    const key = `${staged.stagingId}:${focus}`;
    void (async () => {
      try {
        const res = await fetch(
          `${url}?stagingId=${encodeURIComponent(staged.stagingId)}&role=${role}&focus=${focus}`,
        );
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          if (!cancelled) setPreviewError(body?.error ?? "The crop could not be prepared. Try again.");
          return;
        }
        const src = await toDataUrl(await res.blob());
        if (!cancelled) {
          setPreviewError(null);
          setPreview({ key, src });
        }
      } catch {
        if (!cancelled) setPreviewError("The crop could not be prepared. Check your connection and try again.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [staged, focus, role, url]);

  const previewReady = preview !== null && preview.key === previewKey;
  const tooSmall = staged?.tooSmall ?? null;

  async function confirm() {
    if (!staged || tooSmall || !previewReady) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stagingId: staged.stagingId, role, focus, source, sourceImageUrl }),
      });
      const body = (await res.json().catch(() => null)) as { error?: string; images?: LocalImageView[] } | null;
      // The server's own sentence, so the reason shown is the reason enforced.
      if (!res.ok) {
        setError(body?.error ?? "The image could not be saved.");
        return;
      }
      onSaved(body?.images ?? []);
    } catch {
      setError("The image could not be saved. Check your connection and try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <s-modal id={modalId} ref={modalRef} heading={`Crop your ${spec.label.toLowerCase()} (${spec.ratioLabel})`} size="large">
      <s-stack gap="base">
        <s-paragraph>
          {`Google needs exactly ${spec.ratioLabel}. Choose which part of the image is kept, and check the result below. Nothing is saved until you press Use this crop.`}
        </s-paragraph>
        {loadError ? <ProblemBanner tone="critical" message={loadError} /> : null}
        {!staged && !loadError ? (
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-spinner accessibilityLabel="Preparing the image" size="base" />
            <s-text color="subdued">Preparing the image…</s-text>
          </s-stack>
        ) : null}

        {staged ? (
          <s-grid gridTemplateColumns="minmax(0, 20rem)">
            <s-select
              label="Keep this part of the image"
              value={focus}
              disabled={saving || Boolean(tooSmall)}
              onChange={(event) => {
                const next = event.currentTarget.value;
                if (isCropFocus(next)) setFocus(next);
              }}
            >
              {CROP_FOCUS_OPTIONS.map((option) => (
                <s-option key={option.value} value={option.value}>
                  {option.label}
                </s-option>
              ))}
            </s-select>
          </s-grid>
        ) : null}

        {staged && !tooSmall ? (
          previewReady ? (
            <s-box border="base" borderRadius="base" padding="small-200">
              <s-image
                src={preview.src}
                alt={`${spec.label} preview, ${staged.width}×${staged.height}`}
                aspectRatio={`${staged.width}/${staged.height}`}
                objectFit="contain"
                inlineSize="fill"
              />
            </s-box>
          ) : !previewError ? (
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-spinner accessibilityLabel="Cropping" size="base" />
              <s-text color="subdued">Cropping…</s-text>
            </s-stack>
          ) : null
        ) : null}

        {staged && !tooSmall ? (
          <s-paragraph>
            <s-text color="subdued">{`The saved image will be ${staged.width}×${staged.height} (${spec.ratioLabel}).`}</s-text>
          </s-paragraph>
        ) : null}
        {tooSmall ? (
          <ProblemBanner tone="warning" message={tooSmall.replace("Make the frame larger, or use a bigger image.", "Use a bigger image.")} />
        ) : null}
        {previewError ? <ProblemBanner tone="critical" message={previewError} /> : null}
        {error ? <ProblemBanner tone="critical" message={error} /> : null}
      </s-stack>

      <s-button
        slot="primary-action"
        variant="primary"
        loading={saving}
        disabled={!staged || Boolean(tooSmall) || !previewReady}
        onClick={() => void confirm()}
      >
        Use this crop
      </s-button>
      <s-button slot="secondary-actions" disabled={saving} commandFor={modalId} command="--hide">
        Cancel
      </s-button>
    </s-modal>
  );
}
