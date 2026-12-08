import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dirname, "..", "..");

/** Source with comments stripped — a scanner must never match an explanation. */
function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const PAGE = source(
  "app/app/meta-pipelines/[metaPipelineId]/preview/page.tsx", // Phase 8: re-pointed (S3)
);
const SCREEN = source("components/campaigns/preview/AdPreviewWorkspace.tsx");
const MODAL = source("components/campaigns/preview/MetaLaunchReviewModal.tsx");
const FLOW = source("components/campaigns/meta/meta-flow.ts");
const LAUNCH = source("lib/meta-ads/launch.ts");
const PLAN = source("lib/meta-ads/campaign-plan.ts");
const CARDS = source("lib/meta-ads/carousel-cards.ts");
const CARD_PORT = source("lib/meta-ads/carousel-launch.ts");
const PREVIEW = source("lib/meta-ads/ad-preview.ts");

// ─────────────────────────────────────────────────────────────────────────────
// PREVIEW AND LAUNCH: the wiring the pure tests cannot see.
// ─────────────────────────────────────────────────────────────────────────────

// ── navigation ──────────────────────────────────────────────────────────────

test("AD CREATIVE → AD IMAGES → REVIEW → PREVIEW & LAUNCH", () => {
  assert.match(FLOW, /id: "preview"/);
  assert.match(FLOW, /label: "Preview & launch"/);
  assert.match(FLOW, /href: `\$\{base\}\/preview`/);
  // LAUNCH IS NOT A STEP. It was in the rail and was never a screen, which made
  // the flow read as one step longer than it is — the button has always lived
  // under the preview.
  assert.doesNotMatch(FLOW, /id: "launch"/);

  assert.match(PAGE, /current="preview"/);
  assert.match(PAGE, /\$\{base\}\/review`/, "the preview points back at the review");
});

test("THE FINAL STEP CARRIES THE WHOLE REVIEW-AND-LAUNCH SUMMARY", () => {
  // The reference's Review & launch modal, as this app's own last step: what
  // would be created, the products, the audience, the creative, the button, and
  // what is still missing — then the action.
  // The summary now lives in the launch REVIEW MODAL the final card opens:
  // campaign, ad set and ad from `buildAdState`, the images, the policy review,
  // and the blockers and warnings — then the action.
  assert.match(SCREEN, /Check and launch/);
  assert.match(SCREEN, /<MetaLaunchReviewModal/);
  assert.match(MODAL, /What will be created/);
  assert.match(MODAL, /adState\.sections\.map/);
  assert.match(MODAL, /Policy & review/);
  assert.match(MODAL, /Ad images/);

  // EVERY VALUE COMES FROM THIS APP'S OWN CURRENT DATA, not a copied shape.
  // The blockers are the AUTHORITATIVE readiness the launch route also runs —
  // not a list the screen computes for itself.
  assert.match(PAGE, /checkMetaLaunchReadiness\(\{/);
  assert.match(PAGE, /imagesReady: images\.readiness\.complete/);
  assert.match(PAGE, /budget: formatMicros\(pipeline\.budgetDailyMicros/);
  assert.match(PAGE, /markets,/);
});

test("A BLOCKING REQUIREMENT STOPS THE LAUNCH, and says so on the button", () => {
  // ONE readiness answer, read by the button and nothing else. Its rule — any
  // blocker, or no passing Meta check, or already submitted — is pinned in
  // `launch-review.test.ts` against the pure function.
  assert.match(MODAL, /disabled=\{!readiness\.canLaunch \|\| launching\}/);
  // Phase 8: s-button has no `title` tooltip, so the disabled reason is printed in the modal.
  assert.match(MODAL, /!readiness\.canLaunch && readiness\.disabledReason \? \(\s*<s-text color="subdued">\{readiness\.disabledReason\}<\/s-text>/);
  // The LAUNCH STATE, not a launched/submitted pair — "accepted" is not launched.
  assert.match(SCREEN, /launchReadiness\(\{ review: merged, check, launch: launchView\.state \}\)/);
  assert.match(PAGE, /buildLaunchReview\(\{/);
});

test("A MISSING PICTURE IS BLOCKING, never a silently dropped card", () => {
  const model = source("lib/meta-ads/ad-preview.ts");
  const block = model.slice(model.indexOf('label: carousel ? "Product images"'));
  assert.match(block.slice(0, 400), /blocking: true/);
  // And the resolver refuses too, so the gate holds at the payload as well.
  assert.match(CARDS, /problems\.length > 0\) return \{ ok: false, problems, issues \}/);
});

// ── the gate ────────────────────────────────────────────────────────────────

test("THE PREVIEW IS GATED, AND THE PAGE RENDERS THE GATE'S ANSWER", () => {
  assert.match(PAGE, /previewGate\(\{/);
  assert.match(PAGE, /reviewCurrent: review\.current/);
  assert.match(PAGE, /reviewStatus: review\.status/);
  assert.match(PAGE, /if \(!gate\.ok\)/);
  // The refusal names the step that fixes it rather than saying "not ready".
  assert.match(PAGE, /gate\.fixHref/);
  // And the screen never re-derives one.
  assert.doesNotMatch(SCREEN, /previewGate\(/);
});

test("A PAGE LOAD SPENDS NOTHING — the check is a press", () => {
  // §3.6.5: the pre-launch check is a metered validate-only Graph read, so it
  // may never run on render.
  // The METERED check, not `checkMetaLaunchReadiness` — that one is free (a
  // dry-run plan), and is itself barred from reaching the metered path.
  assert.doesNotMatch(PAGE, /checkMetaLaunch\(|createMetaObject|callMetaGraph/);
  assert.doesNotMatch(source("lib/meta-ads/launch-readiness.ts"), /checkMetaLaunch\(|createMetaObject|uploadMetaAdImage/);
  assert.match(SCREEN, /onValidate=\{\(\) => void runCheck\(\)\}/);
  assert.match(MODAL, /onClick=\{onValidate\}/);
  // The one effect is the launch POLL: it runs only while a press has put the
  // launch in flight, reads the free status route, and never the metered check.
  const effect = SCREEN.slice(SCREEN.indexOf("useEffect(() => {"));
  assert.match(effect.slice(0, 120), /if \(launchView\.state !== "launching"\) return;/);
  assert.doesNotMatch(effect.slice(0, 900), /runCheck|\/launch`|method: "POST"/);
});

test("LAUNCHING IS BLOCKED UNTIL THE SERVER SAYS READY", () => {
  // ONE GATE — the server's readiness. Meta's optional answer and the POST's
  // own 409 are merged in BEFORE readiness is derived, so either's refusals
  // are blockers like any other.
  assert.match(SCREEN, /const merged = withServerRefusal\(withMetaCheck\(review, check\), refused\)/);
  assert.match(SCREEN, /setRefused\(payload\.blockers\)/);
  assert.match(SCREEN, /method: "POST"/);
  // And a launched campaign offers no second launch: the footer is Close only.
  // Phase 8: Close is an s-modal secondary action that hides the modal by id (useAdminModal).
  assert.match(MODAL, /done \? \(\s*<s-button slot="secondary-actions" commandFor=\{modalId\} command="--hide">\s*Close/);
});

test("NOTHING IN THE PREVIEW MUTATES META BY ITSELF", () => {
  // AI stays advisory: this screen generates nothing and approves nothing, and
  // the only mutation is a merchant pressing Launch.
  assert.doesNotMatch(SCREEN, /generate|approve|uploadMetaAdImage/i);
  assert.doesNotMatch(PAGE, /uploadMetaAdImage|launchMetaCampaign/);
});

// ── what is drawn ───────────────────────────────────────────────────────────

test("THE AD COMES FIRST, THEN THE SELECTOR, THEN THE SUMMARY, THEN LAUNCH", () => {
  const mockup = SCREEN.indexOf("VerticalMockup preview=");
  const selector = SCREEN.indexOf("PREVIEW_PLACEMENTS.map");
  const launch = SCREEN.indexOf("Check and launch");
  const modal = SCREEN.indexOf("<MetaLaunchReviewModal");
  assert.ok(mockup > 0 && selector > mockup, "the selector sits under the ad");
  assert.ok(launch > selector, "the launch card is under the preview");
  assert.ok(modal > launch, "the review opens from the launch card");
});

test("THE CAROUSEL SLIDES HORIZONTALLY, like the reference", () => {
  // Scroll-snap rather than a library: one element, and it is what the swipe
  // actually is on a phone.
  // Phase 8: the Tailwind scroll-snap strip → an s-scroll-box with mandatory snapping, holding
  // a single-row grid of fixed-width cards.
  assert.match(SCREEN, /<s-scroll-box snapType="mandatory"/);
  assert.match(SCREEN, /gridTemplateColumns=\{`repeat\(\$\{cards\.length\}, 168px\)`\}/);
  assert.match(SCREEN, /inlineSize="168px"/);
  assert.match(SCREEN, /Swipe to see all \{cards\.length\} products/);
  // And every card is numbered, so a merchant can tell how many there are.
  assert.match(SCREEN, /\{index \+ 1\}\/\{cards\.length\}/);
});

test("EVERY RATIO HAS A TAB, with its label and its ratio", () => {
  assert.match(SCREEN, /\{entry\.label\}/);
  assert.match(SCREEN, /\{entry\.ratio\}/);
  assert.match(PREVIEW, /facebook_feed/);
  assert.match(PREVIEW, /instagram_feed/);
  assert.match(PREVIEW, /stories/);
  assert.match(PREVIEW, /reels/);
});

test("THE PICTURES ARE SERVED THROUGH THE APP, never a bucket URL", () => {
  assert.match(PAGE, /\/api\/creative-assets\/\$\{assetId\}\/content/); // Phase 8: no workspace segment (S3)
  for (const [name, text] of [
    ["page", PAGE],
    ["screen", SCREEN],
    ["preview", PREVIEW],
  ] as const) {
    assert.doesNotMatch(text, /amazonaws|presign|getSignedUrl/i, name);
  }
});

test("THE COPY, THE BUTTON AND THE LINK ARE THE SAVED ONES", () => {
  assert.match(PAGE, /primaryText: ad\.primaryText/);
  assert.match(PAGE, /headline: ad\.headline/);
  assert.match(PAGE, /callToAction: ad\.callToAction/);
  // The link is the campaign's landing page, resolved the same way the launch
  // resolves it, and each card's own link comes off the product ROW.
  // Phase 8 (S8): the workspace website is the shop's, read through `storeWebsiteUrl` exactly
  // as the launch route reads it.
  assert.match(PAGE, /pipeline\.landingPageUrl \?\? storeWebsiteUrl\(workspace\)/);
  assert.match(PAGE, /productUrl: product\?\.productUrl \?\? null/);
});

// ── the carousel payload ────────────────────────────────────────────────────

test("A CAROUSEL LAUNCH BUILDS `child_attachments`, NOT A SINGLE-IMAGE SPEC", () => {
  assert.match(PLAN, /carouselCards\.length > 0/);
  assert.match(PLAN, /buildCarouselObjectStorySpec\(\{/);
  // And a single-image ad still takes the path it always did.
  assert.match(PLAN, /: buildObjectStorySpec\(\{ pageId: input\.pageId, creative: input\.creative \}\)/);
});

test("THE LAUNCH RESOLVES THE CARDS BEFORE IT BUILDS THE PLAN", () => {
  const resolve = LAUNCH.indexOf("ports.resolveCards(");
  const plan = LAUNCH.indexOf("buildMetaLaunchPlan({");
  assert.ok(resolve > 0 && plan > resolve, "the plan's shape depends on the cards");
  assert.match(LAUNCH, /adFormat\.format === "carousel" && adFormat\.cards\.length > 0/);
  assert.match(LAUNCH, /carouselCards,/);
});

test("A CAROUSEL THAT CANNOT BE SENT IS REFUSED — never downgraded silently", () => {
  // Sending a multi-product ad as a single-image one would spend a merchant's
  // budget on an ad they never approved.
  assert.match(LAUNCH, /if \(!resolution\.ok\)/);
  assert.match(LAUNCH, /code: "plan_invalid"/);
  assert.match(LAUNCH, /carousel_card_invalid/);
  assert.match(CARDS, /problems\.length > 0\) return \{ ok: false, problems, issues \}/);
});

test("THE CARD RESOLVER MAKES NO GRAPH CALL OF ITS OWN", () => {
  // Every read and the upload are ports, so it holds no token and a fixture can
  // drive the whole path.
  assert.doesNotMatch(CARDS, /callMetaGraph|uploadMetaAdImage|fetch\(/);
  assert.doesNotMatch(CARDS, /process\.env/);
  assert.match(CARDS, /ports\.uploadImage\(/);
  assert.match(CARDS, /ports\.recordHash\(/);
});

test("THE UPLOAD GOES THROUGH THE ONE EXISTING DOOR", () => {
  assert.match(CARD_PORT, /uploadMetaAdImage\(\{/);
  assert.match(CARD_PORT, /markAssetAttached\(/);
  // Our own asset id names the file — never a merchant- or provider-supplied one.
  assert.match(CARD_PORT, /filename: `\$\{assetId\}\./);
});

// ── tenancy ─────────────────────────────────────────────────────────────────

test("EVERY READ ON THIS PATH IS WORKSPACE-SCOPED", () => {
  assert.match(CARD_PORT, /listAdImages\(workspaceId, metaPipelineId\)/);
  assert.match(CARD_PORT, /findCreativeAssetsByIds\(\s*workspaceId,\s*metaPipelineId,/);
  assert.match(
    CARD_PORT,
    /findShopifyProductForWorkspace\(\s*input\.workspaceId,\s*card\.shopifyProductRef,?\s*\)/,
  );
  assert.match(PAGE, /findShopifyProductForWorkspace\(workspaceId, scope\.productRef\)/);
  assert.match(PAGE, /loadAdImagesView\(workspaceId, metaPipelineId/);
});

test("the preview page authorizes before it reads anything", () => {
  // Phase 8: `currentUserId()` + `loadWorkspaceView` → the verified Shopify session + install.
  const session = PAGE.indexOf("requirePageSession(path, sp)");
  const access = PAGE.indexOf("ensureInstalled(session)");
  assert.ok(session >= 0 && access > session);
  assert.ok(access < PAGE.indexOf("findMetaPipeline("));
});

test("the client names no workspace of its own — it is given one", () => {
  // Phase 8 (S3): the browser never names a workspace at all — the session decides it.
  assert.doesNotMatch(SCREEN, /workspaceId/);
  assert.match(SCREEN, /`\/api\/meta-pipelines\/\$\{metaPipelineId\}\/launch`/);
  assert.doesNotMatch(SCREEN, /from "@\/lib\/db/);
});

test("PURE MODULES STAY PURE — the preview builder reaches nothing", () => {
  assert.doesNotMatch(PREVIEW, /from "\.\.\/db|fetch\(|process\.env|new Date\(/);
});
