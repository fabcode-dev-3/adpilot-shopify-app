import { putWorkspaceObject, getWorkspaceObject } from "../storage/cloudinary";
import { workspaceStorageKey } from "../queue/keys";
import { extensionForImageType } from "../images/replicate";

// ─────────────────────────────────────────────────────────────────────────────
// WHERE A GENERATED IMAGE LIVES. One folder, one naming rule, no choices.
//
// `adpilot-shopify/workspaces/{workspaceId}/creative/{assetId}.{ext}`
//  ^^^^^^^^^^^^ this project    ^^^^^^^^^^^ this tenant      ^^^^^ our own id
//
// Both boundaries are D39's, unchanged and not re-implemented here: the project
// prefix and the workspace prefix are built by `workspaceStorageKey`, and
// `lib/storage/cloudinary.ts` re-asserts them on every operation. This module adds only
// the naming rule and the type allow-list.
//
// ── THE FILENAME IS OUR OWN UUID, NEVER ANYTHING A MODEL OR A USER SUPPLIED ──
//
// `assertKeySegment` would refuse a path-shaped name anyway, but the reason to
// use the asset id is stronger than that: the key is derivable from the row and
// the row from the key, so an orphan in either direction is findable. A
// provider-supplied filename would be neither.
//
// ── THERE IS NO SIGNED URL, AND THAT IS A DECISION ──
//
// §3.6.3 asks for short-lived signed URLs, which is one correct answer to
// "how does a merchant see their creative". This project uses the other one: the
// bytes are served by an authenticated route that re-checks
// `assertWorkspaceAccess` on every request. It needs no new dependency
// (a presigner or signed delivery URLs), no expiry policy to pick and defend, and no
// URL that keeps working after a Workspace is deleted or a user loses access —
// a signed URL is a bearer token with a lifetime, and the shortest lifetime
// still outlives a revocation.
//
// Meta never needs a URL either: `uploadMetaAdImage` sends the BYTES and gets an
// `image_hash` back, so no object in storage is ever made reachable to
// anyone but the workspace's own owner.
// ─────────────────────────────────────────────────────────────────────────────

export const CREATIVE_FOLDER = "creative";

/**
 * The object key for one asset. Pure, so a test can assert the shape without
 * touching storage — and so the route serving the bytes and the job storing them
 * derive the same key from the same row.
 */
export function creativeAssetKey(
  workspaceId: string,
  assetId: string,
  contentType: string,
): string {
  const extension = extensionForImageType(contentType);
  return workspaceStorageKey(workspaceId, CREATIVE_FOLDER, `${assetId}.${extension}`);
}

export async function putCreativeAsset(input: {
  workspaceId: string;
  assetId: string;
  bytes: Uint8Array;
  contentType: string;
}): Promise<{ key: string; byteSize: number }> {
  const extension = extensionForImageType(input.contentType);
  const { key } = await putWorkspaceObject({
    workspaceId: input.workspaceId,
    segments: [CREATIVE_FOLDER, `${input.assetId}.${extension}`],
    body: input.bytes,
    contentType: input.contentType,
    // Private, and cached only by the merchant's own browser — the object is
    // served through an authenticated route, so a shared cache must not hold it.
    cacheControl: "private, max-age=300",
  });
  return { key, byteSize: input.bytes.byteLength };
}

/**
 * Read one asset's bytes.
 *
 * TAKES A KEY, AND THE CALLER MUST HAVE READ THE ROW FIRST. That is not a
 * loophole: `lib/storage/cloudinary.ts` refuses any key outside `adpilot-shopify/`, the
 * only keys in circulation come from `creative_assets` rows that were fetched
 * with `{ _id, workspaceId }`, and the serving route re-derives the expected key
 * from the row rather than trusting one from the request.
 */
export async function readCreativeAsset(key: string): Promise<Uint8Array> {
  return getWorkspaceObject(key);
}
