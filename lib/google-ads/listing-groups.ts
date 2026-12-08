import type { ListingDimension } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// SHOPPING LISTING GROUPS — the include/exclude/bid tree that decides WHICH of a
// merchant's products a Shopping ad group targets. **PURE — no network.**
//
// Google Shopping pulls products from the linked Merchant Center feed
// automatically; there are no keywords. The listing group is how a campaign
// carves that feed into biddable and excluded partitions by a product attribute
// — brand, product type, item id, or one of the five custom labels.
//
// ── WHAT THIS PROJECT STORES, AND WHAT IT DOES NOT ──
//
// The PARTITION is our own configuration: the merchant chose these dimensions
// and these values, so storing them is storing a decision we made together. The
// FEED IS NOT STORED, at all. §3.5.2 classes a merchant's product catalogue as
// platform data, and a Shopping campaign works perfectly without a local copy
// of it: Google resolves the partition against the live feed at serve time.
// The values in a partition are strings the merchant picked from their own feed,
// read live when the builder was open and never persisted as a catalogue.
//
// ── EVERY TREE MUST HAVE A CATCH-ALL, AND GOOGLE ENFORCES IT ──
//
// A subdivision with no "everything else" leaf is rejected: products matching
// none of the named values would have no defined bid and no defined
// include/exclude. So `otherAction` is a required field rather than an optional
// one, and `validatePartition` refuses a tree that is entirely excluded —
// Google accepts that tree and it then serves nothing at all, which is the
// quietest possible failure.
//
// ── ROOT-ONLY IS A REAL AND COMMON ANSWER ──
//
// A Shopping ad group with no subdivision is a single `all_products` root, and
// it is what most merchants should start with. `hasPartition` returning false is
// therefore NOT an error state — it means "bid on everything at the ad group's
// bid", which the plan builder turns into exactly one root criterion.
// ─────────────────────────────────────────────────────────────────────────────

export type ListingAction = "include" | "exclude";

export interface ListingRule {
  /** The feed value this leaf matches — a brand, a product type, an item id. */
  value: string;
  action: ListingAction;
  /**
   * A per-leaf bid in MICROS, or null to inherit the ad group's bid.
   *
   * Only meaningful on an `include` leaf: an excluded partition never serves, so
   * it never bids, and Google rejects a bid on one. `validatePartition` refuses
   * the pairing rather than dropping the bid silently.
   */
  bidMicros: number | null;
}

export interface ListingPartition {
  /**
   * The dimension this subdivision carves on. `all_products` here means the tree
   * is the root alone — see the header — and `rules` is then ignored.
   */
  dimension: ListingDimension;
  rules: ListingRule[];
  /** The mandatory "everything else" leaf. Required, never defaulted silently. */
  otherAction: ListingAction;
  otherBidMicros: number | null;
}

export interface ListingDimensionOption {
  value: ListingDimension;
  label: string;
  /** What a merchant needs to know to pick between them. */
  hint: string;
}

/**
 * The dimensions offered, with what each one actually does.
 *
 * `item_id` is deliberately ABSENT even though Google supports it. Subdividing a
 * feed by SKU means one leaf per product, which for a 600-product catalogue is a
 * 600-leaf tree that nobody can review and that must be rebuilt every time the
 * feed changes. A merchant who genuinely wants per-SKU bidding wants a different
 * campaign structure, not a longer list here.
 */
export const LISTING_DIMENSION_OPTIONS: readonly ListingDimensionOption[] = [
  {
    value: "all_products",
    label: "All products",
    hint: "Bid the same on everything in your feed. The right place to start.",
  },
  {
    value: "product_type",
    label: "Product type",
    hint: "Split by the product_type you set in Merchant Center.",
  },
  {
    value: "brand",
    label: "Brand",
    hint: "Split by the brand attribute in your feed.",
  },
  {
    value: "custom_label_0",
    label: "Custom label 0",
    hint: "Split by whatever you put in custom_label_0 — often margin or season.",
  },
  { value: "custom_label_1", label: "Custom label 1", hint: "Split by custom_label_1." },
  { value: "custom_label_2", label: "Custom label 2", hint: "Split by custom_label_2." },
  { value: "custom_label_3", label: "Custom label 3", hint: "Split by custom_label_3." },
  { value: "custom_label_4", label: "Custom label 4", hint: "Split by custom_label_4." },
];

/** A label for a stored dimension, or the raw value. Never "Unknown". */
export function dimensionLabel(dimension: ListingDimension): string {
  return (
    LISTING_DIMENSION_OPTIONS.find((option) => option.value === dimension)?.label ??
    dimension
  );
}

/**
 * Google's own `listing_group_filter` dimension object for one of ours.
 *
 * The one place the mapping exists, so a dimension offered in the picker and the
 * dimension sent in a mutate cannot diverge. Throws on `all_products`, which has
 * no dimension object — a root has no `caseValue` at all, and returning an empty
 * object would produce a criterion Google rejects with a message about a field
 * nobody set.
 */
export function googleListingDimension(
  dimension: ListingDimension,
  value: string,
): Record<string, unknown> {
  switch (dimension) {
    case "all_products":
      throw new Error(
        "`all_products` is the listing tree's root and carries no dimension. Build the " +
          "root criterion directly rather than asking for a case value.",
      );
    case "product_type":
      // LEVEL1 because this project subdivides once. Google's product_type is a
      // five-level hierarchy and a deeper level would need a parent at every
      // level above it — a tree this builder does not produce.
      return { productType: { level: "LEVEL1", value } };
    case "brand":
      return { productBrand: { value } };
    case "custom_label_0":
      return { productCustomAttribute: { index: "INDEX0", value } };
    case "custom_label_1":
      return { productCustomAttribute: { index: "INDEX1", value } };
    case "custom_label_2":
      return { productCustomAttribute: { index: "INDEX2", value } };
    case "custom_label_3":
      return { productCustomAttribute: { index: "INDEX3", value } };
    case "custom_label_4":
      return { productCustomAttribute: { index: "INDEX4", value } };
  }
}

/** A fresh partition for a dimension. `include` catch-all — the safe default. */
export function emptyPartition(dimension: ListingDimension = "all_products"): ListingPartition {
  return { dimension, rules: [], otherAction: "include", otherBidMicros: null };
}

/**
 * True when the partition actually carves the feed.
 *
 * False means a flat root, which is a legitimate and common answer rather than
 * an unfinished one — see the header.
 */
export function hasPartition(partition: ListingPartition | null | undefined): boolean {
  return (
    partition != null &&
    partition.dimension !== "all_products" &&
    partition.rules.some((rule) => rule.value.trim().length > 0)
  );
}

/**
 * Normalises a stored partition, or null.
 *
 * Stored on a `Mixed`-adjacent path via the ad-group row, so nothing coming back
 * may be assumed to have the right shape — the same rule `toPlannerRows` follows
 * for the keyword pool, and for the same reason: these values reach a mutate.
 */
export function normalizePartition(raw: unknown): ListingPartition | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Partial<ListingPartition>;

  const dimension = LISTING_DIMENSION_OPTIONS.some((o) => o.value === value.dimension)
    ? (value.dimension as ListingDimension)
    : null;
  if (!dimension) return null;

  const rules = Array.isArray(value.rules)
    ? value.rules
        .map((rule): ListingRule => {
          const row = (rule ?? {}) as Partial<ListingRule>;
          return {
            value: String(row.value ?? "").trim(),
            action: row.action === "exclude" ? "exclude" : "include",
            bidMicros:
              typeof row.bidMicros === "number" && Number.isFinite(row.bidMicros)
                ? row.bidMicros
                : null,
          };
        })
        .filter((rule) => rule.value.length > 0)
    : [];

  return {
    dimension,
    rules,
    otherAction: value.otherAction === "exclude" ? "exclude" : "include",
    otherBidMicros:
      typeof value.otherBidMicros === "number" && Number.isFinite(value.otherBidMicros)
        ? value.otherBidMicros
        : null,
  };
}

/**
 * What is wrong with this partition. Empty means it can be sent.
 *
 * Returned rather than thrown so a builder can show every problem at once, and
 * so the launch gate can refuse with the same sentences the builder showed —
 * a refusal worded differently from the warning that preceded it is how a
 * support thread starts.
 */
export function validatePartition(partition: ListingPartition): string[] {
  const problems: string[] = [];

  if (partition.dimension === "all_products") {
    if (partition.rules.length > 0) {
      problems.push(
        "This ad group bids on all products, so the product groups below would be " +
          "ignored. Pick a dimension to split on, or remove them.",
      );
    }
    return problems;
  }

  const rules = partition.rules.filter((rule) => rule.value.trim().length > 0);
  if (rules.length === 0) {
    problems.push(
      `Add at least one ${dimensionLabel(partition.dimension).toLowerCase()} to split on, ` +
        "or switch this ad group to all products.",
    );
  }

  const seen = new Set<string>();
  for (const rule of rules) {
    const key = rule.value.trim().toLowerCase();
    if (seen.has(key)) {
      problems.push(
        `"${rule.value.trim()}" appears twice. Google rejects a listing tree with two ` +
          "leaves for the same value.",
      );
    }
    seen.add(key);

    if (rule.action === "exclude" && rule.bidMicros !== null) {
      problems.push(
        `"${rule.value.trim()}" is excluded, so it can never serve and cannot carry a bid. ` +
          "Remove the bid, or include it.",
      );
    }
    if (rule.action === "include" && rule.bidMicros !== null && rule.bidMicros <= 0) {
      problems.push(`The bid for "${rule.value.trim()}" must be more than zero.`);
    }
  }

  if (partition.otherAction === "exclude" && partition.otherBidMicros !== null) {
    problems.push(
      "Everything else is excluded, so it cannot carry a bid. Remove the bid, or include it.",
    );
  }
  if (partition.otherBidMicros !== null && partition.otherBidMicros <= 0) {
    problems.push("The bid for everything else must be more than zero.");
  }

  // GOOGLE ACCEPTS A FULLY EXCLUDED TREE AND IT THEN SERVES NOTHING. That is the
  // quietest failure available in a Shopping campaign — a live campaign, a real
  // budget, zero impressions and no error anywhere — so it is refused here.
  const anyIncluded =
    rules.some((rule) => rule.action === "include") || partition.otherAction === "include";
  if (rules.length > 0 && !anyIncluded) {
    problems.push(
      "Every product group here is excluded, including everything else, so this ad group " +
        "could never show an ad. Include at least one.",
    );
  }

  return problems;
}

/**
 * The `adGroupCriterion` operations for one ad group's listing tree.
 *
 * Returns the ROOT ALONE for a flat ad group, and root-plus-leaves for a
 * subdivision. Temp resource names are negative by Google's convention and are
 * allocated by the caller, so a batch containing several ad groups cannot reuse
 * an id — which Google rejects for the whole batch.
 *
 * `caseValue` on a leaf and `parentAdGroupCriterion` pointing at the root are
 * what make it a tree rather than a list; the root itself is a `subdivision`
 * when there are leaves and a `unit` when there are not.
 */
export function listingGroupOperations(input: {
  adGroupResourceName: string;
  /** Temp id for the root. Negative, and unique across the whole batch. */
  rootTempId: number;
  /** Temp ids for the leaves, one per rule plus one for the catch-all. */
  leafTempIdFrom: number;
  customerId: string;
  partition: ListingPartition | null;
}): Record<string, unknown>[] {
  const { adGroupResourceName, rootTempId, customerId, partition } = input;
  // AN AD GROUP CRITERION'S NAME IS COMPOUND: `adGroupCriteria/{adGroupId}~{criterionId}`.
  // A name with only the criterion id (`adGroupCriteria/-4`) is not a valid resource name,
  // which Google reports as BAD_RESOURCE_ID, and a child leaf pointing at that root then
  // reports RESOURCE_NOT_FOUND. Both ids are the batch's temporary negative ids.
  const adGroupId = adGroupResourceName.split("/").pop() ?? "";
  const criterionName = (id: number) => `customers/${customerId}/adGroupCriteria/${adGroupId}~${id}`;
  const rootName = criterionName(rootTempId);

  const rules = partition ? partition.rules.filter((r) => r.value.trim()) : [];
  const subdivided = partition !== null && hasPartition(partition);

  const operations: Record<string, unknown>[] = [
    {
      adGroupCriterionOperation: {
        create: {
          resourceName: rootName,
          adGroup: adGroupResourceName,
          status: "ENABLED",
          listingGroup: {
            type: subdivided ? "SUBDIVISION" : "UNIT",
          },
          // A flat root IS the biddable unit, so it carries the bid. A
          // subdivision root is not biddable and Google rejects a bid on it.
          ...(subdivided ? {} : bidPayload(partition?.otherBidMicros ?? null)),
        },
      },
    },
  ];

  if (!subdivided || !partition) return operations;

  let tempId = input.leafTempIdFrom;

  for (const rule of rules) {
    operations.push({
      adGroupCriterionOperation: {
        create: {
          resourceName: criterionName(tempId),
          adGroup: adGroupResourceName,
          // An excluded leaf is `NEGATIVE`; Google refuses `ENABLED` with an
          // exclusion, and refuses a bid on it either way.
          status: rule.action === "exclude" ? "PAUSED" : "ENABLED",
          negative: rule.action === "exclude",
          listingGroup: {
            type: "UNIT",
            parentAdGroupCriterion: rootName,
            caseValue: googleListingDimension(partition.dimension, rule.value.trim()),
          },
          ...(rule.action === "include" ? bidPayload(rule.bidMicros) : {}),
        },
      },
    });
    tempId -= 1;
  }

  // THE CATCH-ALL. Its `caseValue` names the dimension with NO value, which is
  // how Google spells "everything else at this level". Omitting it is a rejected
  // tree, not a tree that quietly ignores unmatched products.
  operations.push({
    adGroupCriterionOperation: {
      create: {
        resourceName: criterionName(tempId),
        adGroup: adGroupResourceName,
        status: partition.otherAction === "exclude" ? "PAUSED" : "ENABLED",
        negative: partition.otherAction === "exclude",
        listingGroup: {
          type: "UNIT",
          parentAdGroupCriterion: rootName,
          caseValue: emptyCaseValue(partition.dimension),
        },
        ...(partition.otherAction === "include"
          ? bidPayload(partition.otherBidMicros)
          : {}),
      },
    },
  });

  return operations;
}

/** How many criteria a partition will create. The batch sizer needs it up front. */
export function listingCriterionCount(partition: ListingPartition | null): number {
  if (!partition || !hasPartition(partition)) return 1;
  return 1 + partition.rules.filter((rule) => rule.value.trim()).length + 1;
}

function bidPayload(bidMicros: number | null): Record<string, unknown> {
  return bidMicros !== null && bidMicros > 0 ? { cpcBidMicros: String(bidMicros) } : {};
}

/** The dimension object with no value — Google's "everything else" at a level. */
function emptyCaseValue(dimension: ListingDimension): Record<string, unknown> {
  switch (dimension) {
    case "all_products":
      throw new Error("A flat listing tree has no catch-all leaf; it is the root.");
    case "product_type":
      return { productType: { level: "LEVEL1" } };
    case "brand":
      return { productBrand: {} };
    case "custom_label_0":
      return { productCustomAttribute: { index: "INDEX0" } };
    case "custom_label_1":
      return { productCustomAttribute: { index: "INDEX1" } };
    case "custom_label_2":
      return { productCustomAttribute: { index: "INDEX2" } };
    case "custom_label_3":
      return { productCustomAttribute: { index: "INDEX3" } };
    case "custom_label_4":
      return { productCustomAttribute: { index: "INDEX4" } };
  }
}
