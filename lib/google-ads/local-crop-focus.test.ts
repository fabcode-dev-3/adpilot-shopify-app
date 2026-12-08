import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  CROP_FOCUS_GRAVITY,
  CROP_FOCUS_OPTIONS,
  CROP_FOCUS_VALUES,
  cropOutput,
  cropPlan,
  isCropFocus,
  isStagingId,
} from "./local-crop-focus";
import { initialFrame, outputSize } from "./local-crop";
import { localImageProblem } from "./local-campaign";
import { getWorkspaceImageCrop, getWorkspaceImageSize, StorageRequestError, workspaceStorageKey } from "../storage/cloudinary";

// NEW (Phase 7): the option-A crop (CLAUDE.md §1/§9). Pure geometry, plus the storage
// boundary's two new calls against a FAKE `fetch` — Cloudinary is never contacted.

const WS = "11111111-1111-4111-8111-111111111111";
const SECRET = "test-secret-value";
const original = { ...process.env };
const realFetch = globalThis.fetch;
let calls: { url: string; headers: Record<string, string> }[] = [];
let respond: () => Response = () => new Response("{}", { status: 200 });

beforeEach(() => {
  process.env.CLOUDINARY_CLOUD_NAME = "demo-cloud";
  process.env.CLOUDINARY_API_KEY = "12345";
  process.env.CLOUDINARY_API_SECRET = SECRET;
  calls = [];
  respond = () => new Response("{}", { status: 200 });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
    return respond();
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"]) {
    if (original[name] === undefined) delete process.env[name];
    else process.env[name] = original[name];
  }
});

// ── the geometry is the SaaS cropper's ──────────────────────────────────────

test("the crop is the SaaS cropper's starting frame, at the SaaS's export size", () => {
  for (const role of ["landscape", "square", "logo"] as const) {
    const plan = cropPlan(4000, 3000, role);
    assert.deepEqual({ width: plan.width, height: plan.height }, outputSize(initialFrame(4000, 3000, role), role));
    assert.equal(plan.tooSmall, null);
    assert.equal(localImageProblem(role, { width: plan.width, height: plan.height, byteSize: 1000, contentType: cropOutput(role).contentType }), null);
  }
});

test("an image too small for the role is refused with the SaaS sentence", () => {
  assert.match(cropPlan(250, 250, "square").tooSmall ?? "", /at least 300×300/);
  assert.equal(cropPlan(300, 300, "square").tooSmall, null);
});

test("the logo stays PNG and photos are JPEG, as the SaaS canvas exported", () => {
  assert.deepEqual(cropOutput("logo"), { format: "png", contentType: "image/png" });
  assert.deepEqual(cropOutput("landscape"), { format: "jpg", contentType: "image/jpeg" });
});

test("the focus is a closed set mapped to Cloudinary gravities; nothing else passes", () => {
  assert.deepEqual(CROP_FOCUS_OPTIONS.map((o) => o.value), [...CROP_FOCUS_VALUES]);
  assert.deepEqual(CROP_FOCUS_GRAVITY, { center: "center", top: "north", bottom: "south", left: "west", right: "east", auto: "auto" });
  for (const bad of ["north", "g_auto,e_x", "", null, 1]) assert.equal(isCropFocus(bad), false);
  assert.equal(isStagingId(crypto.randomUUID()), true);
  for (const bad of ["../x", "abc", "11111111-1111-4111-8111-11111111111Z", null]) assert.equal(isStagingId(bad), false);
});

// ── the storage boundary (fake fetch) ───────────────────────────────────────

test("the crop is a SIGNED private delivery URL built from validated values only", async () => {
  const key = workspaceStorageKey(WS, "crop-staging", "p1", "11111111-1111-4111-8111-111111111111");
  respond = () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  const bytes = await getWorkspaceImageCrop(key, { width: 2400, height: 1257, gravity: "north", format: "jpg" });
  assert.deepEqual([...bytes], [1, 2, 3]);
  const transformation = "c_fill,g_north,h_1257,q_90,w_2400";
  const source = `${key}.jpg`;
  const signature = createHash("sha1").update(`${transformation}/${source}${SECRET}`).digest("base64url").slice(0, 8);
  assert.equal(calls[0].url, `https://res.cloudinary.com/demo-cloud/image/private/s--${signature}--/${transformation}/${source}`);
  assert.ok(!calls[0].url.includes(SECRET));

  await assert.rejects(getWorkspaceImageCrop(key, { width: 0, height: 10, gravity: "north", format: "jpg" }));
  await assert.rejects(getWorkspaceImageCrop(key, { width: 10, height: 10, gravity: "x" as never, format: "jpg" }));
  await assert.rejects(getWorkspaceImageCrop("adpilot-saas/x", { width: 10, height: 10, gravity: "auto", format: "png" }));
  respond = () => new Response("nope", { status: 401 });
  await assert.rejects(getWorkspaceImageCrop(key, { width: 10, height: 10, gravity: "auto", format: "png" }), StorageRequestError);
});

test("the size is read from Cloudinary's record; an unstated size is null, a failure throws", async () => {
  const key = workspaceStorageKey(WS, "crop-staging", "p1", "11111111-1111-4111-8111-111111111111");
  respond = () => new Response(JSON.stringify({ width: 800, height: 600 }), { status: 200 });
  assert.deepEqual(await getWorkspaceImageSize(key), { width: 800, height: 600 });
  assert.match(calls[0].headers.Authorization ?? "", /^Basic /);
  respond = () => new Response(JSON.stringify({}), { status: 200 });
  assert.equal(await getWorkspaceImageSize(key), null);
  respond = () => new Response("", { status: 500 });
  await assert.rejects(getWorkspaceImageSize(key), StorageRequestError);
});

// ── the route ───────────────────────────────────────────────────────────────

test("the crop route sizes the crop from storage, saves through storeLocalImage, and keys staging on the session's workspace", () => {
  const route = readFileSync("app/api/pipelines/[pipelineId]/images/crop/route.ts", "utf8");
  assert.match(route, /getWorkspaceImageSize\(key\)/);
  assert.match(route, /storeLocalImage\(\{/);
  assert.match(route, /workspaceStorageKey\(workspaceId, CROP_STAGING_FOLDER, pipelineId, stagingId\)/);
  assert.match(route, /stagingKey\(auth\.workspaceId, pipelineId/);
  assert.doesNotMatch(route, /searchParams\.get\("(width|height|key)"\)/);
  assert.doesNotMatch(route, /body\??\.(width|height|key)\b/);
});
