import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// THE STEP-6d BOUNDARIES, ASSERTED WHERE ONLY A SOURCE SCAN CAN.
//
// The behavioural suites cover what the generators DO. This covers the shape of
// the code around them — the claims that are only true as long as nobody adds a
// second door:
//
//   · every AI and image call goes through ONE metered module, and that module
//     provably rate-limits, reserves cost and releases an unsent reservation;
//   · nothing in the creative layer logs a prompt, a key or a payload;
//   · every S3 operation still goes through `lib/storage/s3.ts`'s guards, and
//     no key from a request reaches storage;
//   · nothing in 6d touches a campaign's status (D1) or a credential;
//   · every route authorizes first, through the one helper.
//
// COMMENTS AND STRINGS: comments are stripped, and each scan is written to
// match a CALL rather than a mention — the two lessons Step 3 and Step 4
// recorded when a scanner matched a file's own explanation of what it must not
// do, once in a comment and once in a message string.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

function source(rel: string): string {
  return stripComments(readFileSync(join(REPO_ROOT, rel), "utf8"));
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(REPO_ROOT, dir))) {
    const rel = `${dir}/${entry}`;
    if (statSync(join(REPO_ROOT, rel)).isDirectory()) out.push(...walk(rel));
    else if (/\.tsx?$/.test(entry)) out.push(rel);
  }
  return out;
}

const CREATIVE_MODULES = [...walk("lib/creative"), ...walk("lib/images"), ...walk("lib/ai")].filter(
  (rel) => !rel.endsWith(".test.ts"),
);

/** Every Step-6d route: creative generation, variants, assets, asset bytes. */
// Phase 7: routes live under `app/api/` (no `workspaces/[id]` segment, S3). The Meta
// creative routes this list collects arrive in Phase 8; until then it is empty, and the
// per-route tests below that name their SaaS paths fail on a missing file, as listed.
const CREATIVE_ROUTES = walk("app/api").filter(
  (rel) => rel.includes("/creative") || rel.includes("creative-assets"),
);

const ANTHROPIC = source("lib/ai/anthropic.ts");
const REPLICATE = source("lib/images/replicate.ts");
/** The Anthropic model pin moved here when the Haiku override was added. */
const AI_MODEL = source("lib/ai/model.ts");

// ── one door per provider, and it is metered ───────────────────────────────

test("ONLY lib/ai/anthropic.ts CALLS ANTHROPIC", () => {
  for (const rel of [...walk("lib"), ...walk("app")].filter((r) => !r.endsWith(".test.ts"))) {
    if (rel === "lib/ai/anthropic.ts") continue;
    const text = source(rel);
    assert.doesNotMatch(text, /api\.anthropic\.com/, `${rel} must not name the Anthropic host`);
    assert.doesNotMatch(
      text,
      /process\.env\.ANTHROPIC_API_KEY/,
      `${rel} must not read the Anthropic key`,
    );
  }
});

test("ONLY lib/images/replicate.ts CALLS REPLICATE", () => {
  // `image-generation-config.ts` is the ONE other file allowed to name the
  // token, and only because it reads whether one is PRESENT — never its value,
  // and it makes no call. It exists so a server component can enable a button
  // without importing the transport, and `ioredis` behind it; the transport
  // re-exports it, so there is still one door to Replicate itself.
  const CONFIG_READER = "lib/images/image-generation-config.ts";
  for (const rel of [...walk("lib"), ...walk("app")].filter((r) => !r.endsWith(".test.ts"))) {
    if (rel === "lib/images/replicate.ts") continue;
    const text = source(rel);
    assert.doesNotMatch(text, /api\.replicate\.com/, `${rel} must not name the Replicate host`);
    if (rel === CONFIG_READER) continue;
    assert.doesNotMatch(
      text,
      /process\.env\.REPLICATE_API_TOKEN/,
      `${rel} must not read the Replicate token`,
    );
  }

  // AND THE EXEMPTION IS NARROW: it may test for presence and nothing else — no
  // host, no request, no header, and the value never leaves the function.
  const config = source(CONFIG_READER);
  assert.match(config, /\(process\.env\.REPLICATE_API_TOKEN \?\? ""\)\.trim\(\)\.length > 0/);
  assert.doesNotMatch(config, /fetch\(|Authorization|Bearer|return process\.env/);
});

test("BOTH TRANSPORTS RATE-LIMIT, RESERVE COST AND RELEASE AN UNSENT RESERVATION", () => {
  for (const [name, text, resource, provider] of [
    ["anthropic.ts", ANTHROPIC, "anthropic_call", "anthropic"],
    ["replicate.ts", REPLICATE, "replicate_generation", "replicate"],
  ] as const) {
    assert.match(text, /consumeRateLimit\(/, `${name} must rate-limit`);
    assert.match(text, new RegExp(`resource: "${resource}"`), `${name} must use its own counter`);
    assert.match(text, /reserveWorkspaceCost\(/, `${name} must reserve cost`);
    assert.match(text, new RegExp(`provider: "${provider}"`), `${name} must meter as itself`);
    assert.match(text, /releaseWorkspaceCost\(/, `${name} must release an unsent reservation`);

    // The ORDER is the point: a throttled workspace must not reach the
    // provider, so the limit is consumed before the request is built.
    const limit = text.indexOf("consumeRateLimit(");
    const reserve = text.indexOf("reserveWorkspaceCost(");
    const request = text.indexOf("await fetch(");
    assert.ok(limit > 0 && reserve > limit, `${name}: cost must be reserved after the limit`);
    assert.ok(request > reserve, `${name}: the request must come after both`);
  }
});

test("every metered call is scoped to a workspaceId — no app-wide generation", () => {
  for (const text of [ANTHROPIC, REPLICATE]) {
    assert.match(text, /workspaceId: options\.workspaceId/);
  }
});

test("NO SDK IS INSTANTIATED — the SDKs are not even dependencies", () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  const declared = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const forbidden of ["@anthropic-ai/sdk", "replicate", "sharp", "openai"]) {
    assert.equal(forbidden in declared, false, `${forbidden} must not be a dependency`);
  }
  // …and nothing imports them either, which is what would break the build if
  // one were added back for a "quick" call site.
  for (const rel of CREATIVE_MODULES) {
    assert.doesNotMatch(
      source(rel),
      /from "(@anthropic-ai\/sdk|replicate|sharp|openai)"/,
      `${rel} imports an SDK`,
    );
  }
});

test("THERE IS NO GENERIC ESCAPE HATCH ON EITHER TRANSPORT", () => {
  // D43's rule: a generic "call the provider with this body" export makes the
  // model, the schema and the metering the caller's judgement.
  assert.doesNotMatch(REPLICATE, /export async function run\b|export function run\b/);
  for (const text of [ANTHROPIC, REPLICATE]) {
    assert.doesNotMatch(text, /export .*\bmodel\s*:\s*string/, "the model must not be a parameter");
  }
  // The pinned models are constants, so a change is a diff. The Anthropic pin
  // lives in `lib/ai/model.ts` since the Haiku override was added — the door
  // re-exports it, and BOTH ids are pinned there so neither can become a
  // literal in a call.
  assert.match(AI_MODEL, /export const ANTHROPIC_MODEL = "/);
  assert.match(AI_MODEL, /export const ANTHROPIC_HAIKU_MODEL = "/);
  assert.match(REPLICATE, /export const IMAGE_MODEL = "/);
});

// ── nothing logs ───────────────────────────────────────────────────────────

test("NOTHING IN THE CREATIVE LAYER LOGS ANYTHING", () => {
  // A prompt carries a merchant's own business facts; a response carries copy
  // they have not approved; the keys are shared app-level credentials.
  for (const rel of CREATIVE_MODULES) {
    assert.doesNotMatch(
      source(rel),
      /console\.(log|info|warn|error|debug)/,
      `${rel} must not log`,
    );
  }
});

test("no route logs a prompt, a provider key or a response payload", () => {
  for (const rel of CREATIVE_ROUTES) {
    const text = source(rel);
    assert.doesNotMatch(text, /console\./, `${rel} must not log`);
    assert.doesNotMatch(text, /ANTHROPIC_API_KEY|REPLICATE_API_TOKEN/, rel);
  }
});

test("NEITHER TRANSPORT ATTACHES A PROVIDER BODY TO AN ERROR OR A RESULT", () => {
  for (const [name, text] of [
    ["anthropic.ts", ANTHROPIC],
    ["replicate.ts", REPLICATE],
  ] as const) {
    // The body is read for classification and discarded. `await response.text()`
    // with no assignment is exactly that, and there must be no path that keeps it.
    assert.doesNotMatch(text, /message:\s*(await )?response\.text\(\)/, name);
    assert.doesNotMatch(text, /message:\s*String\(err\)/, name);
    assert.doesNotMatch(text, /message:\s*err\.message/, name);
    assert.doesNotMatch(text, /JSON\.stringify\(payload/, name);
  }
});

// ── credentials and campaign status ────────────────────────────────────────

test("NO 6d MODULE DECRYPTS A CREDENTIAL OR HOLDS A TOKEN", () => {
  for (const rel of CREATIVE_MODULES) {
    const text = source(rel);
    assert.doesNotMatch(text, /decryptCredential|unwrapCredential/, `${rel} must not decrypt`);
    assert.doesNotMatch(text, /withMetaAccessToken|withGoogleAccessToken/, `${rel}`);
    assert.doesNotMatch(text, /TokenEnc/, `${rel} must not name a credential field`);
  }
});

test("D1: NOTHING IN 6d CHANGES A CAMPAIGN'S STATUS, EITHER PLATFORM", () => {
  for (const rel of [...CREATIVE_MODULES, ...CREATIVE_ROUTES]) {
    const text = source(rel);
    assert.doesNotMatch(text, /setMetaObjectStatus/, `${rel} must not change a Meta status`);
    assert.doesNotMatch(text, /setMetaCampaignLocalStatus|setLocalStatus/, `${rel}`);
    assert.doesNotMatch(text, /"ACTIVE"/, `${rel} must not name ACTIVE`);
    assert.doesNotMatch(text, /launchMetaCampaign|launchCampaign/, `${rel} must not launch`);
  }
});

test("the only Graph call 6d makes is the named, metered image upload", () => {
  const assetsRoute = source(
    "app/api/meta-pipelines/[metaPipelineId]/creative/assets/route.ts",
  );
  assert.match(assetsRoute, /uploadMetaAdImage\(/);
  // Not a generic call, and not built here.
  assert.doesNotMatch(assetsRoute, /callMetaGraph|graph\.facebook\.com|\bfetch\s*\(/);

  // And it is metered as a WRITE, in the transport, not inferred from a method.
  const api = source("lib/meta-ads/api.ts");
  const upload = api.slice(api.indexOf("export async function uploadMetaAdImage"));
  assert.match(upload.slice(0, 900), /operation: "write"/);
});

test("THE IMAGE UPLOAD SENDS BYTES, NEVER A URL TO OUR BUCKET", () => {
  // A `url` parameter would mean making an object in a shared bucket publicly
  // reachable for as long as Meta cared to fetch it.
  const api = source("lib/meta-ads/api.ts");
  const upload = api.slice(
    api.indexOf("export async function uploadMetaAdImage"),
    api.indexOf("export async function setMetaObjectStatus"),
  );
  assert.match(upload, /bytes: Buffer\.from\(options\.bytes\)\.toString\("base64"\)/);
  assert.doesNotMatch(upload, /url:/);
  assert.doesNotMatch(upload, /s3|amazonaws/i);
});

// ── storage ────────────────────────────────────────────────────────────────

test("EVERY STORAGE OPERATION STILL GOES THROUGH lib/storage/cloudinary.ts", () => {
  for (const rel of [...CREATIVE_MODULES, ...CREATIVE_ROUTES]) {
    assert.doesNotMatch(
      source(rel),
      /api\.cloudinary\.com|CLOUDINARY_API_SECRET|@aws-sdk\/client-s3/,
      `${rel} must not reach object storage directly — lib/storage/cloudinary.ts is the only door`,
    );
  }
  const storage = source("lib/creative/asset-storage.ts");
  assert.match(storage, /from "\.\.\/storage\/cloudinary"/);
});

test("THE ASSET KEY IS BUILT FROM IDS, NEVER FROM A REQUEST", () => {
  const storage = source("lib/creative/asset-storage.ts");
  // `workspaceStorageKey` applies both prefixes and validates every segment.
  assert.match(storage, /workspaceStorageKey\(workspaceId, CREATIVE_FOLDER/);
  assert.match(storage, /putWorkspaceObject\(/);
  // No caller-supplied key or filename anywhere in the signature surface.
  assert.doesNotMatch(storage, /filename\s*:/);
  assert.doesNotMatch(storage, /key\s*:\s*input\./);
});

test("THE BYTES ROUTE RE-DERIVES THE KEY FROM THE ROW AND COMPARES IT", () => {
  const route = source("app/api/creative-assets/[assetId]/content/route.ts");
  assert.match(route, /creativeAssetKey\(workspace\._id, asset\._id, asset\.contentType\)/);
  assert.match(route, /asset\.s3Key !== expectedKey/);
  // The only input it takes is an id — no key, no prefix, no path from the URL.
  assert.doesNotMatch(route, /searchParams/);
  assert.doesNotMatch(route, /readCreativeAsset\(asset\.s3Key\)/);
});

test("the bytes route serves the STORED content type, with nosniff and a private cache", () => {
  const route = source("app/api/creative-assets/[assetId]/content/route.ts");
  assert.match(route, /"content-type": asset\.contentType/);
  assert.match(route, /x-content-type-options": "nosniff"/);
  assert.match(route, /"cache-control": "private/);
});

test("NO SIGNED URL AND NO PUBLIC OBJECT EXISTS ANYWHERE IN 6d", () => {
  for (const rel of [...CREATIVE_MODULES, ...CREATIVE_ROUTES]) {
    const text = source(rel);
    assert.doesNotMatch(text, /getSignedUrl|s3-request-presigner/, `${rel}`);
    assert.doesNotMatch(text, /public-read|ACL/, `${rel}`);
  }
  const pkg = readFileSync(join(REPO_ROOT, "package.json"), "utf8");
  assert.doesNotMatch(pkg, /s3-request-presigner/);
});

test("the asset list returns a path on THIS app, never a bucket URL", () => {
  const route = source(
    "app/api/meta-pipelines/[metaPipelineId]/creative/assets/route.ts",
  );
  assert.match(route, /contentPath/);
  assert.doesNotMatch(route, /amazonaws\.com|https:\/\/\$\{/);
});

// ── tenancy ────────────────────────────────────────────────────────────────

test("EVERY 6d ROUTE AUTHORIZES THROUGH THE ONE HELPER, FIRST", () => {
  assert.ok(CREATIVE_ROUTES.length >= 4, "the Step-6d routes were not found");
  for (const rel of CREATIVE_ROUTES) {
    const text = source(rel);
    // Phase 8: the one helper is `requireWorkspace(request)` (session token → workspace, S3);
    // it must run before the first read of a workspace-owned row or of the request body.
    assert.match(text, /requireWorkspace\(request\)/, `${rel} does not authorize`);
    assert.doesNotMatch(text, /ownerId:\s*session/, `${rel} writes an inline owner predicate`);

    const access = text.indexOf("requireWorkspace(request)");
    const firstRead = text.search(/await (find\w+|list\w+)\(|request\.json\(/);
    assert.ok(access > 0, `${rel} does not resolve a session`);
    assert.ok(firstRead < 0 || access < firstRead, `${rel} reads before it knows who is asking`);
  }
});

test("no 6d route imports a model directly — the repository layer is the only caller", () => {
  for (const rel of CREATIVE_ROUTES) {
    assert.doesNotMatch(source(rel), /from "@\/lib\/db\/models"/, rel);
  }
});

test("EVERY REPOSITORY FUNCTION IN THE CREATIVE REPO TAKES workspaceId FIRST", () => {
  const repo = source("lib/db/repo/creative.ts");
  const signatures = repo.match(/export async function \w+\(\s*[^)]*\)/g) ?? [];
  assert.ok(signatures.length >= 10, "the repo functions were not found");
  for (const signature of signatures) {
    assert.match(signature, /\(\s*workspaceId: string/, signature.slice(0, 80));
  }
});

test("every creative read is `{ _id, workspaceId }`, never `_id` alone", () => {
  const repo = source("lib/db/repo/creative.ts");
  const finds = repo.match(/findOne(AndUpdate)?\(\s*\{[^}]*\}/g) ?? [];
  assert.ok(finds.length >= 5);
  for (const find of finds) {
    if (!find.includes("_id")) continue;
    assert.match(find, /workspaceId/, find);
  }
});

test("THE FINGERPRINT HASHES THE WORKSPACE IN — no cross-workspace cache key", () => {
  const brief = source("lib/creative/brief.ts");
  assert.match(brief, /workspaceFingerprint\(input\.workspaceId/);
  // Not a prefix, which would leave the digest itself tenant-agnostic.
  assert.doesNotMatch(brief, /`\$\{input\.workspaceId\}:/);
});

test("the enqueue site passes a workspaceId and keys the job on the row", () => {
  const route = source(
    "app/api/meta-pipelines/[metaPipelineId]/creative/generate/route.ts",
  );
  assert.match(route, /enqueueWorkspaceJob\(\s*"creative\.generate"/);
  assert.match(route, /workspaceId: workspace\._id/);
  assert.match(route, /jobKey: asset\._id/);
  assert.match(route, /jobKey: batchId/);
  // Never generated inline — the claim is what stops a double click.
  assert.doesNotMatch(route, /generateMetaCopy\(|generateCreativeAsset\(/);
});

// ── the vocabulary is not duplicated (D10) ─────────────────────────────────

test("THE CREATIVE VOCABULARY IS DEFINED EXACTLY ONCE", () => {
  // D10, and the user-facing rule for this step: no second copy of the CTA,
  // style or concept lists anywhere.
  const definers: string[] = [];
  for (const rel of [...walk("lib"), ...walk("app"), ...walk("components")].filter(
    (r) => !r.endsWith(".test.ts"),
  )) {
    const text = source(rel);
    if (/(export const CTA_OPTIONS|export const CREATIVE_CONCEPTS|export const CREATIVE_STYLES)\b/.test(text)) {
      definers.push(rel);
    }
  }
  assert.deepEqual(definers, ["lib/creative/concepts.ts"]);
});

test("no 6d module hard-codes a CTA, concept or style value of its own", () => {
  for (const rel of CREATIVE_MODULES) {
    if (rel === "lib/creative/concepts.ts") continue;
    const text = source(rel);
    // A literal like "SHOP_NOW" outside the vocabulary module would be a second
    // source of truth for a value that is PERSISTED on launched ads.
    assert.doesNotMatch(text, /"SHOP_NOW"|"GET_QUOTE"|"room_transformation"/, rel);
  }
});

test("the brief imports the recommended lengths from the module that CHECKS them", () => {
  // So the number the model is told and the number the app enforces cannot drift.
  const brief = source("lib/creative/brief.ts");
  assert.match(brief, /from "\.\.\/meta-ads\/ad-creative"/);
  assert.doesNotMatch(brief, /=\s*125\b|=\s*40\b/);
});
