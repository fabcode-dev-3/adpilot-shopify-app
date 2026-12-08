import { createHash } from "node:crypto";
import {
  assertProjectScopedKey,
  assertProjectScopedPrefix,
  workspaceStoragePrefix,
  workspaceStorageKey,
  projectStoragePrefix,
  S3_PROJECT_PREFIX,
} from "../queue/keys";

// ─────────────────────────────────────────────────────────────────────────────
// THE ONLY MODULE IN THIS PROJECT THAT TALKS TO OBJECT STORAGE (Cloudinary).
//
// Cloudinary replaced S3. The shape of the boundary did not change, because the
// reasons for it did not:
//
//   **EVERY operation validates its key or prefix through the guards in
//   lib/queue/keys.ts before a request is built.** There is no code path here
//   that reaches Cloudinary without passing one, and a static test asserts that
//   nothing else in the project names the Cloudinary host or reads its secret.
//
// A Cloudinary account is the project's own, so there is no other application's
// data to protect — but the guards still earn their place: they keep one
// Workspace's files unaddressable from another's, and a key that travelled
// through a database row or a job payload is re-checked where it is USED.
//
// ── HOW A KEY MAPS ──
//
// Keys keep their shape and their extension, so every row that stores one keeps
// working: `adpilot-shopify/workspaces/{ws}/creative/{asset}.jpg`. Cloudinary names
// a file by `public_id` (the key WITHOUT its extension) and keeps the format
// separately, so `toPublicId` / `formatOf` convert in one place and a listing
// converts back (`public_id` + `format`).
//
// ── PRIVATE, ALWAYS ──
//
// Every asset is uploaded with `type=private`: the original is not reachable by
// URL at all, only through a signed API call made here. A merchant's generated
// creative is served by an authenticated route; it is never a public URL.
//
// ── WHAT THIS MODULE DELIBERATELY DOES NOT OFFER ──
//
// There is **no `deleteByPrefix(prefix)`**. `deleteWorkspaceObjects` takes a
// WORKSPACE ID, builds the prefix itself and re-checks every listed key before
// deleting — a function taking an arbitrary prefix would accept `adpilot-shopify/`
// (every Workspace) or `""` (the whole account). There is no account-level
// operation (no usage, no settings, no upload preset) and no listing without a
// prefix.
//
// ── CREDENTIALS ──
//
// `CLOUDINARY_API_SECRET` is read in ONE place, `config()`, used to sign and to
// build a Basic header, and is never logged or included in an error. A failed
// request is reported by STATUS only: Cloudinary's response body is discarded.
// ─────────────────────────────────────────────────────────────────────────────

const API_ORIGIN = "https://api.cloudinary.com/v1_1";
const UPLOAD_TIMEOUT_MS = 30_000;
const READ_TIMEOUT_MS = 20_000;
/** Cloudinary's Admin API deletes at most 100 public ids per call. */
const DELETE_BATCH = 100;
const LIST_PAGE = 500;

export class StorageNotConfiguredError extends Error {
  constructor(missing: readonly string[]) {
    super(
      `Object storage is not configured: ${missing.join(", ")} ${
        missing.length === 1 ? "is" : "are"
      } unset or invalid. No storage request was made.`,
    );
    this.name = "StorageNotConfiguredError";
  }
}

/** A storage request that did not succeed. Carries the status, never the body. */
export class StorageRequestError extends Error {
  readonly status: number;
  constructor(operation: string, status: number) {
    super(`Object storage ${operation} failed (HTTP ${status}).`);
    this.name = "StorageRequestError";
    this.status = status;
  }
}

const CONFIG_NAMES = ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"] as const;
const CLOUD_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function missingStorageConfig(): string[] {
  return CONFIG_NAMES.filter((name) => {
    const value = process.env[name];
    if (typeof value !== "string" || value.trim().length === 0) return true;
    // A cloud name becomes part of a URL path, so a malformed one is "not configured".
    return name === "CLOUDINARY_CLOUD_NAME" && !CLOUD_NAME.test(value.trim());
  });
}

/** Is storage usable at all? Callers degrade with a reason, never guess. */
export function isStorageConfigured(): boolean {
  return missingStorageConfig().length === 0;
}

interface Config {
  cloud: string;
  apiKey: string;
  apiSecret: string;
}

function config(): Config {
  const missing = missingStorageConfig();
  if (missing.length > 0) throw new StorageNotConfiguredError(missing);
  return {
    cloud: process.env.CLOUDINARY_CLOUD_NAME!.trim(),
    apiKey: process.env.CLOUDINARY_API_KEY!.trim(),
    apiSecret: process.env.CLOUDINARY_API_SECRET!.trim(),
  };
}

export interface StorageObject {
  key: string;
  size: number;
  lastModified: Date | null;
}

// ── key ⇄ public id ─────────────────────────────────────────────────────────

/** `a/b/c.jpg` → `a/b/c`. A key with no extension is its own public id. */
function toPublicId(key: string): string {
  const slash = key.lastIndexOf("/");
  const dot = key.lastIndexOf(".");
  return dot > slash ? key.slice(0, dot) : key;
}

/** `a/b/c.jpg` → `jpg`. */
function formatOf(key: string): string {
  const slash = key.lastIndexOf("/");
  const dot = key.lastIndexOf(".");
  return dot > slash ? key.slice(dot + 1).toLowerCase() : "";
}

const encodePath = (publicId: string): string => publicId.split("/").map(encodeURIComponent).join("/");

// ── signing ─────────────────────────────────────────────────────────────────

/**
 * Cloudinary's request signature: the signed parameters sorted by name and
 * joined as `k=v&k=v`, with the API secret appended, SHA-1 hashed. `file`,
 * `api_key`, `cloud_name` and `resource_type` are never part of it.
 */
function sign(params: Record<string, string>, secret: string): string {
  const body = Object.keys(params)
    .filter((name) => params[name] !== "")
    .sort()
    .map((name) => `${name}=${params[name]}`)
    .join("&");
  return createHash("sha1").update(body + secret).digest("hex");
}

function basicAuth(c: Config): string {
  return `Basic ${Buffer.from(`${c.apiKey}:${c.apiSecret}`).toString("base64")}`;
}

// ── writes ──────────────────────────────────────────────────────────────────

/**
 * Store one object inside a Workspace's own space.
 *
 * The key is built from the workspaceId and the segments, so a caller cannot
 * pass a key at all — the only way to name an object is to name the Workspace
 * that owns it.
 */
export async function putWorkspaceObject(input: {
  workspaceId: string;
  segments: string[];
  body: Buffer | Uint8Array | string;
  contentType: string;
  /** Accepted for call-site compatibility; assets are private and never cached publicly. */
  cacheControl?: string;
}): Promise<{ key: string }> {
  const key = assertProjectScopedKey(workspaceStorageKey(input.workspaceId, ...input.segments));
  const c = config();

  const publicId = toPublicId(key);
  const timestamp = String(Math.floor(Date.now() / 1000));
  // Only these are signed; `type=private` means the original has no public URL.
  const signed = { overwrite: "true", public_id: publicId, timestamp, type: "private" };

  const form = new FormData();
  const bytes = typeof input.body === "string" ? Buffer.from(input.body) : input.body;
  form.set("file", new Blob([bytes as BlobPart], { type: input.contentType }), "upload");
  for (const [name, value] of Object.entries(signed)) form.set(name, value);
  form.set("api_key", c.apiKey);
  form.set("signature", sign(signed, c.apiSecret));

  const response = await fetch(`${API_ORIGIN}/${c.cloud}/image/upload`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  if (!response.ok) throw new StorageRequestError("upload", response.status);
  return { key };
}

// ── reads ───────────────────────────────────────────────────────────────────

export async function getWorkspaceObject(key: string): Promise<Uint8Array> {
  const scoped = assertProjectScopedKey(key);
  const c = config();

  // A SIGNED download of the private original. The URL carries the signature and
  // the API key, so it is built, fetched and dropped here and never logged.
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signed: Record<string, string> = { public_id: toPublicId(scoped), timestamp, type: "private" };
  const format = formatOf(scoped);
  if (format) signed.format = format;
  const query = new URLSearchParams({ ...signed, api_key: c.apiKey, signature: sign(signed, c.apiSecret) });

  const response = await fetch(`${API_ORIGIN}/${c.cloud}/image/download?${query.toString()}`, {
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
  if (!response.ok) throw new StorageRequestError("download", response.status);
  return new Uint8Array(await response.arrayBuffer());
}

// ── NEW (Phase 7): the server-side image crop (CLAUDE.md §1/§9, option A) ────
//
// The SaaS cropped on a browser `<canvas>`. Polaris-only UI has no canvas, so Cloudinary
// performs the crop: `c_fill` to the role's exact output size, positioned by a gravity the
// merchant chose. Still no image processing in THIS process (D55) — Cloudinary derives the
// image and we only read its bytes.
//
// PRIVATE STAYS PRIVATE. A derived version of a `type=private` asset is reachable only by a
// SIGNED delivery URL. It is built, fetched and dropped HERE; it is never returned to a caller,
// never logged and never reaches the browser. The transformation is built from validated
// integers and a closed gravity list, so nothing from a request is spliced into it.

const DELIVERY_ORIGIN = "https://res.cloudinary.com";
const CROP_TIMEOUT_MS = 30_000;

export const CROP_GRAVITIES = ["center", "north", "south", "west", "east", "auto"] as const;
export type CropGravity = (typeof CROP_GRAVITIES)[number];

export interface ImageCrop {
  width: number;
  height: number;
  gravity: CropGravity;
  format: "jpg" | "png";
}

function cropTransformation(crop: ImageCrop): string {
  const dimension = (n: number) => Number.isInteger(n) && n > 0 && n <= 10_000;
  if (!dimension(crop.width) || !dimension(crop.height)) throw new Error("Invalid crop size.");
  if (!(CROP_GRAVITIES as readonly string[]).includes(crop.gravity)) throw new Error("Invalid crop gravity.");
  if (crop.format !== "jpg" && crop.format !== "png") throw new Error("Invalid crop format.");
  // Photos as JPEG at quality 90 and the logo as PNG — what the SaaS canvas exported.
  return `c_fill,g_${crop.gravity},h_${crop.height}${crop.format === "jpg" ? ",q_90" : ""},w_${crop.width}`;
}

/**
 * Cloudinary's delivery-URL signature: the first 8 characters of the URL-safe base64
 * SHA-1 of `{transformation}/{public_id}.{format}` followed by the API secret.
 */
function deliverySignature(toSign: string, secret: string): string {
  return createHash("sha1").update(toSign + secret).digest("base64url").slice(0, 8);
}

/** The bytes of a cropped derivative of one private object. */
export async function getWorkspaceImageCrop(key: string, crop: ImageCrop): Promise<Uint8Array> {
  const scoped = assertProjectScopedKey(key);
  const c = config();
  const transformation = cropTransformation(crop);
  const source = `${toPublicId(scoped)}.${crop.format}`;
  const signature = deliverySignature(`${transformation}/${source}`, c.apiSecret);
  const response = await fetch(
    `${DELIVERY_ORIGIN}/${c.cloud}/image/private/s--${signature}--/${transformation}/${encodePath(source)}`,
    { signal: AbortSignal.timeout(CROP_TIMEOUT_MS) },
  );
  if (!response.ok) throw new StorageRequestError("crop", response.status);
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * The pixel size Cloudinary recorded for one private object, or null when it is not
 * stated. Read from Cloudinary rather than from a request, so a crop is sized from the
 * stored image itself.
 */
export async function getWorkspaceImageSize(key: string): Promise<{ width: number; height: number } | null> {
  const scoped = assertProjectScopedKey(key);
  const c = config();
  const response = await fetch(
    `${API_ORIGIN}/${c.cloud}/resources/image/private/${encodePath(toPublicId(scoped))}`,
    { headers: { Authorization: basicAuth(c) }, signal: AbortSignal.timeout(READ_TIMEOUT_MS) },
  );
  if (!response.ok) throw new StorageRequestError("size", response.status);
  const body = (await response.json().catch(() => null)) as { width?: unknown; height?: unknown } | null;
  const width = body?.width;
  const height = body?.height;
  return typeof width === "number" && typeof height === "number" && width > 0 && height > 0
    ? { width, height }
    : null;
}

export async function workspaceObjectExists(key: string): Promise<boolean> {
  const scoped = assertProjectScopedKey(key);
  const c = config();
  const response = await fetch(
    `${API_ORIGIN}/${c.cloud}/resources/image/private/${encodePath(toPublicId(scoped))}`,
    { headers: { Authorization: basicAuth(c) }, signal: AbortSignal.timeout(READ_TIMEOUT_MS) },
  );
  if (response.ok) return true;
  // A 404 is a legitimate answer; anything else is a failure the caller must see
  // rather than have reported as "absent". "A failed read is never a finding"
  // applies to storage too — a permissions error read as "does not exist" is how
  // a cascade reports success having deleted nothing.
  if (response.status === 404) return false;
  throw new StorageRequestError("exists", response.status);
}

/**
 * List one Workspace's objects.
 *
 * TAKES A WORKSPACE ID, NOT A PREFIX. A listing without a prefix would enumerate
 * the whole account; this function cannot express that.
 */
export async function listWorkspaceObjects(
  workspaceId: string,
  options: { maxKeys?: number } = {},
): Promise<StorageObject[]> {
  const prefix = assertProjectScopedPrefix(workspaceStoragePrefix(workspaceId));
  const c = config();
  const cap = Math.min(Math.max(options.maxKeys ?? 1_000, 1), 100_000);
  const out: StorageObject[] = [];
  let cursor: string | undefined;

  do {
    const query = new URLSearchParams({ prefix, max_results: String(Math.min(LIST_PAGE, cap - out.length)) });
    if (cursor) query.set("next_cursor", cursor);
    const response = await fetch(`${API_ORIGIN}/${c.cloud}/resources/image/private?${query.toString()}`, {
      headers: { Authorization: basicAuth(c) },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    if (!response.ok) throw new StorageRequestError("list", response.status);

    const page = (await response.json().catch(() => null)) as {
      resources?: { public_id?: unknown; format?: unknown; bytes?: unknown; created_at?: unknown }[];
      next_cursor?: unknown;
    } | null;

    for (const entry of page?.resources ?? []) {
      if (typeof entry.public_id !== "string") continue;
      const key = typeof entry.format === "string" && entry.format ? `${entry.public_id}.${entry.format}` : entry.public_id;
      // BELT AND BRACES: the listing is the one place a key arrives from outside
      // this process, and a key we would later delete must be one we are sure about.
      if (!key.startsWith(prefix)) continue;
      out.push({
        key,
        size: typeof entry.bytes === "number" ? entry.bytes : 0,
        lastModified: typeof entry.created_at === "string" ? new Date(entry.created_at) : null,
      });
    }
    cursor = typeof page?.next_cursor === "string" && page.next_cursor ? page.next_cursor : undefined;
  } while (cursor && out.length < cap);

  return out;
}

// ── deletes ─────────────────────────────────────────────────────────────────

async function deletePublicIds(c: Config, publicIds: string[]): Promise<{ deleted: number; failed: string[] }> {
  const query = new URLSearchParams();
  for (const id of publicIds) query.append("public_ids[]", id);
  const response = await fetch(`${API_ORIGIN}/${c.cloud}/resources/image/private?${query.toString()}`, {
    method: "DELETE",
    headers: { Authorization: basicAuth(c) },
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
  if (!response.ok) throw new StorageRequestError("delete", response.status);

  const body = (await response.json().catch(() => null)) as { deleted?: Record<string, unknown> } | null;
  const result = body?.deleted ?? {};
  let deleted = 0;
  const failed: string[] = [];
  for (const id of publicIds) {
    // `not_found` means it is already gone — the outcome asked for.
    const state = result[id];
    if (state === "deleted" || state === "not_found") deleted += 1;
    else failed.push(id);
  }
  return { deleted, failed };
}

export async function deleteWorkspaceObject(key: string): Promise<void> {
  const scoped = assertProjectScopedKey(key);
  const outcome = await deletePublicIds(config(), [toPublicId(scoped)]);
  if (outcome.failed.length > 0) throw new StorageRequestError("delete", 500);
}

export interface PrefixDeletionResult {
  deleted: number;
  /** Keys that could not be removed, so a caller can report a partial cascade honestly. */
  failed: string[];
}

/**
 * Remove every object a Workspace owns — spec §5.2 step 4.
 *
 * TAKES A WORKSPACE ID. The prefix is built here from a validated UUID and
 * checked by `assertProjectScopedPrefix`, which refuses the project-wide
 * prefixes. EVERY KEY IS RE-CHECKED before it is batched: the keys come from a
 * listing — from outside this process — and a key we cannot vouch for is LEFT IN
 * PLACE rather than deleted.
 *
 * A partial failure is returned, not thrown, so the cascade records what it
 * removed instead of losing that fact to an exception.
 */
export async function deleteWorkspaceObjects(workspaceId: string): Promise<PrefixDeletionResult> {
  const prefix = assertProjectScopedPrefix(workspaceStoragePrefix(workspaceId));
  const objects = await listWorkspaceObjects(workspaceId, { maxKeys: 100_000 });
  if (objects.length === 0) return { deleted: 0, failed: [] };

  const keys = objects
    .map((object) => object.key)
    .filter((key) => {
      if (!key.startsWith(prefix)) return false;
      try {
        assertProjectScopedKey(key);
        return true;
      } catch {
        return false;
      }
    });

  const c = config();
  let deleted = 0;
  const failed: string[] = [];
  for (let index = 0; index < keys.length; index += DELETE_BATCH) {
    const batch = keys.slice(index, index + DELETE_BATCH);
    try {
      const outcome = await deletePublicIds(c, batch.map(toPublicId));
      deleted += outcome.deleted;
      // Report KEYS (what the rest of the project knows), not public ids.
      const bad = new Set(outcome.failed);
      for (const key of batch) if (bad.has(toPublicId(key))) failed.push(key);
    } catch {
      failed.push(...batch);
    }
  }
  return { deleted, failed };
}

/** Nothing to close: requests are plain `fetch`. Kept so a script's cleanup call still works. */
export function closeStorage(): void {}

/** Re-exported so a caller needs one import for the storage vocabulary. */
export { workspaceStoragePrefix, workspaceStorageKey, projectStoragePrefix, S3_PROJECT_PREFIX };
