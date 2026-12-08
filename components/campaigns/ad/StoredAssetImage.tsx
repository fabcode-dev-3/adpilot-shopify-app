"use client";

import { useEffect, useState } from "react";

// ─────────────────────────────────────────────────────────────────────────────
// ONE CREATIVE ASSET'S PIXELS, read through this app's authenticated content route.
//
// New in Phase 8 (no SaaS counterpart). The SaaS drew `<img src="/api/workspaces/:id/
// creative-assets/:assetId/content">`, which carried its session cookie. Inside the admin
// iframe the session is the App Bridge session token, which travels only on `fetch` — so the
// bytes are fetched here and shown as a `data:` URL in an `s-image`, exactly as Phase 7's
// `LocalImagesWorkspace` does for Google images. The route still re-checks access and
// re-derives the storage key from the row on every request (D56); nothing here builds a
// storage URL or a signed link.
//
// It lives in its own file so `AdMediaPanel` keeps the SaaS property its tests pin: the panel
// itself has no effect and makes every request inside a click handler. Loading the picture a
// row already has is not a request the panel makes — it is the image the SaaS `<img>` loaded.
// ─────────────────────────────────────────────────────────────────────────────

export function StoredAssetImage({
  src,
  alt,
  objectFit = "contain",
}: {
  /** `/api/creative-assets/{assetId}/content` — a path on this app, never a bucket URL. */
  src: string;
  alt: string;
  objectFit?: "contain" | "cover";
}) {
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
        // Left as the placeholder: the rest of the panel still says what this image is.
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
      objectFit={objectFit}
      inlineSize="fill"
    />
  );
}
