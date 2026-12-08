import type { MetaPlacementMode } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// WHERE A META AD IS ALLOWED TO APPEAR. **PURE — no network, no credential.**
//
// Ported from `adpilot/lib/meta-ads/placements.ts`, with its reasoning, and cut
// to the half this step is: the tables, the validation and the description.
//
// ── `advantage` IS THE DEFAULT, AND IT SENDS NOTHING ──
//
// Step 6c sent no placement fields at all, so Meta served every placement —
// i.e. the launch was already on Advantage+ Placements and nothing said so.
// This step does not change that behaviour; it makes it a value a merchant can
// see, keep or override. The wire format for `advantage` is still the absence
// of every placement key, so an ad set launched before this step and one
// launched after it with the default are byte-identical.
//
// ── WHAT IS NOT PORTED, AND WHY ──
//
// The reference's `findPlacementWaste` / `PlacementPerformance` half reads an
// insights breakdown and proposes excluding placements that spent without
// converting. That is an OPTIMIZER rule over launched delivery, this project
// has never read a Meta insight, and the significance gates such a rule needs
// live in a stats layer Meta does not have here yet. Porting the function
// without the data would be a recommender with nothing to recommend from.
//
// ── THE TABLES ARE META'S VOCABULARY, NOT A CLOSED SET IN OUR SCHEMA ──
//
// Meta adds and renames positions. These lists are what the picker offers and
// what the route validates against, so an unrecognised value is refused at the
// boundary rather than stored — but the stored field is a string array, not a
// schema enum, because a schema enum turns Meta adding a position into a
// migration and turns Meta REMOVING one into rows that can no longer be read.
// ─────────────────────────────────────────────────────────────────────────────

export const META_PUBLISHER_PLATFORMS = [
  { value: "facebook", label: "Facebook" },
  { value: "instagram", label: "Instagram" },
  { value: "messenger", label: "Messenger" },
  { value: "audience_network", label: "Audience Network" },
] as const;

export type MetaPublisherPlatform = (typeof META_PUBLISHER_PLATFORMS)[number]["value"];

/** Positions per platform, as Meta names them in the targeting spec. */
export const META_POSITIONS = {
  facebook: [
    { value: "feed", label: "Feed" },
    { value: "facebook_reels", label: "Reels" },
    { value: "story", label: "Stories" },
    { value: "marketplace", label: "Marketplace" },
    { value: "video_feeds", label: "Video feeds" },
    { value: "search", label: "Search results" },
  ],
  instagram: [
    { value: "stream", label: "Feed" },
    { value: "story", label: "Stories" },
    { value: "reels", label: "Reels" },
    { value: "explore", label: "Explore" },
    { value: "explore_home", label: "Explore home" },
  ],
  messenger: [{ value: "messenger_home", label: "Inbox" }],
  audience_network: [
    { value: "classic", label: "Native / banner" },
    { value: "rewarded_video", label: "Rewarded video" },
  ],
} as const;

export const META_DEVICE_PLATFORMS = [
  { value: "mobile", label: "Mobile" },
  { value: "desktop", label: "Desktop" },
] as const;

/** Positions that need a 9:16 vertical asset to look right. */
export const META_VERTICAL_POSITIONS: ReadonlySet<string> = new Set([
  "story",
  "reels",
  "facebook_reels",
]);

export interface MetaPlacementSpec {
  mode: MetaPlacementMode;
  publisherPlatforms?: string[];
  facebookPositions?: string[];
  instagramPositions?: string[];
  messengerPositions?: string[];
  audienceNetworkPositions?: string[];
  devicePlatforms?: string[];
}

/** The recommended default: let Meta place the ads and move budget to winners. */
export function advantagePlacements(): MetaPlacementSpec {
  return { mode: "advantage" };
}

/**
 * Feed-only manual selection — the most common deliberate narrowing, and the
 * one a merchant with no vertical creative asks for.
 */
export function feedOnlyPlacements(): MetaPlacementSpec {
  return {
    mode: "manual",
    publisherPlatforms: ["facebook", "instagram"],
    facebookPositions: ["feed"],
    instagramPositions: ["stream"],
  };
}

interface PositionOption {
  value: string;
  label: string;
}

/**
 * Positions for a platform name that may not be one we model.
 *
 * Returns `[]` rather than widening to `never`, which is what indexing the
 * const table directly produces for an arbitrary string.
 */
export function positionsForPlatform(platform: string): PositionOption[] {
  const table = META_POSITIONS as Record<string, readonly PositionOption[] | undefined>;
  return [...(table[platform] ?? [])];
}

export function isKnownPublisherPlatform(value: string): boolean {
  return META_PUBLISHER_PLATFORMS.some((platform) => platform.value === value);
}

export function isKnownPosition(platform: string, value: string): boolean {
  return positionsForPlatform(platform).some((position) => position.value === value);
}

export function isKnownDevicePlatform(value: string): boolean {
  return META_DEVICE_PLATFORMS.some((device) => device.value === value);
}

/** Which key on the spec holds a platform's positions. */
export function positionsFieldFor(
  platform: string,
): keyof Pick<
  MetaPlacementSpec,
  | "facebookPositions"
  | "instagramPositions"
  | "messengerPositions"
  | "audienceNetworkPositions"
> | null {
  switch (platform) {
    case "facebook":
      return "facebookPositions";
    case "instagram":
      return "instagramPositions";
    case "messenger":
      return "messengerPositions";
    case "audience_network":
      return "audienceNetworkPositions";
    default:
      return null;
  }
}

export interface PlacementValidation {
  ok: boolean;
  problems: string[];
  /** True when any selected position is a 9:16 surface. Never a problem. */
  needsVerticalAsset: boolean;
}

/**
 * Validate a manual placement selection.
 *
 * **Meta rejects a position whose platform is not also selected**, which is an
 * easy mistake to make in a grid of checkboxes and a rejection that arrives
 * mid-launch, after the campaign has already been created (D45). Both halves
 * of that mismatch are refused here: a position with no platform, and a
 * platform with no position.
 */
export function validatePlacements(
  spec: MetaPlacementSpec | null | undefined,
): PlacementValidation {
  if (!spec || spec.mode === "advantage") {
    // Advantage+ can still serve Stories and Reels, so a vertical asset is
    // still worth having. It is a note, not a requirement.
    return { ok: true, problems: [], needsVerticalAsset: true };
  }

  const problems: string[] = [];
  const platforms = spec.publisherPlatforms ?? [];
  if (platforms.length === 0) {
    problems.push(
      "Choose at least one platform, or switch back to automatic placements.",
    );
  }

  for (const platform of META_PUBLISHER_PLATFORMS) {
    const field = positionsFieldFor(platform.value);
    const positions = field ? (spec[field] ?? []) : [];
    const selected = platforms.includes(platform.value);

    if (positions.length > 0 && !selected) {
      problems.push(
        `You picked ${platform.label} placements but did not select ${platform.label} as a platform.`,
      );
    }
    if (selected && positions.length === 0) {
      problems.push(`Select at least one placement for ${platform.label}.`);
    }
  }

  // AN EMPTY `devicePlatforms` IS NOT A PROBLEM, and that is deliberate: Meta
  // reads an absent `device_platforms` as "mobile and desktop", which is what
  // an unselected device filter should mean. Recorded so nobody adds a check.

  const allPositions = [
    ...(spec.facebookPositions ?? []),
    ...(spec.instagramPositions ?? []),
  ];

  return {
    ok: problems.length === 0,
    problems,
    needsVerticalAsset: allPositions.some((position) =>
      META_VERTICAL_POSITIONS.has(position),
    ),
  };
}

/** How many individual placements a manual spec selects. */
export function countPlacements(spec: MetaPlacementSpec | null | undefined): number {
  if (!spec || spec.mode === "advantage") return 0;
  return (
    (spec.facebookPositions?.length ?? 0) +
    (spec.instagramPositions?.length ?? 0) +
    (spec.messengerPositions?.length ?? 0) +
    (spec.audienceNetworkPositions?.length ?? 0)
  );
}

/** One sentence, for a review summary or an ad set row. */
export function describePlacements(spec: MetaPlacementSpec | null | undefined): string {
  if (!spec || spec.mode === "advantage") {
    return (
      "Automatic (Advantage+) — Meta places these ads across Facebook, Instagram, " +
      "Reels and Stories and moves budget toward whatever performs"
    );
  }
  const labels = (spec.publisherPlatforms ?? []).map(
    (value) =>
      META_PUBLISHER_PLATFORMS.find((platform) => platform.value === value)?.label ?? value,
  );
  const count = countPlacements(spec);
  return `Manual — ${labels.join(", ") || "no platforms"} (${count} placement${count === 1 ? "" : "s"})`;
}
