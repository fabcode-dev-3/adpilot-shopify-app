import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { readSourceText } from "../testing/source-scan";

const REPO_ROOT = join(import.meta.dirname, "..", "..");

/** Source with comments stripped — a scanner must never match an explanation. */
function source(rel: string): string {
  // Phase 8: through `readSourceText`, so CRLF files on Windows match the `\n` regexes below.
  return readSourceText(join(REPO_ROOT, rel))
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const AD_IMAGES = "app/api/meta-pipelines/[metaPipelineId]/ad-images"; // Phase 8: re-pointed (S3)
const GENERATE = source(`${AD_IMAGES}/generate/route.ts`);
const UPLOAD = source(`${AD_IMAGES}/upload/route.ts`);
const APPROVE = source(`${AD_IMAGES}/[adImageId]/route.ts`);
const PHOTO = source(`${AD_IMAGES}/product-photo/route.ts`);
const PAGE = source(
  "app/app/meta-pipelines/[metaPipelineId]/ad-images/page.tsx", // Phase 8: re-pointed (S3)
);
const SCREEN = source("components/campaigns/adimages/AdImagesWorkspace.tsx");
const VIEW = source("lib/meta-ads/ad-image-view.ts");
const AD_EDITOR = source("components/campaigns/ad/AdWorkspace.tsx");
const AD_ROUTE = source(
  "app/api/meta-pipelines/[metaPipelineId]/ad/route.ts",
);
const COPY_GENERATE = source(
  "app/api/meta-pipelines/[metaPipelineId]/creative/generate/route.ts",
);
const CARD_ROUTE = source(
  "app/api/meta-pipelines/[metaPipelineId]/ad/card-description/route.ts",
);
const CARD_PROMPT = source("lib/creative/card-description.ts");

// ─────────────────────────────────────────────────────────────────────────────
// THE AD IMAGES STEP: the wiring, and the architecture it had to stay inside.
//
// The pure rules are in `ad-images.test.ts` and the persistence in
// `ad-images-persistence.test.ts`. What is asserted HERE is the half neither can
// see: that the three ratios go through the existing QUEUE rather than a
// long-running route, that no image processing was introduced, that no public
// URL was created, and that the two creative inputs actually reach every
// generator.
// ─────────────────────────────────────────────────────────────────────────────

// ── 1. three ratios, through the existing queue ─────────────────────────────

test("THE THREE SHAPES ARE THREE JOBS ON THE EXISTING QUEUE", () => {
  // Each ratio is asked of the provider AT ITS OWN RATIO, so nothing is cropped
  // — which is what makes three shapes possible with no image processing.
  assert.match(GENERATE, /for \(const slot of AD_IMAGE_SLOTS\)/);
  assert.match(GENERATE, /enqueueWorkspaceJob\("creative\.generate"/);
  assert.match(GENERATE, /placement: slot\.placement/);
  assert.match(GENERATE, /aspectRatio: aspectRatioForPlacement\(slot\.placement\)/);
  // The asset id is still the job key, so a double press is one job per shape.
  assert.match(GENERATE, /jobKey: asset\._id/);
});

test("NO LONG-RUNNING GENERATION ROUTE WAS ADDED", () => {
  // The reference's Ad Images route runs `maxDuration = 300`. This project
  // enqueues instead (D54/D62), so no route here declares a long duration.
  for (const [name, text] of [
    ["generate", GENERATE],
    ["upload", UPLOAD],
    ["approve", APPROVE],
    ["product-photo", PHOTO],
  ] as const) {
    assert.doesNotMatch(text, /maxDuration/, name);
  }
});

test("THE ROW EXISTS BEFORE ANYTHING IS SPENT, so a failure is recoverable", () => {
  const rowAt = GENERATE.indexOf("createAdImage(");
  const enqueueAt = GENERATE.indexOf("enqueueWorkspaceJob(");
  assert.ok(rowAt > 0 && enqueueAt > 0);
  assert.ok(rowAt < enqueueAt, "the record must precede the job");
  // And the brief gate refuses BEFORE the row is written, so a refusal costs
  // nothing and leaves nothing behind.
  assert.ok(GENERATE.indexOf("briefProblems(brief)") < rowAt);
});

// ── 2. no image processing, no public URLs ──────────────────────────────────

test("NO IMAGE PROCESSING WAS INTRODUCED — D55 holds", () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  assert.equal(deps.sharp, undefined, "sharp is not a dependency of this project");

  for (const [name, text] of [
    ["generate", GENERATE],
    ["upload", UPLOAD],
    ["screen", SCREEN],
    ["view", VIEW],
  ] as const) {
    assert.doesNotMatch(text, /\bsharp\b/, name);
    assert.doesNotMatch(text, /\b(resize|crop|letterbox|cover|contain)\(/, name);
  }
});

test("AN UPLOAD IS STORED EXACTLY AS IT ARRIVED", () => {
  // A design somebody made is not ours to re-frame, and this project has no way
  // to re-frame it — the bytes go from the request to the workspace's own key.
  assert.match(UPLOAD, /putCreativeAsset\(\{/);
  assert.match(UPLOAD, /bytes: new Uint8Array\(await file\.arrayBuffer\(\)\)/);
  assert.match(UPLOAD, /contentType: file\.type/);
  // And the dimensions are NOT claimed: nothing measured them.
  assert.match(UPLOAD, /width: null/);
  assert.match(UPLOAD, /height: null/);
});

test("NO PUBLIC URL IS EVER CREATED — the bytes are served through the app", () => {
  for (const [name, text] of [
    ["generate", GENERATE],
    ["upload", UPLOAD],
    ["page", PAGE],
    ["screen", SCREEN],
    ["view", VIEW],
  ] as const) {
    assert.doesNotMatch(text, /amazonaws|s3\.[a-z-]+\.amazonaws/i, name);
    assert.doesNotMatch(text, /presign|getSignedUrl/i, name);
  }
  // The only path to the pixels is the authenticated content route (D56).
  assert.match(PAGE, /\/api\/creative-assets\/\$\{assetId\}\/content/); // Phase 8: no workspace segment (S3)
  // And only a row whose bytes are stored gets one.
  assert.match(PAGE, /status === "ready" \|\| status === "attached"/);
});

// ── 3. tenancy, and never trusting a client's product or URL ────────────────

test("EVERY WRITE IS SCOPED TO THE AD'S OWN PRODUCTS", () => {
  for (const [name, text] of [
    ["generate", GENERATE],
    ["upload", UPLOAD],
  ] as const) {
    assert.match(text, /assertScopeOfAd\(/, name);
  }
  // The scope is checked against the AD'S OWN CARDS, read workspace-scoped, so a
  // client cannot picture a product the ad does not advertise.
  assert.match(VIEW, /adFormatFromRow\(await findMetaAdPlan\(workspaceId, metaPipelineId\)\)/);
  assert.match(VIEW, /format\.cards\.some\(\(card\) => card\.shopifyProductRef === productRef\)/);
});

test("A CHOSEN PRODUCT PHOTO IS VALIDATED AGAINST THE STORED PRODUCT", () => {
  // Never a URL from a request: it must be one of that product's own images on
  // the row this workspace holds, checked by the SAME validator the ad's own
  // save runs — one rule, two doors.
  assert.match(PHOTO, /findShopifyProductForWorkspace\(workspace\._id, ref\)/);
  assert.match(PHOTO, /validateAdFormat\(\{ format: format\.format, cards \}, known\)/);
  assert.match(PHOTO, /row\.images\.map\(\(image\) => image\.url\)/);
  // And it writes the field that already exists rather than a second copy.
  assert.match(PHOTO, /setMetaAdSettings\(/);
  assert.doesNotMatch(PHOTO, /createAdImage|MetaAdImage/);
});

test("every ad-images route authorizes before it reads anything", () => {
  for (const [name, text] of [
    ["generate", GENERATE],
    ["upload", UPLOAD],
    ["approve", APPROVE],
    ["product-photo", PHOTO],
  ] as const) {
    // Phase 8: `currentUserId()` + `assertWorkspaceAccess(` → `requireWorkspace(request)`, which
    // must still come before the pipeline is read and before the body is parsed.
    const auth = text.indexOf("requireWorkspace(request)");
    const read = text.indexOf("findMetaPipeline(");
    const body = text.search(/request\.(json|formData)\(/);
    assert.ok(auth >= 0 && read > auth && body > auth, `${name} must resolve the session first`);
  }
});

test("THE REPOSITORY IS THE ONLY CALLER OF THE MODEL, and every read is scoped", () => {
  const repo = source("lib/db/repo/meta-ad-images.ts");
  for (const call of repo.matchAll(/MetaAdImage\.(findOne|find|updateOne|updateMany|deleteOne|deleteMany|findOneAndUpdate)\(\s*\{([^}]*)\}/g)) {
    assert.match(call[2], /workspaceId/, call[0]);
  }
  // And nothing outside `lib/db/` imports the model as a value.
  for (const file of walk(join(REPO_ROOT, "app")).concat(walk(join(REPO_ROOT, "components")))) {
    // Phase 8: a TYPE-only import erases and cannot query, so it is allowed (D16, the same
    // line the tenancy lint rule draws); only a VALUE import of the models is refused.
    const text = readSourceText(file);
    assert.doesNotMatch(text, /^import (?!type\b)[^;]*from "@\/lib\/db\/models/m, file);
  }
});

// ── 4. approval, and what the ad would actually use ─────────────────────────

test("APPROVAL IS FOR THE LOGICAL IMAGE, never per ratio", () => {
  // One `approved` flag on the set. The tab is local state on the card and is
  // not sent anywhere.
  assert.match(APPROVE, /approveAdImage\(workspace\._id, metaPipelineId, adImageId\)/);
  assert.doesNotMatch(APPROVE, /placement/);
  assert.match(SCREEN, /const \[activePlacement, setActivePlacement\] = useState/);
  assert.doesNotMatch(SCREEN, /placement.*approve|approve.*placement/i);
});

test("NOTHING IN THIS STEP TOUCHES META OR LAUNCHES ANYTHING", () => {
  for (const [name, text] of [
    ["generate", GENERATE],
    ["upload", UPLOAD],
    ["approve", APPROVE],
    ["product-photo", PHOTO],
    ["screen", SCREEN],
  ] as const) {
    assert.doesNotMatch(text, /uploadMetaAdImage|launchMetaCampaign|setMetaObjectStatus/, name);
    assert.doesNotMatch(text, /"ACTIVE"/, name);
  }
});

test("THE SCREEN RENDERS THE SERVER'S VERDICT and re-derives none of it", () => {
  // A second opinion computed in the browser would eventually disagree with the
  // readiness gate, and the merchant would read the one that is not the gate.
  assert.doesNotMatch(SCREEN, /adImageReadiness\(|resolveScopeImage\(/);
  assert.match(SCREEN, /initial\.readiness/);
  assert.match(SCREEN, /initial\.resolution/);
  assert.match(PAGE, /loadAdImagesView\(/);
});

test("THE READINESS GATE IS THE SERVER'S, and it blocks Continue", () => {
  assert.match(SCREEN, /disabled=\{!initial\.readiness\.complete\}/);
  assert.match(PAGE, /adImagesReady: images\.readiness\.complete/);
});

test("EACH CARD'S BADGE NAMES THE SOURCE IN USE, not merely that one exists", () => {
  assert.match(SCREEN, /Using product photo/);
  // `Image approved` was replaced: it covered BOTH an uploaded file and a
  // generated one, so a merchant could not tell their own upload from a
  // picture the app wrote — three different decisions reading identically.
  assert.match(SCREEN, /Using your uploaded image/);
  assert.match(SCREEN, /Using generated image/);
  assert.match(SCREEN, /products have an image/);
});

test("the three ratio tabs carry a label, a sublabel and a size", () => {
  assert.match(SCREEN, /\{entry\.label\}/);
  assert.match(SCREEN, /\{entry\.sublabel\}/);
  assert.match(SCREEN, /\{slot\.size\}/);
});

// ── 4b. the page's own module graph ─────────────────────────────────────────

test("THE PAGE DOES NOT PULL THE QUEUE STACK INTO ITS MODULE GRAPH", () => {
  // A server component asking "is generation configured" used to import the
  // metered TRANSPORT, which imports the rate limiter and the cost ledger and
  // `ioredis` behind them. A page that cannot build its graph renders as "This
  // page could not be loaded", which names nothing. The project already settles
  // this the same way for `ANALYZE_BATCH_SIZE`.
  assert.doesNotMatch(PAGE, /from "@\/lib\/images\/replicate"/);
  assert.match(PAGE, /from "@\/lib\/images\/image-generation-config"/);

  // And the module it reads instead imports NOTHING.
  const pure = readFileSync(
    join(REPO_ROOT, "lib/images/image-generation-config.ts"),
    "utf8",
  );
  assert.doesNotMatch(pure, /^import /m);
  // The transport still re-exports it, so no existing importer changed.
  const transport = source("lib/images/replicate.ts");
  assert.match(transport, /export \{ isImageGenerationConfigured \} from "\.\/image-generation-config"/);
});

// ── 5. the flow ─────────────────────────────────────────────────────────────

test("AD IMAGES IS A STEP IN THE FLOW, and saving the ad hands off to it", () => {
  const flow = source("components/campaigns/meta/meta-flow.ts");
  assert.match(flow, /id: "ad_images"/);
  assert.match(flow, /href: `\$\{base\}\/ad-images`/);
  assert.match(flow, /done: input\.adImagesReady/);

  const adPage = source(
    "app/app/meta-pipelines/[metaPipelineId]/ad/page.tsx",
  );
  assert.match(adPage, /\/ad-images`\}/);

  // A CLEAN SAVE MOVES ON AUTOMATICALLY. A save that still has problems stays
  // put instead — the merchant has something to fix on THIS screen, and
  // moving them on would hide it. The success alert's own link is the manual
  // route for that case and for anyone reloading mid-review.
  assert.match(adPage, /Add the images/);
  assert.match(AD_EDITOR, /if \(payload && payload\.problems\.length === 0\)/);
  // Phase 8: page links are `/app/...` with no workspace segment (S3).
  assert.match(AD_EDITOR, /router\.push\(`\/app\/meta-pipelines\/\$\{metaPipelineId\}\/ad-images`\)/);
  assert.doesNotMatch(AD_EDITOR, /"#review"|`#review`/);
});

// ── 6. the two creative inputs reach every generator ────────────────────────

test("COPY ANGLE AND CONCEPT ARE REAL PERSISTED INPUTS, not decoration", () => {
  // Stored on the ad, sent with the ad's own Save, and read back by the adapter.
  assert.match(AD_EDITOR, /id="ad-copy-angle"/);
  assert.match(AD_EDITOR, /id="ad-concept"/);
  assert.match(AD_EDITOR, /copyAngle: copyAngle === "" \? null : copyAngle/);
  assert.match(AD_EDITOR, /concept: concept === "" \? null : concept/);
  assert.match(AD_ROUTE, /copyAngle: z\.enum\(CREATIVE_STYLE_VALUES\)/);
  assert.match(AD_ROUTE, /concept: z\.enum\(CREATIVE_CONCEPT_VALUES\)/);
  const model = source("lib/db/models/MetaAdPlan.ts");
  assert.match(model, /copyAngle: \{ type: String, enum: CREATIVE_STYLE_VALUES/);
  assert.match(model, /concept: \{ type: String, enum: CREATIVE_CONCEPT_VALUES/);
});

test("THEY REACH THE PRIMARY TEXT, THE CARD COPY AND THE PICTURE", () => {
  // One instruction for the whole ad — the thing that makes the words and the
  // image feel like one creative rather than three guesses.
  assert.match(COPY_GENERATE, /style: input\.style \?\? currentAd\.copyAngle \?\? null/);
  assert.match(COPY_GENERATE, /concept: input\.concept \?\? currentAd\.concept \?\? null/);

  assert.match(CARD_ROUTE, /copyAngle: ad\.copyAngle/);
  assert.match(CARD_ROUTE, /concept: ad\.concept/);
  assert.match(CARD_PROMPT, /angleBlock\(input\.copyAngle, input\.concept\)/);

  assert.match(GENERATE, /concept: ad\.concept/);
  assert.match(GENERATE, /style: ad\.copyAngle/);
});

test("THE ANGLE IS AN INSTRUCTION AND NEVER EVIDENCE", () => {
  // It steers HOW a fact is said. A claim still has to trace to the fact pools,
  // and the card's rules still refuse a price or a superlative whatever angle
  // was chosen.
  assert.match(CARD_PROMPT, /this steers the wording, and is NOT a fact/);
  assert.match(CARD_PROMPT, /No price, no discount, no percentage/);
});

// ── 7. the picture is grounded in the card's own product ────────────────────

test("A CARD'S PICTURE IS GROUNDED IN THAT CARD'S OWN PRODUCT", () => {
  // One scope, one product, one set of facts read from THAT product's row — so
  // card three is never pictured from card one's facts.
  assert.match(GENERATE, /findShopifyProductForWorkspace\(workspace\._id, productRef\)/);
  assert.match(GENERATE, /subjectGrounding\(/);
  assert.match(GENERATE, /shopifyProductRef: product\._id/);
});

test("THE STORE'S GROUNDING IS ADDED, never swapped in for the product's", () => {
  assert.match(
    GENERATE,
    /product: \[\.\.\.\(chosen\?\.productFacts \?\? \[\]\), \.\.\.\(store\?\.productFacts \?\? \[\]\)\]/,
  );
  assert.match(GENERATE, /storeGroundingFromContext\(storeContext\)/);
});

test("A PRODUCT THAT HAS LEFT THE CATALOGUE IS A REFUSAL, never a guess", () => {
  // Generating from the shop's niche alone is how a card ends up showing
  // something that is not the product it advertises.
  assert.match(GENERATE, /if \(productRef && !product\)/);
  assert.match(GENERATE, /status: 409/);
  const refusal = GENERATE.indexOf("productRef && !product");
  assert.ok(refusal > 0 && refusal < GENERATE.indexOf("createAdImage("));
});

test("GENERATION STAYS A PROPOSAL — nothing here writes the ad or approves itself", () => {
  // D59 at the level of a picture: the route enqueues and returns; approving is
  // a separate, explicit press.
  assert.doesNotMatch(GENERATE, /approveAdImage|setMetaAdCreative|setMetaAdSettings/);
  assert.match(GENERATE, /status: 202/);
  // And the row it opens is unapproved by construction — `createAdImage` writes
  // `approvedAt: null` and nothing here overrides it.
  const repo = source("lib/db/repo/meta-ad-images.ts");
  assert.match(repo, /approvedAt: null,\n\s*requestedByUserId/);
});

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
}
