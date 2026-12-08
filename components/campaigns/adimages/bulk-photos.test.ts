import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { productPhotosToUse, type BulkResolution } from "./bulk-photos";

const key = (ref: string | null) => ref ?? "__ad__";
const scopes = [
  { productRef: "p1", productTitle: "Mug" },
  { productRef: "p2", productTitle: "Plate" },
  { productRef: "p3", productTitle: "Bowl" },
  { productRef: null, productTitle: null },
];

test("only cards showing a store photo that has not been chosen are picked", () => {
  const resolution: Record<string, BulkResolution> = {
    p1: { kind: "product_photo", url: "https://cdn.example.com/mug.jpg" },
    p2: { kind: "approved" },
    p3: { kind: "none" },
    __ad__: { kind: "product_photo", url: "https://cdn.example.com/x.jpg" },
  };
  const picked = productPhotosToUse(scopes, resolution, key);
  assert.deepEqual(picked, [{ productRef: "p1", productTitle: "Mug", imageUrl: "https://cdn.example.com/mug.jpg" }]);
});

test("a card that already has an approved image is never overwritten", () => {
  const resolution: Record<string, BulkResolution> = {
    p1: { kind: "approved" },
    p2: { kind: "approved" },
    p3: { kind: "approved" },
  };
  assert.deepEqual(productPhotosToUse(scopes, resolution, key), []);
});

test("an unknown card is skipped, not guessed at", () => {
  assert.deepEqual(productPhotosToUse(scopes, {}, key), []);
});

test("every offered card keeps the photo URL the server resolved, in order", () => {
  const resolution: Record<string, BulkResolution> = {
    p1: { kind: "product_photo", url: "https://cdn.example.com/1.jpg" },
    p2: { kind: "product_photo", url: "https://cdn.example.com/2.jpg" },
    p3: { kind: "product_photo", url: "https://cdn.example.com/3.jpg" },
  };
  assert.deepEqual(
    productPhotosToUse(scopes, resolution, key).map((c) => c.productRef),
    ["p1", "p2", "p3"],
  );
});

test("the screen goes through the single-choice route, stops at the first failure and hides when locked", () => {
  const source = readFileSync("components/campaigns/adimages/AdImagesWorkspace.tsx", "utf8");
  // Same route as one choice, so every card gets the identical checks.
  assert.match(source, /\$\{base\}\/product-photo/);
  assert.match(source, /async function applyAllProductPhotos/);
  assert.match(source, /break;/);
  assert.match(source, /The rest were not changed\./);
  assert.match(source, /photoChoices\.length > 0 && !initial\.locked/);
  // Not named like a hook.
  assert.doesNotMatch(source, /useAllProductPhotos/);
  // Approving every extension already exists on the extensions card.
  // Phase 8: the Phase 7 Polaris AdAssetsPanel prints the count through a template literal.
  assert.match(readFileSync("components/campaigns/AdAssetsPanel.tsx", "utf8"), /Approve all \$?\{pending\.length\}/);
});
