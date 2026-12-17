// ─────────────────────────────────────────────────────────────────────────────
// GOOGLE "LOCAL STORE VISITS AND PROMOTIONS" — THE PURE RULES.
//
// In Google Ads this objective builds a PERFORMANCE MAX campaign with store
// goals (Local campaigns were migrated into Performance Max). Facts from the
// Google Ads API Performance Max guide (asset-requirements, create-campaign,
// create-budget, asset-groups, location-assets pages; read 2026-12-02, v26
// content; NOT yet confirmed against a live request):
//
//   · advertising_channel_type = PERFORMANCE_MAX, sub type UNSET.
//   · Bidding: maximize_conversions (or maximize_conversion_value) set on the
//     campaign; portfolio strategies are not supported. AutoAds AI sends
//     `maximizeConversions: {}` with no target.
//   · Budget: daily, explicitly_shared = false.
//   · brand_guidelines_enabled is ON by default for new campaigns; AutoAds AI
//     sets it FALSE so the business name and logo travel inside the asset
//     group, where the requirements below put them.
//   · ONE asset group, created in the SAME atomic mutate as all of its assets
//     ("cannot be created in isolation"), with at least one final URL.
//   · Asset group minimums (standard, non-retail, brand guidelines disabled):
//       HEADLINE               30 chars   3–15
//       LONG_HEADLINE          90 chars   1–5
//       DESCRIPTION            90 chars   2–5
//       BUSINESS_NAME          25 chars   exactly 1
//       MARKETING_IMAGE        1.91:1, min 600×314, ≤ 5120 KB, 1–20
//       SQUARE_MARKETING_IMAGE 1:1,    min 300×300, ≤ 5120 KB, 1–20
//       LOGO                   1:1,    min 128×128, ≤ 5120 KB, 1–5
//   · Store locations come from the account's LOCATION_SYNC asset set (a
//     linked Google Business Profile). Campaigns INHERIT customer-level
//     location assets, so no campaign-level link is sent. AutoAds AI does not link
//     a profile itself: the merchant links it in Google Ads (decision
//     2026-12-02), and a launch with no location assets is refused.
//
// NOT STATED by the pages read, and therefore assumptions:
//   · The ratio tolerance. Google names exact ratios; AutoAds AI accepts ±1%,
//     which is how its own UI behaves, and refuses anything further off.
//   · How store-visit conversions are made biddable. The pages describe a
//     SEPARATE CampaignConversionGoal update after creation; AutoAds AI does not
//     send one, so the campaign optimises for the account's own goals, and the
//     review screen says so.
//
// PURE: no I/O, no clock, no env.
// ─────────────────────────────────────────────────────────────────────────────

export const LOCAL_MIN_HEADLINES = 3;
export const LOCAL_MAX_HEADLINES = 15;
export const LOCAL_HEADLINE_MAX_CHARS = 30;
export const LOCAL_MIN_LONG_HEADLINES = 1;
export const LOCAL_MAX_LONG_HEADLINES = 5;
export const LOCAL_LONG_HEADLINE_MAX_CHARS = 90;
export const LOCAL_MIN_DESCRIPTIONS = 2;
export const LOCAL_MAX_DESCRIPTIONS = 5;
export const LOCAL_DESCRIPTION_MAX_CHARS = 90;
export const LOCAL_BUSINESS_NAME_MAX_CHARS = 25;
export const LOCAL_IMAGE_MAX_BYTES = 5120 * 1024;
/** Accepted distance from an exact ratio. See the header: an assumption. */
export const LOCAL_RATIO_TOLERANCE = 0.01;

export const LOCAL_IMAGE_ROLES = ["landscape", "square", "logo"] as const;
export type LocalImageRole = (typeof LOCAL_IMAGE_ROLES)[number];

/** What each role needs, and Google's field type for it. One table. */
export const LOCAL_IMAGE_SPECS: Readonly<
  Record<
    LocalImageRole,
    { label: string; ratio: number; ratioLabel: string; minWidth: number; minHeight: number; fieldType: string; max: number }
  >
> = {
  landscape: {
    label: "Landscape image",
    ratio: 1.91,
    ratioLabel: "1.91:1",
    minWidth: 600,
    minHeight: 314,
    fieldType: "MARKETING_IMAGE",
    max: 20,
  },
  square: {
    label: "Square image",
    ratio: 1,
    ratioLabel: "1:1",
    minWidth: 300,
    minHeight: 300,
    fieldType: "SQUARE_MARKETING_IMAGE",
    max: 20,
  },
  logo: {
    label: "Logo",
    ratio: 1,
    ratioLabel: "1:1",
    minWidth: 128,
    minHeight: 128,
    fieldType: "LOGO",
    max: 5,
  },
};

/** The image formats Google accepts as image assets. */
export const LOCAL_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif"] as const;

export interface LocalImage {
  role: LocalImageRole;
  /** Base64 of the stored bytes — read at launch, never kept in a plan row. */
  data: string;
  contentType: string;
  width: number;
  height: number;
  byteSize: number;
}

export interface LocalAssets {
  headlines: readonly string[];
  longHeadlines: readonly string[];
  descriptions: readonly string[];
  businessName: string | null | undefined;
  images: readonly LocalImage[];
}

/** Code points, not UTF-16 units (D38). */
function charCount(text: string): number {
  return [...text].length;
}

/** Why this image cannot fill this role, or null. Shared by upload and launch. */
export function localImageProblem(
  role: LocalImageRole,
  image: { width: number; height: number; byteSize: number; contentType: string },
): string | null {
  const spec = LOCAL_IMAGE_SPECS[role];
  if (!(LOCAL_IMAGE_TYPES as readonly string[]).includes(image.contentType)) {
    return `${spec.label}: Google accepts JPEG, PNG or GIF images, not ${image.contentType || "this file type"}.`;
  }
  if (image.byteSize > LOCAL_IMAGE_MAX_BYTES) {
    return `${spec.label}: ${Math.ceil(image.byteSize / 1024)} KB is over Google's 5,120 KB limit.`;
  }
  if (!(image.width > 0 && image.height > 0)) {
    return `${spec.label}: its size could not be read, so its shape cannot be confirmed.`;
  }
  if (image.width < spec.minWidth || image.height < spec.minHeight) {
    return `${spec.label}: ${image.width}×${image.height} is smaller than Google's minimum of ${spec.minWidth}×${spec.minHeight}.`;
  }
  const ratio = image.width / image.height;
  if (Math.abs(ratio - spec.ratio) / spec.ratio > LOCAL_RATIO_TOLERANCE) {
    return (
      `${spec.label}: ${image.width}×${image.height} is not ${spec.ratioLabel}. Google needs exactly ` +
      `that shape; crop it to ${spec.ratioLabel} first. AutoAds AI does not crop it for you without asking.`
    );
  }
  return null;
}

export interface LocalAssetProblem {
  field: "headlines" | "longHeadlines" | "descriptions" | "businessName" | "images";
  message: string;
}

/**
 * Everything wrong with this asset group, every reason at once. Refuses and
 * NEVER truncates, drops or pads — the merchant chose these lines and images.
 */
export function validateLocalAssets(assets: LocalAssets): LocalAssetProblem[] {
  const problems: LocalAssetProblem[] = validateLocalText(
    assets.headlines,
    assets.longHeadlines,
    assets.descriptions,
  );
  problems.push(...validateLocalBusinessAndImages(assets));
  return problems;
}

/** The text half only — what the Ad copy step can check on save. */
export function validateLocalText(
  headlines: readonly string[],
  longHeadlines: readonly string[],
  descriptions: readonly string[],
): LocalAssetProblem[] {
  const problems: LocalAssetProblem[] = [];
  const assets = { headlines, longHeadlines, descriptions };
  const lines = (
    field: "headlines" | "longHeadlines" | "descriptions",
    values: readonly string[],
    min: number,
    max: number,
    maxChars: number,
    noun: string,
  ) => {
    const filled = values.map((value) => value.trim()).filter(Boolean);
    if (filled.length < min) {
      problems.push({ field, message: `Performance Max needs at least ${min} ${noun}s; this has ${filled.length}.` });
    }
    if (filled.length > max) {
      problems.push({ field, message: `Performance Max takes at most ${max} ${noun}s; this has ${filled.length}.` });
    }
    const seen = new Set<string>();
    for (const line of filled) {
      if (charCount(line) > maxChars) {
        problems.push({
          field,
          message: `The ${noun} "${line}" is ${charCount(line)} characters; the limit is ${maxChars}.`,
        });
      }
      const key = line.toLowerCase().replace(/\s+/g, " ");
      if (seen.has(key)) problems.push({ field, message: `The ${noun} "${line}" is repeated.` });
      seen.add(key);
    }
  };
  lines("headlines", assets.headlines, LOCAL_MIN_HEADLINES, LOCAL_MAX_HEADLINES, LOCAL_HEADLINE_MAX_CHARS, "headline");
  lines(
    "longHeadlines",
    assets.longHeadlines,
    LOCAL_MIN_LONG_HEADLINES,
    LOCAL_MAX_LONG_HEADLINES,
    LOCAL_LONG_HEADLINE_MAX_CHARS,
    "long headline",
  );
  lines(
    "descriptions",
    assets.descriptions,
    LOCAL_MIN_DESCRIPTIONS,
    LOCAL_MAX_DESCRIPTIONS,
    LOCAL_DESCRIPTION_MAX_CHARS,
    "description",
  );
  return problems;
}

function validateLocalBusinessAndImages(assets: LocalAssets): LocalAssetProblem[] {
  const problems: LocalAssetProblem[] = [];
  const name = assets.businessName?.trim() ?? "";
  if (!name) {
    problems.push({ field: "businessName", message: "Performance Max needs your business name." });
  } else if (charCount(name) > LOCAL_BUSINESS_NAME_MAX_CHARS) {
    problems.push({
      field: "businessName",
      message: `The business name is ${charCount(name)} characters; Google's limit is ${LOCAL_BUSINESS_NAME_MAX_CHARS}.`,
    });
  }

  for (const role of LOCAL_IMAGE_ROLES) {
    const spec = LOCAL_IMAGE_SPECS[role];
    const ofRole = assets.images.filter((image) => image.role === role);
    if (ofRole.length === 0) {
      problems.push({
        field: "images",
        message: `Performance Max needs at least one ${spec.label.toLowerCase()} (${spec.ratioLabel}). Add one on the Images step.`,
      });
    }
    if (ofRole.length > spec.max) {
      problems.push({ field: "images", message: `Google takes at most ${spec.max} of the ${spec.label.toLowerCase()}.` });
    }
    for (const image of ofRole) {
      const problem = localImageProblem(role, image);
      if (problem) problems.push({ field: "images", message: problem });
    }
  }
  return problems;
}

/**
 * The asset group and every asset in it, as mutate operations.
 *
 * Assets first (text inline, images as base64 `data`), then the asset group,
 * then one `assetGroupAsset` link per asset with its field type — the order
 * Google's own Performance Max sample uses. No status is set on the asset
 * group: the guide says the campaign's status is the only one to set, and the
 * campaign is created PAUSED.
 */
export function localAssetGroupOperations(input: {
  take: (resource: string) => string;
  campaign: string;
  assetGroupName: string;
  finalUrl: string;
  assets: LocalAssets;
}): Record<string, unknown>[] {
  const operations: Record<string, unknown>[] = [];
  const links: { asset: string; fieldType: string }[] = [];

  const text = (value: string, fieldType: string) => {
    const resourceName = input.take("assets");
    operations.push({ assetOperation: { create: { resourceName, textAsset: { text: value.trim() } } } });
    links.push({ asset: resourceName, fieldType });
  };
  for (const line of input.assets.headlines.filter((value) => value.trim())) text(line, "HEADLINE");
  for (const line of input.assets.longHeadlines.filter((value) => value.trim())) text(line, "LONG_HEADLINE");
  for (const line of input.assets.descriptions.filter((value) => value.trim())) text(line, "DESCRIPTION");
  if (input.assets.businessName?.trim()) text(input.assets.businessName, "BUSINESS_NAME");

  input.assets.images.forEach((image, index) => {
    const resourceName = input.take("assets");
    operations.push({
      assetOperation: {
        create: {
          resourceName,
          // Asset names must be unique in the account; the campaign's own
          // unique name keeps a relaunch from colliding with the first launch.
          name: `${input.assetGroupName} — ${LOCAL_IMAGE_SPECS[image.role].label} ${index + 1}`,
          imageAsset: { data: image.data },
        },
      },
    });
    links.push({ asset: resourceName, fieldType: LOCAL_IMAGE_SPECS[image.role].fieldType });
  });

  const assetGroup = input.take("assetGroups");
  operations.push({
    assetGroupOperation: {
      create: {
        resourceName: assetGroup,
        name: input.assetGroupName,
        campaign: input.campaign,
        finalUrls: [input.finalUrl],
      },
    },
  });
  for (const link of links) {
    operations.push({
      assetGroupAssetOperation: { create: { assetGroup, asset: link.asset, fieldType: link.fieldType } },
    });
  }
  return operations;
}

// ─────────────────────────────────────────────────────────────────────────────
// WHERE EACH IMAGE MAY COME FROM, AND THE AI PROMPT (2026-12-02, Phase 2).
//
// THE LOGO IS UPLOAD-ONLY. An AI-drawn logo is not the business's logo, and a
// product photo is not a logo either — showing either as "your logo" on a
// merchant's live ads would be a fabrication. Landscape and square images may
// come from an upload, AI generation or a Shopify product photo.
//
// Every source goes through the merchant's own CROP FRAME in the browser before
// anything is stored (Google needs exact shapes; AutoAds AI never crops without
// asking), and the server re-checks the result with `localImageProblem`.
// ─────────────────────────────────────────────────────────────────────────────

export const LOCAL_IMAGE_SOURCES = ["upload", "generated", "product_photo"] as const;
export type LocalImageSource = (typeof LOCAL_IMAGE_SOURCES)[number];

export function sourceAllowedFor(role: LocalImageRole, source: LocalImageSource): boolean {
  return role === "logo" ? source === "upload" : true;
}

/**
 * The model ratio closest to each role. Landscape asks for 16:9, the nearest
 * the model offers to 1.91:1, and is cropped to the exact shape by the merchant.
 */
export const LOCAL_AI_ASPECT: Readonly<Record<Exclude<LocalImageRole, "logo">, "16:9" | "1:1">> = {
  landscape: "16:9",
  square: "1:1",
};

/**
 * The image prompt for a Local store visits image. PURE.
 *
 * Built only from what the merchant gave AutoAds AI (business name, the crawl's
 * niche). The no-text rule LEADS, for the reason `buildImagePrompt` records: a
 * trailing "no text" is the rule diffusion models drop. Nothing about a
 * specific store, price, offer or claim is invented.
 */
export function buildLocalImagePrompt(input: {
  businessName: string | null | undefined;
  niche: string | null | undefined;
  role: Exclude<LocalImageRole, "logo">;
}): string {
  const subject = input.niche?.trim() || "a local shop";
  return [
    "A photograph with NO text in it. No words, letters, numbers, captions, labels, logos, watermarks, signage or price tags anywhere in the frame — every surface that could carry writing is blank.",
    "",
    `Advertising photograph inviting people to visit a local business: ${subject}.`,
    input.businessName?.trim()
      ? `The business is called ${input.businessName.trim()}, but its name must NOT appear in the image.`
      : "",
    "Show a welcoming, realistic in-store or storefront scene and the kind of products or service it offers, in natural light. Single frame, no collage.",
    `FRAMING: ${input.role === "landscape" ? "wide landscape" : "square"} composition with the main subject centred, so it can be cropped slightly without losing it.`,
    "",
    "HARD RULES: no text of any kind; no people's faces in close-up; no invented prices, offers, discounts or awards; no brand logos.",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/**
 * Which images a Google campaign type takes on the Images step. ONE rule, read
 * by every image route and the page: Local store visits (Performance Max)
 * needs all three; a YouTube (Demand Gen video) ad needs only the logo — its
 * picture is the video.
 */
export function imageRolesFor(campaignType: string): readonly LocalImageRole[] {
  if (campaignType === "local") return LOCAL_IMAGE_ROLES;
  if (campaignType === "youtube") return ["logo"];
  return [];
}
