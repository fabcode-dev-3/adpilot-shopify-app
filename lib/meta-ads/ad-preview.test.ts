import { test } from "node:test";
import assert from "node:assert/strict";

import {
  PREVIEW_PLACEMENTS,
  buildAdPreview,
  findPreviewPlacement,
  previewGate,
  type PreviewScopeInput,
} from "./ad-preview";
import { buildCarouselObjectStorySpec, buildObjectStorySpec } from "./ad-creative";
import { resolveCarouselCards, type StoredCardForLaunch } from "./carousel-cards";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT THE AD WILL LOOK LIKE, AND WHAT WOULD ACTUALLY BE SENT.
//
// The property this file exists for above every other: **the preview is the
// payload**. A carousel that previews as ten swipeable cards and launches as one
// single-image ad would be the worst possible outcome — the merchant approved
// something they did not get, and their budget paid for it.
// ─────────────────────────────────────────────────────────────────────────────

function scope(over: Partial<PreviewScopeInput> = {}): PreviewScopeInput {
  return {
    productRef: "row-1",
    productTitle: "Stoneware mug",
    productImages: [],
    chosenProductImage: null,
    images: [],
    headline: "Card headline",
    description: "Two words",
    productUrl: "https://shop.example.com/products/mug",
    ...over,
  };
}

function approved(ratios: { placement: string; assetId: string; path: string | null }[]) {
  return [
    {
      id: "img-1",
      source: "generated" as const,
      approved: true,
      createdAt: "2026-09-23T10:00:00.000Z",
      ratios: ratios.map((r) => ({
        placement: r.placement as "feed_square",
        assetId: r.assetId,
        status: "ready",
        contentPath: r.path,
        failureCode: null,
      })),
    },
  ];
}

const BASE = {
  format: "single_image",
  pageName: "Your Page",
  primaryText: "Faster load times, optimised checkouts.",
  headline: "Speed Meets Sales",
  description: "Core Web Vitals included",
  callToAction: "SHOP_NOW",
  linkUrl: "https://shop.example.com/",
  contentPathFor: (assetId: string) => `/api/x/${assetId}/content`,
};

// ── the placements ──────────────────────────────────────────────────────────

test("THE FOUR PLACEMENTS ARE THE ONES META RUNS, at the ratios it runs them", () => {
  assert.deepEqual(
    PREVIEW_PLACEMENTS.map((p) => [p.label, p.ratio, p.slot]),
    [
      ["Facebook Feed", "1:1", "feed_square"],
      ["Instagram Feed", "4:5", "feed_portrait"],
      ["Stories", "9:16", "story"],
      ["Reels", "9:16", "story"],
    ],
  );
  // STORIES AND REELS SHARE ONE ASSET — both are 9:16, which is a fact about
  // Meta rather than a shortcut here.
  assert.equal(findPreviewPlacement("reels")?.slot, findPreviewPlacement("stories")?.slot);
  assert.equal(findPreviewPlacement("banner"), null);
});

// ── single image ────────────────────────────────────────────────────────────

test("A SINGLE-IMAGE PREVIEW SHOWS THE SAVED COPY, THE BUTTON AND THE LINK", () => {
  const preview = buildAdPreview({ ...BASE, scopes: [scope()] });
  assert.equal(preview.isCarousel, false);
  assert.equal(preview.primaryText, "Faster load times, optimised checkouts.");
  assert.equal(preview.headline, "Speed Meets Sales");
  assert.equal(preview.description, "Core Web Vitals included");
  assert.equal(preview.callToAction, "SHOP_NOW");
  assert.equal(preview.linkUrl, "https://shop.example.com/");
  assert.equal(preview.cards.length, 1);
});

test("EACH RATIO SHOWS ITS OWN ASSET when one was made for it", () => {
  const preview = buildAdPreview({
    ...BASE,
    scopes: [
      scope({
        images: approved([
          { placement: "feed_square", assetId: "a", path: "/api/x/a/content" },
          { placement: "feed_portrait", assetId: "b", path: "/api/x/b/content" },
          { placement: "story", assetId: "c", path: "/api/x/c/content" },
        ]),
      }),
    ],
  });
  const card = preview.cards[0];
  assert.equal(card.images.facebook_feed.url, "/api/x/a/content");
  assert.equal(card.images.instagram_feed.url, "/api/x/b/content");
  assert.equal(card.images.stories.url, "/api/x/c/content");
  // Reels legitimately reuses the 9:16 asset, and that is EXACT, not a stand-in.
  assert.equal(card.images.reels.url, "/api/x/c/content");
  assert.equal(card.images.reels.exact, true);
  assert.deepEqual(preview.substituted, []);
});

test("A MISSING SHAPE BORROWS ANOTHER AND IS REPORTED, never drawn silently", () => {
  // An unlabelled stand-in is how somebody launches believing they have artwork
  // they do not have.
  const preview = buildAdPreview({
    ...BASE,
    scopes: [
      scope({
        images: approved([{ placement: "feed_square", assetId: "a", path: "/api/x/a/content" }]),
      }),
    ],
  });
  const card = preview.cards[0];
  assert.equal(card.images.stories.url, "/api/x/a/content");
  assert.equal(card.images.stories.exact, false);
  assert.match(preview.substituted.join(" "), /Stories \(9:16\)/);
  assert.match(preview.substituted.join(" "), /Instagram Feed \(4:5\)/);
});

test("THE PRODUCT PHOTO IS THE PICTURE FOR EVERY SHAPE, and is labelled as one", () => {
  const preview = buildAdPreview({
    ...BASE,
    scopes: [scope({ productImages: ["https://cdn.example.com/mug.jpg"] })],
  });
  for (const placement of PREVIEW_PLACEMENTS) {
    const image = preview.cards[0].images[placement.value];
    assert.equal(image.url, "https://cdn.example.com/mug.jpg", placement.value);
    assert.equal(image.productPhoto, true, placement.value);
    // Not a substitution: the store has ONE photograph, and calling it a
    // stand-in for Stories would be a distinction nobody can act on.
    assert.equal(image.exact, true, placement.value);
  }
  assert.deepEqual(preview.substituted, []);
});

test("a scope with no picture at all resolves to nothing, stated as nothing", () => {
  const preview = buildAdPreview({ ...BASE, scopes: [scope()] });
  assert.equal(preview.cards[0].images.facebook_feed.url, null);
});

// ── carousel ────────────────────────────────────────────────────────────────

test("A CAROUSEL PREVIEWS EVERY CARD, IN THE ORDER META WILL SHOW THEM", () => {
  const preview = buildAdPreview({
    ...BASE,
    format: "carousel",
    scopes: [
      scope({ productRef: "a", productTitle: "Mug", headline: "One", productUrl: "https://s/a" }),
      scope({ productRef: "b", productTitle: "Apron", headline: "Two", productUrl: "https://s/b" }),
      scope({ productRef: "c", productTitle: "Bowl", headline: "Three", productUrl: "https://s/c" }),
    ],
  });
  assert.equal(preview.isCarousel, true);
  assert.deepEqual(
    preview.cards.map((card) => card.headline),
    ["One", "Two", "Three"],
  );
  // EACH CARD CARRIES ITS OWN PRODUCT'S LINK — read from the row, never built.
  assert.deepEqual(
    preview.cards.map((card) => card.link),
    ["https://s/a", "https://s/b", "https://s/c"],
  );
});

test("each carousel card shows ITS OWN picture, not the first card's", () => {
  const preview = buildAdPreview({
    ...BASE,
    format: "carousel",
    scopes: [
      scope({
        productRef: "a",
        images: approved([{ placement: "feed_square", assetId: "a", path: "/api/x/a/content" }]),
      }),
      scope({
        productRef: "b",
        images: approved([{ placement: "feed_square", assetId: "b", path: "/api/x/b/content" }]),
      }),
    ],
  });
  assert.equal(preview.cards[0].images.facebook_feed.url, "/api/x/a/content");
  assert.equal(preview.cards[1].images.facebook_feed.url, "/api/x/b/content");
});

// ── the gate ────────────────────────────────────────────────────────────────

const READY = {
  adWritten: true,
  imagesReady: true,
  reviewCurrent: true,
  reviewStatus: "passed",
};

test("THE PREVIEW IS GATED ON THE FLOW'S OWN ORDER", () => {
  assert.equal(previewGate(READY).ok, true);

  const noAd = previewGate({ ...READY, adWritten: false });
  assert.equal(noAd.ok, false);
  assert.equal(noAd.ok === false && noAd.fixHref, "ad");

  const noImages = previewGate({ ...READY, imagesReady: false });
  assert.equal(noImages.ok, false);
  assert.equal(noImages.ok === false && noImages.fixHref, "ad-images");
});

test("AN UNREVIEWED OR STALE AD CANNOT BE PREVIEWED", () => {
  // A preview claims to show what would be sent. A verdict describing text that
  // has since changed says nothing about what would be sent now.
  const stale = previewGate({ ...READY, reviewCurrent: false });
  assert.equal(stale.ok, false);
  assert.equal(stale.ok === false && stale.fixHref, "review");
});

test("A BLOCKING REVIEW FINDING BLOCKS THE PREVIEW; a note does not", () => {
  // The review's own rule, unchanged: only the deterministic half blocks.
  assert.equal(previewGate({ ...READY, reviewStatus: "needs_revision" }).ok, false);
  assert.equal(previewGate({ ...READY, reviewStatus: "manual_review" }).ok, true);
  assert.equal(previewGate({ ...READY, reviewStatus: "passed" }).ok, true);
});

// ── the payload the preview is a picture of ─────────────────────────────────

test("A CAROUSEL SENDS `child_attachments`, NOT A SINGLE-IMAGE AD", () => {
  // THE DEFECT THIS EXISTS TO PREVENT: a multi-product ad sent through the
  // single-image shape is a valid request for the WRONG ad — one product, one
  // picture, and the other nine silently not there.
  const spec = buildCarouselObjectStorySpec({
    pageId: "page-1",
    primaryText: "Shared text",
    callToAction: "SHOP_NOW",
    cards: [
      { link: "https://s/a", name: "One", description: "First", imageHash: "hash-a" },
      { link: "https://s/b", name: "Two", imageHash: "hash-b" },
    ],
  });

  const linkData = (spec.link_data ?? {}) as Record<string, unknown>;
  const children = linkData.child_attachments as Record<string, unknown>[];
  assert.equal(children.length, 2);
  assert.deepEqual(children[0], {
    link: "https://s/a",
    name: "One",
    image_hash: "hash-a",
    description: "First",
  });
  // AN ABSENT DESCRIPTION IS OMITTED, not sent empty — an empty value is one
  // Meta must resolve, and it fails less legibly than an absent key.
  assert.deepEqual(children[1], { link: "https://s/b", name: "Two", image_hash: "hash-b" });

  // The shared message, and the top-level link Meta requires alongside cards.
  assert.equal(linkData.message, "Shared text");
  assert.equal(linkData.link, "https://s/a", "the first card's link, never an invented one");
  assert.deepEqual(linkData.call_to_action, {
    type: "SHOP_NOW",
    value: { link: "https://s/a" },
  });
});

test("A CARD NAMES AN image_hash, NEVER A URL — this app has no public objects", () => {
  const spec = buildCarouselObjectStorySpec({
    pageId: "page-1",
    primaryText: "Text",
    callToAction: "SHOP_NOW",
    cards: [{ link: "https://s/a", name: "One", imageHash: "hash-a" }],
  });
  const json = JSON.stringify(spec);
  assert.doesNotMatch(json, /picture/);
  assert.doesNotMatch(json, /amazonaws|https:\/\/[^"]*\.s3\./);
  assert.match(json, /image_hash/);
});

test("the single-image spec is untouched by any of this", () => {
  const spec = buildObjectStorySpec({
    pageId: "page-1",
    creative: {
      primaryText: "Text",
      headline: "Headline",
      description: "Description",
      callToAction: "SHOP_NOW",
      linkUrl: "https://shop.example.com/",
      imageHash: "hash-1",
    },
  });
  const linkData = spec.link_data as Record<string, unknown>;
  assert.equal(linkData.child_attachments, undefined);
  assert.equal(linkData.image_hash, "hash-1");
  assert.equal(linkData.name, "Headline");
});

// ── resolving the cards that become that payload ────────────────────────────

function storedCard(over: Partial<StoredCardForLaunch> = {}): StoredCardForLaunch {
  return {
    shopifyProductRef: "row-1",
    headline: "One",
    description: "",
    productUrl: "https://shop.example.com/products/mug",
    productTitle: "Stoneware mug",
    asset: { id: "asset-1", metaImageHash: "hash-1", s3Key: "k", contentType: "image/jpeg" },
    ...over,
  };
}

function ports(over: Partial<Parameters<typeof resolveCarouselCards>[1]> = {}) {
  return {
    readAsset: async () => new Uint8Array([1, 2, 3]),
    uploadImage: async () => ({ ok: true as const, hash: "uploaded-hash" }),
    recordHash: async () => undefined,
    ...over,
  };
}

test("AN ALREADY-UPLOADED CARD IS NOT UPLOADED AGAIN", async () => {
  let uploads = 0;
  const result = await resolveCarouselCards(
    [storedCard(), storedCard({ shopifyProductRef: "row-2" })],
    ports({
      uploadImage: async () => {
        uploads += 1;
        return { ok: true as const, hash: "x" };
      },
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(uploads, 0, "Meta keeps its own copy behind the hash");
  assert.equal(result.ok === true && result.cards[0].imageHash, "hash-1");
});

test("a card with no hash yet is uploaded once, and the hash is RECORDED", async () => {
  const recorded: string[] = [];
  const result = await resolveCarouselCards(
    [storedCard({ asset: { id: "a", metaImageHash: null, s3Key: "k", contentType: "image/jpeg" } })],
    ports({ recordHash: async (_id, hash) => void recorded.push(hash) }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.ok === true && result.cards[0].imageHash, "uploaded-hash");
  // Recorded so a launch that fails at a later step does not re-upload on retry.
  assert.deepEqual(recorded, ["uploaded-hash"]);
});

test("A CARD THAT CANNOT BE SENT REFUSES THE WHOLE CAROUSEL, BY NAME", async () => {
  // Dropping the card would be the worst outcome: an ad the merchant approved
  // and did not get, paid for out of their budget.
  const noLink = await resolveCarouselCards(
    [storedCard(), storedCard({ productTitle: "Linen apron", productUrl: null })],
    ports(),
  );
  assert.equal(noLink.ok, false);
  assert.equal(noLink.ok === false && noLink.problems.length, 1);
  assert.match(noLink.ok === false ? noLink.problems[0] : "", /Linen apron/);

  const noImage = await resolveCarouselCards(
    [storedCard({ productTitle: "Bowl", asset: null })],
    ports(),
  );
  assert.equal(noImage.ok, false);
  assert.match(noImage.ok === false ? noImage.problems[0] : "", /Bowl/);

  const noHeadline = await resolveCarouselCards(
    [storedCard({ productTitle: "Plate", headline: "  " })],
    ports(),
  );
  assert.equal(noHeadline.ok, false);
  assert.match(noHeadline.ok === false ? noHeadline.problems[0] : "", /Plate/);
});

test("EVERY PROBLEM IS COLLECTED, so one pass fixes them all", async () => {
  const result = await resolveCarouselCards(
    [
      storedCard({ productTitle: "A", productUrl: null }),
      storedCard({ productTitle: "B", asset: null }),
    ],
    ports(),
  );
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.problems.length, 2);
});

test("A FAILED UPLOAD REFUSES; it does not fall back to a card without a picture", async () => {
  const result = await resolveCarouselCards(
    [storedCard({ asset: { id: "a", metaImageHash: null, s3Key: "k", contentType: "image/jpeg" } })],
    ports({ uploadImage: async () => ({ ok: false as const, message: "Meta said no." }) }),
  );
  assert.equal(result.ok, false);
  assert.match(result.ok === false ? result.problems[0] : "", /Meta said no/);
});
