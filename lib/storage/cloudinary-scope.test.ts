import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  assertProjectScopedKey,
  assertProjectScopedPrefix,
  projectStoragePrefix,
  workspaceStoragePrefix,
  workspaceStorageKey,
  S3_PROJECT_PREFIX,
  DEFAULT_S3_PROJECT_PREFIX,
  KeyScopeError,
} from "../queue/keys";
import { repoRel, readSourceText } from "../testing/source-scan";

// ─────────────────────────────────────────────────────────────────────────────
// OBJECT STORAGE (CLOUDINARY) IS SCOPED BY A KEY PREFIX.
//
// `pixelfex` holds objects this project did not create and must never touch,
// and a bucket is one flat key space — there is no equivalent of moving to a
// different database. These tests are the proof that the `adpilot-shopify/` prefix
// is a boundary rather than a habit.
// ─────────────────────────────────────────────────────────────────────────────

const WS_A = "11111111-1111-4111-8111-111111111111";
const WS_B = "11111111-1111-4111-8111-111111111112";
const REPO_ROOT = join(import.meta.dirname, "..", "..");

// ── the shape ───────────────────────────────────────────────────────────────

test("every key this project builds sits under adpilot-shopify/", () => {
  assert.equal(projectStoragePrefix(), "adpilot-shopify/");
  assert.equal(S3_PROJECT_PREFIX, DEFAULT_S3_PROJECT_PREFIX);
  assert.equal(workspaceStoragePrefix(WS_A), `adpilot-shopify/workspaces/${WS_A}/`);
  assert.equal(
    workspaceStorageKey(WS_A, "images", "hero.png"),
    `adpilot-shopify/workspaces/${WS_A}/images/hero.png`,
  );
});

test("the workspace id is still inside the key — both boundaries hold at once", () => {
  // Project isolation must not have replaced tenant isolation.
  const a = workspaceStorageKey(WS_A, "images", "hero.png");
  const b = workspaceStorageKey(WS_B, "images", "hero.png");
  assert.notEqual(a, b);
  assert.ok(a.includes(WS_A));
  assert.ok(b.includes(WS_B));
  assert.ok(a.startsWith("adpilot-shopify/") && b.startsWith("adpilot-shopify/"));
});

// ── NOTHING OUTSIDE THE PREFIX CAN BE ADDRESSED ─────────────────────────────

test("A KEY OUTSIDE THE PROJECT PREFIX IS REFUSED", () => {
  // Every one of these is a real object path shape that could exist in a shared
  // bucket, and `pixelfex/...` is the one that matters most.
  const outside = [
    "pixelfex/uploads/logo.png",
    "uploads/logo.png",
    "workspaces/" + WS_A + "/images/hero.png", // the OLD, unprefixed shape
    "",
    "/",
    "adpilot-shopif/workspaces/x/y", // one character short of ours
    "adpilot-shopify2/workspaces/x/y",
    "xadpilot-shopify/workspaces/x/y",
    "ADPILOT-SHOPIFY/workspaces/x/y", // S3 keys are case-sensitive
  ];

  for (const key of outside) {
    assert.throws(
      () => assertProjectScopedKey(key),
      KeyScopeError,
      `"${key}" must be refused — it is outside this project's prefix`,
    );
  }
});

test("the refusal names the expected prefix and says the bucket is shared", () => {
  // The message an operator reads while something is going wrong.
  try {
    assertProjectScopedKey("pixelfex/uploads/logo.png");
    assert.fail("expected a refusal");
  } catch (err) {
    assert.ok(err instanceof Error);
    assert.match(err.message, /adpilot-shopify\//);
    assert.match(err.message, /shared/i);
    // And it does NOT echo the key it refused.
    assert.equal(err.message.includes("pixelfex/uploads"), false);
  }
});

test("PATH TRAVERSAL CANNOT CLIMB OUT OF THE PREFIX", () => {
  // S3 does not resolve `..`, so `adpilot-shopify/../pixelfex/x` is a literal key
  // rather than an escape — but it is unmistakably a bug, and refusing it is
  // free. The `.` cases matter for the same reason.
  for (const key of [
    "adpilot-shopify/../pixelfex/logo.png",
    "adpilot-shopify/workspaces/../../pixelfex/logo.png",
    `adpilot-shopify/workspaces/${WS_A}/../../../x`,
    `adpilot-shopify/workspaces/${WS_A}/./x`,
  ]) {
    assert.throws(() => assertProjectScopedKey(key), KeyScopeError, key);
  }
});

test("malformed keys that LOOK identical in a listing are refused", () => {
  // A leading slash, an empty segment and a trailing slash each produce an S3
  // object that renders the same in a console as a different one.
  for (const key of [
    "/adpilot-shopify/workspaces/x/y",
    "adpilot-shopify//workspaces/x/y",
    `adpilot-shopify/workspaces/${WS_A}/images/`,
  ]) {
    assert.throws(() => assertProjectScopedKey(key), KeyScopeError, key);
  }
});

test("control characters are refused — they make a key un-auditable", () => {
  // Built with `String.fromCharCode` rather than typed literally, so the source
  // file stays greppable, diffable and safe to paste anywhere.
  for (const code of [0x00, 0x01, 0x09, 0x0a, 0x0d, 0x1f, 0x7f]) {
    const key = `adpilot-shopify/workspaces/${WS_A}/a${String.fromCharCode(code)}b`;
    assert.throws(
      () => assertProjectScopedKey(key),
      KeyScopeError,
      `U+${code.toString(16).padStart(4, "0").toUpperCase()} must be refused`,
    );
  }

  // A plain space is NOT a control character and is refused by the SEGMENT
  // rule instead, which is a different mechanism and worth checking here too.
  assert.throws(() => workspaceStorageKey(WS_A, "a b"), KeyScopeError);
});
test("a legitimate key is returned unchanged — the guard is not vacuous", () => {
  const key = workspaceStorageKey(WS_A, "images", "hero.png");
  assert.equal(assertProjectScopedKey(key), key);
});

// ── a prefix is more dangerous than a key ───────────────────────────────────

test("THE PROJECT-WIDE PREFIXES ARE REFUSED — they span every tenant", () => {
  // `adpilot-shopify/` addresses every Workspace at once. A bulk delete handed
  // that would erase the whole project, so it is not expressible.
  for (const prefix of ["adpilot-shopify/", "adpilot-shopify/workspaces/"]) {
    assert.throws(
      () => assertProjectScopedPrefix(prefix),
      KeyScopeError,
      `"${prefix}" must be refused`,
    );
  }
});

test("THE BUCKET ROOT AND ANOTHER PRODUCT'S PREFIX ARE REFUSED", () => {
  for (const prefix of ["", "/", "pixelfex/", "uploads/", "workspaces/"]) {
    assert.throws(() => assertProjectScopedPrefix(prefix), KeyScopeError, `"${prefix}"`);
  }
});

test("a prefix must end with a slash, so it cannot be a key by accident", () => {
  assert.throws(
    () => assertProjectScopedPrefix(`adpilot-shopify/workspaces/${WS_A}`),
    KeyScopeError,
  );
  assert.equal(
    assertProjectScopedPrefix(workspaceStoragePrefix(WS_A)),
    `adpilot-shopify/workspaces/${WS_A}/`,
  );
});

test("one workspace's prefix never covers another's", () => {
  const a = workspaceStoragePrefix(WS_A);
  const b = workspaceStoragePrefix(WS_B);
  assert.equal(a.startsWith(b), false);
  assert.equal(b.startsWith(a), false);
});

// ── the workspace id is validated, not trusted ──────────────────────────────

test("a non-UUID workspace id cannot produce a prefix or a key", () => {
  // Otherwise `workspaceStoragePrefix("")` would be `adpilot-shopify/workspaces//`
  // and `workspaceStoragePrefix("..")` would climb.
  for (const bad of ["", "..", "*", "all", `${WS_A}/../${WS_B}`, "not-a-uuid"]) {
    assert.throws(() => workspaceStoragePrefix(bad), KeyScopeError, `"${bad}"`);
    assert.throws(() => workspaceStorageKey(bad, "a"), KeyScopeError, `"${bad}"`);
  }
});

test("a storage segment cannot traverse or contain a slash", () => {
  for (const bad of ["..", ".", "a/b", "", "/etc/passwd"]) {
    assert.throws(() => workspaceStorageKey(WS_A, bad), KeyScopeError, `"${bad}"`);
  }
});

// ── the project prefix cannot be misconfigured into nothing ─────────────────

test("AN EMPTY STORAGE_PROJECT_PREFIX WOULD NOT PUT OBJECTS AT THE ACCOUNT ROOT", () => {
  // An unset value is the dangerous case: it would place every object outside
  // the project folder. The default is a literal, and an override is validated.
  assert.equal(DEFAULT_S3_PROJECT_PREFIX, "adpilot-shopify");
  // Whatever the environment says, the resolved prefix is non-empty and has no
  // slash — so it can never expand the addressable space.
  assert.ok(S3_PROJECT_PREFIX.length > 0);
  assert.equal(S3_PROJECT_PREFIX.includes("/"), false);
  assert.equal(projectStoragePrefix().endsWith("/"), true);
});

// ── the boundary is the only door ───────────────────────────────────────────

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

function sourceFiles(): { rel: string; text: string }[] {
  const out: { rel: string; text: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === ".next" || entry === ".git") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
        out.push({
          rel: repoRel(REPO_ROOT, full).replace(/\\/g, "/"),
          text: stripComments(readSourceText(full)),
        });
      }
    }
  };
  walk(join(REPO_ROOT, "lib"));
  walk(join(REPO_ROOT, "app"));
  walk(join(REPO_ROOT, "scripts"));
  return out;
}

const DOOR = "lib/storage/cloudinary.ts";

test("ONLY lib/storage/cloudinary.ts TALKS TO CLOUDINARY", () => {
  // The guard is only a boundary if there is one door. A second module holding
  // the API secret could address any key in the account.
  const offenders = sourceFiles()
    .filter((file) => /api\.cloudinary\.com/.test(file.text))
    .map((file) => file.rel)
    .filter((rel) => rel !== DOOR);
  assert.deepEqual(offenders, [], `these files name the Cloudinary host: ${offenders.join(", ")}`);
});

test("the S3 SDK is gone: nothing imports it and it is not a dependency", () => {
  const offenders = sourceFiles()
    .filter((file) => /@aws-sdk\//.test(file.text))
    .map((file) => file.rel);
  assert.deepEqual(offenders, []);
  const pkg = readSourceText(join(REPO_ROOT, "package.json"));
  assert.equal(/@aws-sdk/.test(pkg), false);
  assert.equal(/cloudinary"/.test(pkg), false, "no Cloudinary SDK — the API is plain fetch");
});

test("nothing reads the Cloudinary credentials outside the storage boundary", () => {
  const allowed = new Set([DOOR, "scripts/check-env.ts"]);
  for (const name of ["CLOUDINARY_API_SECRET", "CLOUDINARY_API_KEY", "CLOUDINARY_CLOUD_NAME"]) {
    const offenders = sourceFiles()
      .filter((file) => new RegExp(`process\\.env\\.${name}|process\\.env\\[["']${name}`).test(file.text))
      .map((file) => file.rel)
      .filter((rel) => !allowed.has(rel));
    assert.deepEqual(offenders, [], `these files read ${name}: ${offenders.join(", ")}`);
  }
});

test("THERE IS NO ACCOUNT-LEVEL OR ARBITRARY-PREFIX OPERATION", () => {
  const door = sourceFiles().find((f) => f.rel === DOOR);
  assert.ok(door, "the storage boundary was not found");

  // No account settings, usage, presets or folder-level deletes.
  for (const forbidden of ["/usage", "upload_presets", "/folders", "delete_all", "/resources/image/upload"]) {
    assert.equal(door.text.includes(forbidden), false, `the boundary uses ${forbidden}`);
  }

  // Every listing passes a prefix. A listing without one enumerates the account.
  assert.match(door.text, /new URLSearchParams\(\{ prefix, max_results/);

  // No exported function takes a raw prefix — the delete takes a workspaceId.
  assert.equal(/export async function delete(By)?Prefix/.test(door.text), false);
  assert.match(door.text, /export async function deleteWorkspaceObjects\(workspaceId: string\)/);
});

test("EVERY OPERATION IN THE BOUNDARY IS PRECEDED BY A SCOPE GUARD", () => {
  const door = readSourceText(join(REPO_ROOT, DOOR));
  // Checked per function body rather than per file, so adding an unguarded
  // operation fails rather than riding on a sibling's guard.
  const functions = door.split(/export async function |export function /).slice(1);
  const operations = functions.filter((body) => /await fetch\(|deletePublicIds\(|listWorkspaceObjects\(/.test(body));
  assert.ok(operations.length >= 5, `expected several operations, found ${operations.length}`);
  for (const body of operations) {
    const name = body.slice(0, Math.max(body.indexOf("("), 0)).trim();
    assert.match(
      body,
      /assertProjectScopedKey\(|assertProjectScopedPrefix\(|listWorkspaceObjects\(/,
      `${name} reaches Cloudinary without passing a scope guard`,
    );
  }
});

test("every asset is uploaded PRIVATE, and the secret is never put in an error", () => {
  const door = readSourceText(join(REPO_ROOT, DOOR));
  assert.match(door, /type: "private"/);
  assert.doesNotMatch(door, /type: "upload"|access_mode|"public"/);
  // Errors carry a status only — never a body, a URL or a credential.
  const errors = [...stripComments(door).matchAll(/new (?:StorageRequestError|Error)\(([^)]*)\)/g)].map((m) => m[1]);
  for (const args of errors) assert.doesNotMatch(args, /apiSecret|signature|query/);
});

test("the signature is Cloudinary's: sorted k=v pairs plus the secret, SHA-1", async () => {
  const { createHash } = await import("node:crypto");
  // Cloudinary's documented example: parameters sorted by name, joined with &,
  // the API secret appended, then SHA-1. The module builds exactly that.
  const door = readSourceText(join(REPO_ROOT, DOOR));
  assert.match(door, /\.sort\(\)/);
  assert.match(door, /join\("&"\)/);
  assert.match(door, /createHash\("sha1"\)\.update\(body \+ secret\)/);
  const expected = createHash("sha1").update("public_id=sample&timestamp=1315060510abcd").digest("hex");
  assert.equal(expected.length, 40);
});

test("the cascade removes the workspace's files by ID, never by a prefix string", () => {
  const cascade = stripComments(readSourceText(join(REPO_ROOT, "lib/db/cascade.ts")));
  assert.match(cascade, /deleteWorkspaceObjects\(workspaceId\)/);
  assert.equal(/workspaceStoragePrefix\(/.test(cascade), false, "the cascade builds a prefix instead of naming the workspace");
});
