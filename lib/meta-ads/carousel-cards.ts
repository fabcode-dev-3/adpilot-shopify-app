import type { CarouselCardInput } from "./ad-creative";
import { AD_IMAGE_SENDABLE_TYPES } from "./ad-images";

// ─────────────────────────────────────────────────────────────────────────────
// TURNING THIS APP'S CARDS INTO META'S. **PURE — every read is a port.**
//
// A `child_attachment` needs three things this app holds in three different
// places: the LINK from the product row, the WORDS from the ad's own card, and
// an `image_hash` that only exists once the bytes have been uploaded to Meta.
// This is where the three are joined, and where a card that cannot supply all
// three is REFUSED BY NAME rather than dropped.
//
// ── DROPPING A CARD WOULD BE THE WORST OUTCOME ──
//
// A carousel silently missing its third product is an ad the merchant approved
// and did not get, spending their budget on a shape they never saw. So a card
// that cannot be resolved is a refusal for the whole launch, naming the card, and
// nothing is created.
//
// ── IT UPLOADS, BUT ONLY THROUGH THE ONE DOOR ──
//
// A card's image reaches Meta by the SAME `uploadMetaAdImage` the single-image
// path uses, injected as a port — so this module makes no Graph call of its own,
// holds no token, and can be driven end to end by a fixture.
// ─────────────────────────────────────────────────────────────────────────────

/** One of the ad's cards, as stored, with everything already read for it. */
export interface StoredCardForLaunch {
  shopifyProductRef: string;
  headline: string;
  description: string;
  /** From the product row. Null when the store gave it no public link. */
  productUrl: string | null;
  /** The product's own title, for a refusal a merchant can act on. */
  productTitle: string | null;
  /**
   * True when the screen shows this card with the PRODUCT'S OWN PHOTO but no
   * image is approved for it. Those photos are Shopify URLs this app never
   * stored, so the launch cannot send them — and the refusal must say that,
   * because the merchant is looking at a picture, not at "no picture".
   */
  productPhotoOnly?: boolean;
  /**
   * The asset holding this card's picture, when one is resolved.
   *
   * `metaImageHash` is set once its bytes have reached Meta. Null means they
   * have not, and this module uploads them.
   */
  asset: {
    id: string;
    metaImageHash: string | null;
    s3Key: string | null;
    contentType: string | null;
    /** The asset row's lifecycle. Only `ready` / `attached` hold usable bytes. */
    status?: string | null;
  } | null;
}

export interface CarouselResolutionPorts {
  /** Read one asset's stored bytes. */
  readAsset: (s3Key: string) => Promise<Uint8Array>;
  /** The SAME upload the single-image path uses. */
  uploadImage: (input: {
    assetId: string;
    bytes: Uint8Array;
    contentType: string | null;
  }) => Promise<{ ok: true; hash: string } | { ok: false; message: string }>;
  /** Record the hash on the asset row, so a retry does not re-upload. */
  recordHash: (assetId: string, hash: string) => Promise<void>;
}

/** One refusal, with the field it is about, so a caller can route its Fix. */
export interface CardIssue {
  field: "link" | "headline" | "image";
  message: string;
}

export type CarouselResolution =
  | { ok: true; cards: CarouselCardInput[] }
  | { ok: false; problems: string[]; issues?: CardIssue[] };

/**
 * Resolve every card, uploading any picture Meta does not have yet.
 *
 * ALL-OR-NOTHING, and deliberately: a carousel is one creative, so a card that
 * cannot be sent means this ad cannot be sent. Every problem is collected before
 * returning, so a merchant fixes all of them in one pass.
 */
export async function resolveCarouselCards(
  cards: readonly StoredCardForLaunch[],
  ports: CarouselResolutionPorts,
): Promise<CarouselResolution> {
  const problems: string[] = [];
  const issues: CardIssue[] = [];
  const resolved: CarouselCardInput[] = [];
  const note = (field: CardIssue["field"], message: string) => {
    problems.push(message);
    issues.push({ field, message });
  };

  for (const [index, card] of cards.entries()) {
    const label = card.productTitle ?? `Card ${index + 1}`;

    const link = card.productUrl?.trim() ?? "";
    if (link.length === 0) {
      note(
        "link",
        `“${label}” has no public link in your catalogue, so its card would go nowhere. ` +
          "Sync your store, or remove it from this ad.",
      );
    }

    const name = card.headline.trim();
    if (name.length === 0) {
      note("headline", `“${label}” has no headline, so its card has nothing to say.`);
    }

    const hash = await resolveImageHash(card, label, ports, (message) => note("image", message));

    // A card with any problem is not pushed: the whole launch is refused below,
    // and a half-built list must not be usable by a caller that ignores `ok`.
    if (link.length > 0 && name.length > 0 && hash) {
      resolved.push({
        link,
        name,
        description: card.description.trim(),
        imageHash: hash,
      });
    }
  }

  if (problems.length > 0) return { ok: false, problems, issues };
  return { ok: true, cards: resolved };
}

/**
 * The Meta image hash for ONE picture — uploading it when Meta does not have it.
 *
 * Exported so the single-image ad resolves its picture by the SAME rule a
 * carousel card does: one definition of "this image can actually be sent".
 */
export async function resolveImageHash(
  card: Pick<StoredCardForLaunch, "asset" | "productPhotoOnly">,
  label: string,
  ports: CarouselResolutionPorts,
  report: (message: string) => void,
): Promise<string | null> {
  const asset = card.asset;
  if (!asset) {
    report(
      card.productPhotoOnly
        ? `“${label}” shows the product's own photo, which AutoAds AI has not stored, so it ` +
            "cannot be sent to Meta. On the Ad images step, approve an image for it."
        : `“${label}” has no picture stored in this app, so there is nothing to send for its ` +
            "card. Give it an image on the Ad images step.",
    );
    return null;
  }

  // ALREADY UPLOADED. Meta keeps its own copy behind the hash, so a retried
  // launch re-uses it rather than uploading the same bytes again.
  const existing = asset.metaImageHash?.trim();
  if (existing) return existing;

  // NOT YET USABLE BYTES. A queued or failed asset has nothing to upload.
  if (asset.status && asset.status !== "ready" && asset.status !== "attached") {
    report(
      `“${label}”'s picture is ${asset.status === "failed" ? "a failed generation" : "not finished yet"}, ` +
        "so it cannot be sent. Make it again, or approve another, on the Ad images step.",
    );
    return null;
  }

  if (!asset.s3Key) {
    report(
      `“${label}” has a picture that was never finished storing, so it cannot be sent. ` +
        "Make it again on the Ad images step.",
    );
    return null;
  }

  // A TYPE THE AD IMAGES STEP NEVER ACCEPTS. The same list the upload route
  // enforces, so a custom upload that was accepted is never refused here.
  if (asset.contentType && !AD_IMAGE_SENDABLE_TYPES.includes(asset.contentType)) {
    report(
      `“${label}”'s picture is ${asset.contentType}, and AutoAds AI sends only JPEG, PNG and ` +
        "WebP. Upload or make one of those on the Ad images step.",
    );
    return null;
  }

  let bytes: Uint8Array;
  try {
    bytes = await ports.readAsset(asset.s3Key);
  } catch {
    report(
      `“${label}”'s picture could not be read back, so it cannot be sent. Nothing has ` +
        "been created.",
    );
    return null;
  }

  const uploaded = await ports.uploadImage({
    assetId: asset.id,
    bytes,
    contentType: asset.contentType,
  });
  if (!uploaded.ok) {
    report(`“${label}”'s picture could not be sent to Meta — ${uploaded.message}`);
    return null;
  }

  // RECORDED BEFORE IT IS USED, so a launch that fails at a later step does not
  // upload these bytes a second time on the retry.
  await ports.recordHash(asset.id, uploaded.hash);
  return uploaded.hash;
}
