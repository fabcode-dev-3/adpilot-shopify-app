"use client";

import { useEffect, useState } from "react";

// ─────────────────────────────────────────────────────────────────────────────
// ONE AD PICTURE, drawn with `s-image` (Phase 8, new — no SaaS original).
//
// The SaaS drew `<img src>` straight at the authenticated content route
// (`/api/.../creative-assets/{id}/content`), which sent its session cookie. In the
// embedded app the session token travels only on `fetch` (App Bridge adds it), so an
// `s-image` pointed at our own API would arrive with no token and be refused. A path
// under `/api/` is therefore fetched and shown as a `data:` URL — the same approach the
// Phase 7 `LocalImagesWorkspace` takes. Any other URL (a Shopify product photo on the
// store's CDN) is public and is passed through unchanged.
//
// It decides nothing and stores nothing: it is a picture, and the server already chose
// which one.
// ─────────────────────────────────────────────────────────────────────────────

type AspectRatio = `${number}/${number}`;

export function StoredImage({
  src,
  alt,
  aspectRatio,
  objectFit = "cover",
}: {
  src: string;
  alt: string;
  aspectRatio?: AspectRatio;
  objectFit?: "cover" | "contain";
}) {
  const authenticated = src.startsWith("/api/");
  const [loaded, setLoaded] = useState<{ for: string; data: string } | null>(null);

  useEffect(() => {
    if (!authenticated) return;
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
        // Left as the placeholder: the state beside the picture still says what it is.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [src, authenticated]);

  // With no `src`, s-image draws its own placeholder while loading.
  const shown = authenticated ? (loaded?.for === src ? loaded.data : undefined) : src;
  return (
    <s-image src={shown} alt={alt} aspectRatio={aspectRatio} objectFit={objectFit} inlineSize="fill" />
  );
}
