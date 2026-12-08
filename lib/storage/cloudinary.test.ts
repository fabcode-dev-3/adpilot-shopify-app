import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  putWorkspaceObject,
  getWorkspaceObject,
  workspaceObjectExists,
  listWorkspaceObjects,
  deleteWorkspaceObject,
  deleteWorkspaceObjects,
  isStorageConfigured,
  missingStorageConfig,
  StorageNotConfiguredError,
  StorageRequestError,
} from "./cloudinary";

// The Cloudinary boundary against a FAKE `fetch`. What is pinned: the request
// shapes (signed upload, signed private download, Basic-auth Admin API), the key
// ⇄ public-id mapping, that a failure never reads as "absent", that a delete is
// workspace-scoped, and that nothing secret leaves in an error. Not pinned, and
// not claimable from here: Cloudinary's acceptance of any of it.

const WS_A = "11111111-1111-4111-8111-111111111111";
const WS_B = "11111111-1111-4111-8111-111111111112";
const SECRET = "test-secret-value";
const original = { ...process.env };
const realFetch = globalThis.fetch;

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  form: FormData | null;
}
let calls: Call[] = [];
let respond: (call: Call) => Response = () => new Response("{}", { status: 200 });

beforeEach(() => {
  process.env.CLOUDINARY_CLOUD_NAME = "demo-cloud";
  process.env.CLOUDINARY_API_KEY = "12345";
  process.env.CLOUDINARY_API_SECRET = SECRET;
  calls = [];
  respond = () => new Response("{}", { status: 200 });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      form: init?.body instanceof FormData ? init.body : null,
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"]) {
    if (original[name] === undefined) delete process.env[name];
    else process.env[name] = original[name];
  }
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");

// ── configuration ───────────────────────────────────────────────────────────

test("storage is configured only when all three values are present and the cloud name is sane", () => {
  assert.equal(isStorageConfigured(), true);
  process.env.CLOUDINARY_API_SECRET = "  ";
  assert.deepEqual(missingStorageConfig(), ["CLOUDINARY_API_SECRET"]);
  process.env.CLOUDINARY_API_SECRET = SECRET;
  // A cloud name becomes part of a URL path, so a malformed one is not configured.
  for (const bad of ["a/b", "x.evil.com", "a b", "../x", "a?b"]) {
    process.env.CLOUDINARY_CLOUD_NAME = bad;
    assert.deepEqual(missingStorageConfig(), ["CLOUDINARY_CLOUD_NAME"], bad);
  }
});

test("an unconfigured call throws a refusal and makes NO request", async () => {
  delete process.env.CLOUDINARY_API_KEY;
  await assert.rejects(
    putWorkspaceObject({ workspaceId: WS_A, segments: ["creative", "a.jpg"], body: new Uint8Array([1]), contentType: "image/jpeg" }),
    StorageNotConfiguredError,
  );
  assert.equal(calls.length, 0);
});

// ── upload ──────────────────────────────────────────────────────────────────

test("an upload is SIGNED, PRIVATE, overwrites, and names the file without its extension", async () => {
  respond = () => json({ public_id: "x" });
  const { key } = await putWorkspaceObject({
    workspaceId: WS_A,
    segments: ["creative", "asset-1.jpg"],
    body: new Uint8Array([1, 2, 3]),
    contentType: "image/jpeg",
  });
  assert.equal(key, `adpilot-shopify/workspaces/${WS_A}/creative/asset-1.jpg`);

  const call = calls[0]!;
  assert.equal(call.method, "POST");
  assert.equal(call.url, "https://api.cloudinary.com/v1_1/demo-cloud/image/upload");
  const form = call.form!;
  const publicId = `adpilot-shopify/workspaces/${WS_A}/creative/asset-1`;
  assert.equal(form.get("public_id"), publicId);
  assert.equal(form.get("type"), "private");
  assert.equal(form.get("overwrite"), "true");
  assert.equal(form.get("api_key"), "12345");
  assert.ok(form.get("file") instanceof Blob);
  // The signature is over the sorted signed parameters + the secret — never over the file or the key.
  const ts = String(form.get("timestamp"));
  assert.equal(form.get("signature"), sha1(`overwrite=true&public_id=${publicId}&timestamp=${ts}&type=private${SECRET}`));
  // The secret itself is never sent.
  assert.equal([...form.values()].some((v) => typeof v === "string" && v.includes(SECRET)), false);
});

test("an upload refused by Cloudinary throws a status-only error that carries no secret", async () => {
  respond = () => new Response(`{"error":{"message":"bad ${SECRET}"}}`, { status: 401 });
  await assert.rejects(
    putWorkspaceObject({ workspaceId: WS_A, segments: ["creative", "a.png"], body: new Uint8Array([1]), contentType: "image/png" }),
    (err: unknown) => {
      assert.ok(err instanceof StorageRequestError);
      assert.equal(err.status, 401);
      assert.equal(err.message.includes(SECRET), false);
      return true;
    },
  );
});

// ── download ────────────────────────────────────────────────────────────────

test("a read is a SIGNED private download, with the original format", async () => {
  respond = () => new Response(new Uint8Array([9, 8, 7]), { status: 200 });
  const key = `adpilot-shopify/workspaces/${WS_A}/creative/asset-1.webp`;
  const bytes = await getWorkspaceObject(key);
  assert.deepEqual([...bytes], [9, 8, 7]);

  const url = new URL(calls[0]!.url);
  assert.equal(url.origin + url.pathname, "https://api.cloudinary.com/v1_1/demo-cloud/image/download");
  const q = url.searchParams;
  assert.equal(q.get("public_id"), `adpilot-shopify/workspaces/${WS_A}/creative/asset-1`);
  assert.equal(q.get("format"), "webp");
  assert.equal(q.get("type"), "private");
  assert.equal(q.get("api_key"), "12345");
  const ts = q.get("timestamp");
  assert.equal(q.get("signature"), sha1(`format=webp&public_id=${q.get("public_id")}&timestamp=${ts}&type=private${SECRET}`));
  assert.equal(url.toString().includes(SECRET), false);
});

test("a key outside the project prefix never reaches the network", async () => {
  for (const key of ["pixelfex/x.png", "uploads/a.jpg", "", `adpilot-shopify/../x.jpg`]) {
    await assert.rejects(getWorkspaceObject(key));
    await assert.rejects(workspaceObjectExists(key));
    await assert.rejects(deleteWorkspaceObject(key));
  }
  assert.equal(calls.length, 0);
});

// ── exists ──────────────────────────────────────────────────────────────────

test("exists: 200 is true, 404 is false, and any other failure THROWS — never 'absent'", async () => {
  const key = `adpilot-shopify/workspaces/${WS_A}/creative/a.jpg`;
  respond = () => json({});
  assert.equal(await workspaceObjectExists(key), true);
  assert.match(calls[0]!.url, /\/resources\/image\/private\/adpilot-shopify\/workspaces\/[^/]+\/creative\/a$/);
  assert.match(calls[0]!.headers.Authorization ?? "", /^Basic /);
  assert.equal(Buffer.from((calls[0]!.headers.Authorization ?? "").slice(6), "base64").toString(), `12345:${SECRET}`);

  respond = () => json({}, 404);
  assert.equal(await workspaceObjectExists(key), false);
  respond = () => json({}, 403);
  await assert.rejects(workspaceObjectExists(key), StorageRequestError);
  respond = () => json({}, 500);
  await assert.rejects(workspaceObjectExists(key), StorageRequestError);
});

// ── list ────────────────────────────────────────────────────────────────────

test("a listing always carries the workspace's prefix, pages by cursor, and rebuilds keys with their format", async () => {
  let page = 0;
  respond = () => {
    page += 1;
    return page === 1
      ? json({ resources: [{ public_id: `adpilot-shopify/workspaces/${WS_A}/creative/a`, format: "jpg", bytes: 10, created_at: "2026-10-01T00:00:00Z" }], next_cursor: "c2" })
      : json({ resources: [{ public_id: `adpilot-shopify/workspaces/${WS_A}/creative/b`, format: "png", bytes: 20 }] });
  };
  const objects = await listWorkspaceObjects(WS_A);
  assert.deepEqual(objects.map((o) => o.key), [
    `adpilot-shopify/workspaces/${WS_A}/creative/a.jpg`,
    `adpilot-shopify/workspaces/${WS_A}/creative/b.png`,
  ]);
  assert.equal(objects[0]!.size, 10);
  for (const call of calls) assert.equal(new URL(call.url).searchParams.get("prefix"), `adpilot-shopify/workspaces/${WS_A}/`);
  assert.equal(new URL(calls[1]!.url).searchParams.get("next_cursor"), "c2");
});

test("a listing drops anything outside the prefix, and a failed listing throws", async () => {
  respond = () =>
    json({
      resources: [
        { public_id: `adpilot-shopify/workspaces/${WS_A}/creative/a`, format: "jpg" },
        { public_id: `adpilot-shopify/workspaces/${WS_B}/creative/a`, format: "jpg" },
        { public_id: "someone-else/x", format: "jpg" },
      ],
    });
  assert.deepEqual((await listWorkspaceObjects(WS_A)).map((o) => o.key), [`adpilot-shopify/workspaces/${WS_A}/creative/a.jpg`]);
  respond = () => json({}, 500);
  await assert.rejects(listWorkspaceObjects(WS_A), StorageRequestError);
});

test("a non-UUID workspace id cannot produce a listing request", async () => {
  for (const bad of ["", "..", "*", "all"]) await assert.rejects(listWorkspaceObjects(bad));
  assert.equal(calls.length, 0);
});

// ── delete ──────────────────────────────────────────────────────────────────

test("deleting a workspace lists ITS prefix, re-checks every key, and deletes in batches of 100", async () => {
  const mine = Array.from({ length: 230 }, (_, i) => `adpilot-shopify/workspaces/${WS_A}/creative/a${i}`);
  respond = (call) => {
    if (call.method === "DELETE") {
      const ids = new URL(call.url).searchParams.getAll("public_ids[]");
      return json({ deleted: Object.fromEntries(ids.map((id) => [id, "deleted"])) });
    }
    return json({ resources: mine.map((id) => ({ public_id: id, format: "jpg" })) });
  };
  const result = await deleteWorkspaceObjects(WS_A);
  assert.deepEqual(result, { deleted: 230, failed: [] });

  const deletes = calls.filter((c) => c.method === "DELETE");
  assert.deepEqual(deletes.map((c) => new URL(c.url).searchParams.getAll("public_ids[]").length), [100, 100, 30]);
  // Only this workspace's ids were ever sent.
  for (const c of deletes) {
    for (const id of new URL(c.url).searchParams.getAll("public_ids[]")) assert.ok(id.startsWith(`adpilot-shopify/workspaces/${WS_A}/`));
  }
});

test("a partial delete is REPORTED with keys, not thrown; already-gone counts as deleted", async () => {
  const a = `adpilot-shopify/workspaces/${WS_A}/creative/a`;
  const b = `adpilot-shopify/workspaces/${WS_A}/creative/b`;
  const c = `adpilot-shopify/workspaces/${WS_A}/creative/c`;
  respond = (call) =>
    call.method === "DELETE"
      ? json({ deleted: { [a]: "deleted", [b]: "not_found", [c]: "error" } })
      : json({ resources: [a, b, c].map((id) => ({ public_id: id, format: "jpg" })) });
  const result = await deleteWorkspaceObjects(WS_A);
  assert.equal(result.deleted, 2);
  assert.deepEqual(result.failed, [`${c}.jpg`]);
});

test("a delete request that fails is reported as failed keys, and an empty workspace deletes nothing", async () => {
  respond = (call) =>
    call.method === "DELETE"
      ? json({}, 500)
      : json({ resources: [{ public_id: `adpilot-shopify/workspaces/${WS_A}/creative/a`, format: "jpg" }] });
  const failed = await deleteWorkspaceObjects(WS_A);
  assert.equal(failed.deleted, 0);
  assert.equal(failed.failed.length, 1);

  calls = [];
  respond = () => json({ resources: [] });
  assert.deepEqual(await deleteWorkspaceObjects(WS_A), { deleted: 0, failed: [] });
  assert.equal(calls.filter((c) => c.method === "DELETE").length, 0);
});

test("deleting one object sends one scoped public id", async () => {
  const key = `adpilot-shopify/workspaces/${WS_A}/creative/a.jpg`;
  respond = () => json({ deleted: { [`adpilot-shopify/workspaces/${WS_A}/creative/a`]: "deleted" } });
  await deleteWorkspaceObject(key);
  assert.deepEqual(new URL(calls[0]!.url).searchParams.getAll("public_ids[]"), [`adpilot-shopify/workspaces/${WS_A}/creative/a`]);
  respond = () => json({ deleted: { [`adpilot-shopify/workspaces/${WS_A}/creative/a`]: "error" } });
  await assert.rejects(deleteWorkspaceObject(key), StorageRequestError);
});
