// ─────────────────────────────────────────────────────────────────────────────
// WHICH META PIXEL COUNTS AS SELECTED. Pure, no I/O.
//
// A Pixel is stored with the ad account it was verified against. It counts as
// selected ONLY while that is still the connection's ad account — so switching
// ad accounts can never carry a Pixel the new account may not be able to use
// into a Sales launch. One implementation, read by the serializer (what the UI
// shows) and by the launch assembly (what is sent), so the two cannot differ.
// ─────────────────────────────────────────────────────────────────────────────

export interface StoredPixelFields {
  adAccountId?: string | null;
  pixelId?: string | null;
  pixelName?: string | null;
  pixelAdAccountId?: string | null;
}

export function selectedMetaPixel(
  conn: StoredPixelFields,
): { pixelId: string; pixelName: string | null } | null {
  if (!conn.pixelId || !conn.adAccountId || !conn.pixelAdAccountId) return null;
  const account = conn.adAccountId.replace(/^act_/, "");
  const verifiedFor = conn.pixelAdAccountId.replace(/^act_/, "");
  if (account !== verifiedFor) return null;
  return { pixelId: conn.pixelId, pixelName: conn.pixelName ?? null };
}
