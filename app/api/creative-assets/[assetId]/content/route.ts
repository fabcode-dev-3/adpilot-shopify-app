// Ported from the SaaS `app/api/workspaces/[id]/creative-assets/[assetId]/content/route.ts` (Phase 8).
// Changed only where the conversion forces it:
//   · S3/S6: `currentUserId()` + `assertWorkspaceAccess(userId, id)` become
//     `requireWorkspace(request)` as the first statement; the workspace is the session's, `id` is
//     its own `_id` (never a URL segment) and the actor id is the Shopify staff `sub`.
//   · The session is the App Bridge session token on the request (there is no cookie inside the
//     admin iframe), so the client fetches the bytes with `fetch` and shows them as a `data:` URL.
//     The access re-check on every request and the key re-derived from the row (D56) are unchanged.
// Validation, refusals, repos, statuses and messages are the SaaS's unchanged.
import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findCreativeAsset } from "@/lib/db/repo/creative";
import { readCreativeAsset, creativeAssetKey } from "@/lib/creative/asset-storage";

// ─────────────────────────────────────────────────────────────────────────────
// SERVE ONE GENERATED IMAGE'S BYTES — THROUGH THE APP, TO ITS OWNER ONLY.
//
// This is the alternative to §3.6.3's short-lived signed URL, and the choice is
// argued in `lib/creative/asset-storage.ts`: a signed URL is a bearer token
// with a lifetime, and the shortest lifetime still outlives a revocation. This
// route re-checks `assertWorkspaceAccess` on EVERY request, so access ends the
// moment the Workspace is deleted or the user stops owning it — and it adds no
// dependency and no expiry policy to defend.
//
// FOUR THINGS IT DOES IN ORDER, and the order is the security model:
//
//   1. resolve the session from the SERVER, never the request;
//   2. `assertWorkspaceAccess` — the one authorization helper (invariant 2);
//   3. read the row as `{ _id, workspaceId }` (invariant 3), and
//   4. **RE-DERIVE the S3 key from that row.** No key from a URL, a query
//      string or a request body ever reaches storage — the only input this
//      route takes is an id, and `lib/storage/cloudinary.ts`'s guard refuses anything
//      outside `adpilot-shopify/` even so.
//
// `Content-Type` comes from the STORED allow-list value, never from a header or
// a filename — an unexpected type on a merchant-visible URL is how a stored
// file becomes an executed script. `nosniff` and a private cache go with it.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ assetId: string }> };

export async function GET(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const { assetId } = await ctx.params;

  const asset = await findCreativeAsset(workspace._id, assetId);
  if (!asset) {
    return NextResponse.json({ error: "That image was not found." }, { status: 404 });
  }

  if (!asset.s3Key || !asset.contentType) {
    // A `queued` or `failed` row has no bytes. Reported as "not yet", never as
    // a broken image or an empty 200.
    return NextResponse.json(
      { error: "This image has not been generated yet." },
      { status: 409 },
    );
  }

  const expectedKey = creativeAssetKey(workspace._id, asset._id, asset.contentType);
  if (asset.s3Key !== expectedKey) {
    return NextResponse.json(
      { error: "This image's stored location is not one this app recognises." },
      { status: 409 },
    );
  }

  let bytes: Uint8Array;
  try {
    bytes = await readCreativeAsset(expectedKey);
  } catch {
    // A failed read is not a finding: this says the file could not be read, not
    // that the image does not exist.
    return NextResponse.json(
      { error: "This image could not be read from storage right now." },
      { status: 502 },
    );
  }

  return new NextResponse(Buffer.from(bytes), {
    status: 200,
    headers: {
      "content-type": asset.contentType,
      "content-length": String(bytes.byteLength),
      // PRIVATE. A shared cache must never hold one merchant's creative.
      "cache-control": "private, max-age=300, must-revalidate",
      "x-content-type-options": "nosniff",
      "content-disposition": "inline",
    },
  });
}
