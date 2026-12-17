import { LOCAL_BUSINESS_NAME_MAX_CHARS, LOCAL_IMAGE_SPECS, localImageProblem, type LocalImage } from "./local-campaign";

// ─────────────────────────────────────────────────────────────────────────────
// GOOGLE "YOUTUBE REACH, VIEWS, AND ENGAGEMENTS" — THE PURE RULES.
//
// GOOGLE'S API CANNOT CREATE VIDEO CAMPAIGNS. The Google Ads API "Video" overview
// (read 2026-12-02): "Video campaigns cannot be created or mutated using the
// Google Ads API" — efficient reach, non-skippable, views and ad sequence are
// all read-only there. So, by the merchant's decision (2026-12-02), this
// objective builds the closest thing the API CAN create:
//
//   A DEMAND GEN CAMPAIGN SHOWN ON YOUTUBE ONLY.
//
//   · advertising_channel_type = DEMAND_GEN, sub type UNSET.
//   · Bidding: MAXIMIZE CLICKS (`targetSpend: {}`), the merchant's choice —
//     it needs no conversion tracking. Demand Gen does NOT bid for views or
//     reach; the create form and the review say so in words.
//   · Budget: daily, explicitly_shared = false.
//   · ONE ad group with NO type and
//     demand_gen_ad_group_settings.channel_controls.selected_channels:
//     youtube_in_stream / youtube_in_feed / youtube_shorts ON;
//     discover / gmail / display / maps OFF — YouTube only.
//   · ONE ad: demand_gen_video_responsive_ad with business_name, videos
//     (a YouTube video asset, by its 11-character id), logo_images, headlines,
//     long_headlines, descriptions, and the ad's final_urls.
//   · All in one atomic GoogleAdsService.Mutate with temporary ids.
//
// NOT STATED by the API pages read, and therefore assumptions:
//   · The text limits. Google's Demand Gen asset specs live on a Help Center
//     page that was not read; AutoAds AI uses 1–5 headlines of 40, 1–5 long
//     headlines of 90, 1–5 descriptions of 90 — Google's published Demand Gen
//     video-ad limits — and refuses rather than truncates.
//   · Whether the video must be public or unlisted. AutoAds AI only checks the id
//     is well formed; Google's own review is the authority on the video.
//
// PURE: no I/O, no clock, no env.
// ─────────────────────────────────────────────────────────────────────────────

export const YOUTUBE_MIN_HEADLINES = 1;
export const YOUTUBE_MAX_HEADLINES = 5;
export const YOUTUBE_HEADLINE_MAX_CHARS = 40;
export const YOUTUBE_MIN_LONG_HEADLINES = 1;
export const YOUTUBE_MAX_LONG_HEADLINES = 5;
export const YOUTUBE_LONG_HEADLINE_MAX_CHARS = 90;
export const YOUTUBE_MIN_DESCRIPTIONS = 1;
export const YOUTUBE_MAX_DESCRIPTIONS = 5;
export const YOUTUBE_DESCRIPTION_MAX_CHARS = 90;

/** The channels a YouTube-only Demand Gen ad group runs on. One table. */
export const YOUTUBE_ONLY_CHANNELS = {
  youtubeInStream: true,
  youtubeInFeed: true,
  youtubeShorts: true,
  discover: false,
  gmail: false,
  display: false,
  maps: false,
} as const;

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * Read a YouTube link or a bare 11-character id. Extraction by the link's own
 * structure; anything else is refused, never rewritten.
 */
export function parseYoutubeVideo(input: string): { ok: true; videoId: string } | { ok: false; reason: string } {
  const raw = input.trim();
  if (!raw) return { ok: false, reason: "Paste the link to your video on YouTube." };
  if (VIDEO_ID.test(raw)) return { ok: true, videoId: raw };

  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return { ok: false, reason: "That is not a YouTube link." };
  }
  const host = url.hostname.toLowerCase().replace(/^(www\.|m\.|music\.)/, "");
  let candidate: string | null = null;
  if (host === "youtu.be") {
    candidate = url.pathname.split("/")[1] ?? null;
  } else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (url.pathname === "/watch") candidate = url.searchParams.get("v");
    else {
      const match = /^\/(?:shorts|embed|live|v)\/([^/?#]+)/.exec(url.pathname);
      candidate = match ? match[1] : null;
    }
  } else {
    return { ok: false, reason: "Paste a link from youtube.com or youtu.be." };
  }
  if (!candidate || !VIDEO_ID.test(candidate)) {
    return { ok: false, reason: "That YouTube link does not point at a single video." };
  }
  return { ok: true, videoId: candidate };
}

/** The link shown back to the merchant, rebuilt from the id (never their input). */
export function youtubeWatchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

export interface YoutubeAssets {
  headlines: readonly string[];
  longHeadlines: readonly string[];
  descriptions: readonly string[];
  businessName: string | null | undefined;
  videoId: string | null | undefined;
  /** Logos only (1:1, at least 128×128) — Demand Gen video ads take no other images here. */
  images: readonly LocalImage[];
}

export interface YoutubeAssetProblem {
  field: "headlines" | "longHeadlines" | "descriptions" | "businessName" | "video" | "images";
  message: string;
}

/** Code points, not UTF-16 units (D38). */
function charCount(text: string): number {
  return [...text].length;
}

/** The text half — what the Ad copy step checks on save. */
export function validateYoutubeText(
  headlines: readonly string[],
  longHeadlines: readonly string[],
  descriptions: readonly string[],
): YoutubeAssetProblem[] {
  const problems: YoutubeAssetProblem[] = [];
  const lines = (
    field: "headlines" | "longHeadlines" | "descriptions",
    values: readonly string[],
    min: number,
    max: number,
    maxChars: number,
    noun: string,
  ) => {
    const filled = values.map((value) => value.trim()).filter(Boolean);
    if (filled.length < min) problems.push({ field, message: `A YouTube ad needs at least ${min} ${noun}.` });
    if (filled.length > max) {
      problems.push({ field, message: `A YouTube ad takes at most ${max} ${noun}s; this has ${filled.length}.` });
    }
    const seen = new Set<string>();
    for (const line of filled) {
      if (charCount(line) > maxChars) {
        problems.push({ field, message: `The ${noun} "${line}" is ${charCount(line)} characters; the limit is ${maxChars}.` });
      }
      const key = line.toLowerCase().replace(/\s+/g, " ");
      if (seen.has(key)) problems.push({ field, message: `The ${noun} "${line}" is repeated.` });
      seen.add(key);
    }
  };
  lines("headlines", headlines, YOUTUBE_MIN_HEADLINES, YOUTUBE_MAX_HEADLINES, YOUTUBE_HEADLINE_MAX_CHARS, "headline");
  lines(
    "longHeadlines",
    longHeadlines,
    YOUTUBE_MIN_LONG_HEADLINES,
    YOUTUBE_MAX_LONG_HEADLINES,
    YOUTUBE_LONG_HEADLINE_MAX_CHARS,
    "long headline",
  );
  lines(
    "descriptions",
    descriptions,
    YOUTUBE_MIN_DESCRIPTIONS,
    YOUTUBE_MAX_DESCRIPTIONS,
    YOUTUBE_DESCRIPTION_MAX_CHARS,
    "description",
  );
  return problems;
}

/** Everything wrong with the ad, every reason at once. Refuses, never truncates. */
export function validateYoutubeAssets(assets: YoutubeAssets): YoutubeAssetProblem[] {
  const problems = validateYoutubeText(assets.headlines, assets.longHeadlines, assets.descriptions);

  const name = assets.businessName?.trim() ?? "";
  if (!name) problems.push({ field: "businessName", message: "A YouTube ad needs your business name." });
  else if (charCount(name) > LOCAL_BUSINESS_NAME_MAX_CHARS) {
    problems.push({
      field: "businessName",
      message: `The business name is ${charCount(name)} characters; Google's limit is ${LOCAL_BUSINESS_NAME_MAX_CHARS}.`,
    });
  }

  if (!assets.videoId || !VIDEO_ID.test(assets.videoId)) {
    problems.push({ field: "video", message: "This campaign has no YouTube video. Add the link to your video on YouTube." });
  }

  const logos = assets.images.filter((image) => image.role === "logo");
  if (logos.length === 0) {
    problems.push({ field: "images", message: "A YouTube ad needs your logo (1:1). Add it on the Images step." });
  }
  if (logos.length > LOCAL_IMAGE_SPECS.logo.max) {
    problems.push({ field: "images", message: `Google takes at most ${LOCAL_IMAGE_SPECS.logo.max} logos.` });
  }
  if (assets.images.some((image) => image.role !== "logo")) {
    problems.push({ field: "images", message: "A YouTube ad takes only a logo here; remove the other images." });
  }
  for (const logo of logos) {
    const problem = localImageProblem("logo", logo);
    if (problem) problems.push({ field: "images", message: problem });
  }
  return problems;
}

/**
 * The ad group, the video and logo assets, and the ad, as mutate operations.
 *
 * Assets first (the video by id; logos inline as base64), then the ad group
 * with YouTube-only channel controls, then the ad that references them — the
 * order of Google's own Demand Gen sample.
 */
export function youtubeOperations(input: {
  take: (resource: string) => string;
  campaign: string;
  name: string;
  finalUrl: string;
  assets: YoutubeAssets;
  /** Geo target constant resource names. Demand Gen targets on the AD GROUP. */
  locations?: readonly string[];
  /** Language constant resource names, same rule. Empty = all languages. */
  languages?: readonly string[];
}): Record<string, unknown>[] {
  const operations: Record<string, unknown>[] = [];

  const video = input.take("assets");
  operations.push({
    assetOperation: {
      create: { resourceName: video, name: `${input.name} — video`, youtubeVideoAsset: { youtubeVideoId: input.assets.videoId } },
    },
  });

  const logos = input.assets.images
    .filter((image) => image.role === "logo")
    .map((image, index) => {
      const resourceName = input.take("assets");
      operations.push({
        assetOperation: { create: { resourceName, name: `${input.name} — Logo ${index + 1}`, imageAsset: { data: image.data } } },
      });
      return resourceName;
    });

  const adGroup = input.take("adGroups");
  operations.push({
    adGroupOperation: {
      create: {
        resourceName: adGroup,
        name: input.name,
        campaign: input.campaign,
        status: "ENABLED",
        // YOUTUBE ONLY. Without this Google defaults to ALL_CHANNELS, which
        // would also serve on Discover, Gmail, Display and Maps.
        demandGenAdGroupSettings: { channelControls: { selectedChannels: { ...YOUTUBE_ONLY_CHANNELS } } },
      },
    },
  });

  // LOCATION AND LANGUAGE ON THE AD GROUP. Google refuses them on a Demand Gen
  // campaign (measured 2026-12-02, v25), and the plan builder sends none there.
  for (const geoTargetConstant of input.locations ?? []) {
    operations.push({ adGroupCriterionOperation: { create: { adGroup, location: { geoTargetConstant } } } });
  }
  for (const languageConstant of input.languages ?? []) {
    operations.push({ adGroupCriterionOperation: { create: { adGroup, language: { languageConstant } } } });
  }

  const text = (values: readonly string[]) =>
    values.map((value) => value.trim()).filter(Boolean).map((value) => ({ text: value }));
  operations.push({
    adGroupAdOperation: {
      create: {
        adGroup,
        status: "ENABLED",
        ad: {
          // REQUIRED on a Demand Gen ad (measured 2026-12-02: `fieldError:
          // REQUIRED` on `ad.name`). Internal only; viewers never see it.
          name: input.name,
          finalUrls: [input.finalUrl],
          demandGenVideoResponsiveAd: {
            businessName: { text: input.assets.businessName?.trim() ?? "" },
            videos: [{ asset: video }],
            logoImages: logos.map((asset) => ({ asset })),
            headlines: text(input.assets.headlines),
            longHeadlines: text(input.assets.longHeadlines),
            descriptions: text(input.assets.descriptions),
          },
        },
      },
    },
  });
  return operations;
}
