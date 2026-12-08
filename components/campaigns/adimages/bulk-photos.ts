// PURE: which cards a "use product photos for all cards" press should act on.
//
// Only a card where the store's photo is SHOWN but nothing has been copied in yet
// (the server's `resolution` says `product_photo`) is touched. A card that already
// has an approved image (the merchant's upload, a generated picture, or an earlier
// photo choice) is left alone, so a bulk press never overwrites a decision, and a
// card with no photo to offer is skipped rather than guessed at.

export interface BulkScope {
  productRef: string | null;
  productTitle: string | null;
}

export type BulkResolution =
  | { kind: "approved" }
  | { kind: "product_photo"; url: string }
  | { kind: "none" };

export interface BulkPhotoChoice {
  productRef: string;
  productTitle: string | null;
  imageUrl: string;
}

export function productPhotosToUse(
  scopes: readonly BulkScope[],
  resolution: Readonly<Record<string, BulkResolution>>,
  keyOf: (productRef: string | null) => string,
): BulkPhotoChoice[] {
  const choices: BulkPhotoChoice[] = [];
  for (const scope of scopes) {
    // An ad-level scope (no product) has no card to attach a photo to.
    if (!scope.productRef) continue;
    const resolved = resolution[keyOf(scope.productRef)];
    if (resolved?.kind !== "product_photo") continue;
    choices.push({ productRef: scope.productRef, productTitle: scope.productTitle, imageUrl: resolved.url });
  }
  return choices;
}
