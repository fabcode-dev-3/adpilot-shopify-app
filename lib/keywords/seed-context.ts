// ─────────────────────────────────────────────────────────────────────────────
// THE STORE KNOWLEDGE BLOCK — the reusable, workspace-scoped description of what
// this business sells, built from its own crawled catalogue. PURE.
//
// Ported from the pure half of `google-adsPilot/lib/keywords/ai-seeds.ts`. This
// is the module that makes the whole StoreProfile/StoreCrawl architecture worth
// building: `promptBlock` and `hasContext` are what a keyword classifier, an
// ad-copy generator and a campaign builder read as their catalogue grounding,
// and they are computed ONCE per crawl rather than on every button press.
//
// WHY EXAMPLE SELECTION IS CLUSTERED AND NOT A FLAT SLICE
//
// The examples chosen here are what "this business's catalogue" MEANS to every
// later model call, so a bias here is a bias in all of them. The reference
// audited a flat "first N products" rule live against a 113-product catalogue
// with five visually distinct product lines (devotional art, temple scenes,
// Madhubani folk art, abstract prints, and a gaming/anime poster line): all ten
// of that catalogue's campaign-selected products fell inside the single
// devotional cluster, so the entire example set represented one line of five and
// none of the others. Two of those lines then got no keywords at all.
//
// `pickDiverseExamples` groups products by shared distinctive name phrases —
// reusing `product-category.ts`'s own tokenizer, not a second one — and samples
// ROUND-ROBIN across the groups, largest group first. It falls back to the flat
// rule when the catalogue is too small to trust a name signal or when no two
// products share a distinctive phrase at all, because that is the absence of a
// signal rather than evidence of many themes.
//
// REFUSING TO INVENT. A business with no category and no products yields
// `hasContext: false` and an empty prompt block. The caller then declines rather
// than asking a model to imagine a business — seeds invented from nothing would
// flow into real research, real classification and a real campaign, arriving at
// the far end indistinguishable from evidence.
//
// NOTE: every value import is RELATIVE, not "@/" — jiti does not resolve the
// alias for values, and a "@/" here breaks every test in this directory.
// ─────────────────────────────────────────────────────────────────────────────

import {
  deriveProductCategory,
  isPlaceholderCategory,
  MIN_PRODUCTS_FOR_CATEGORY,
  nameWords,
  phrasesOf,
  type DerivedProductInput,
} from "./product-category";

/** How many products are described to the model. Beyond this adds tokens, not signal. */
export const MAX_EXAMPLE_PRODUCTS = 12;

/** Description characters per product. Enough to convey the product, not the prose. */
export const MAX_DESCRIPTION_CHARS = 120;

/** Lower bound on seeds requested. A business with a narrow catalogue is fine at three. */
export const MIN_SEEDS = 3;

/**
 * The market seeds are written for, when a caller does not state one.
 *
 * NOT read from the crawl. Nothing in a website reliably states its target
 * market, and inferring one from a currency symbol or a TLD is exactly the kind
 * of confident guess this codebase refuses — it would silently write US-phrased
 * seeds for an Indian business, or the reverse, with no basis line anywhere.
 */
export const DEFAULT_SEED_TARGET_MARKET = "United States";

export interface SeedProductInput extends DerivedProductInput {
  description?: string | null;
  /**
   * A merchant's OWN thematic grouping of their catalogue — the strongest theme
   * signal there is, because they chose it.
   *
   * ALWAYS ABSENT TODAY (no product-feed sync), and absent means NOT SOURCED,
   * never "this product has no theme". Kept in the shape because the theme
   * ladder's tiers are the design; a feed later populates tier 1 without any
   * other code changing.
   */
  collections?: string[] | null;
  /** Feed tags. Noisier than collections — medium and material mix in with theme. */
  tags?: string[] | null;
}

export interface SeedCrawlProduct {
  name?: string | null;
  description?: string | null;
}

export interface SeedContextInput {
  url?: string | null;
  targetMarket?: string | null;
  /** A stored or confirmed category — the niche, at store level. */
  productCategory?: string | null;
  /** Feed-shaped products. Empty today. */
  products?: SeedProductInput[] | null;
  /** The crawl's own view of the catalogue. This is the populated one. */
  extractedProducts?: SeedCrawlProduct[] | null;
}

export type CategorySource =
  | "product_type"
  | "stored_category"
  | "product_name"
  | "ai_catalogue";
export type ExampleSource = "products" | "crawl_snapshot";

/** A theme a catalogue groups into, with how many products carry it. */
export interface CatalogueTheme {
  label: string;
  productCount: number;
}

/** Where a per-product theme label came from. `null` = no signal of any kind. */
export type ThemeSource = "collection" | "tag" | "name" | null;

export interface SeedContext {
  /** The business, named from its OWN URL. Never a hardcoded brand. */
  storeLabel: string;
  targetMarket: string;
  category: string | null;
  categorySource: CategorySource | null;
  examples: Array<{ name: string; description: string | null }>;
  exampleSource: ExampleSource | null;
  themes: CatalogueTheme[];
  themeSource: ThemeSource;
  /**
   * False when neither a category nor a single product could be found. The
   * caller refuses to generate in that case rather than prompting for a guess.
   */
  hasContext: boolean;
  /** The rendered block. "" when `hasContext` is false. */
  promptBlock: string;
}

/** Hostname, or the raw string when it is not a parseable URL. */
export function storeLabelFromUrl(url: string | null | undefined): string {
  const raw = (url ?? "").trim();
  if (!raw) return "this business";
  try {
    return new URL(raw).hostname.replace(/^www\./, "");
  } catch {
    return raw;
  }
}

function cleanText(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").replace(/\s+/g, " ").trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max).trimEnd()}…`;
}

/**
 * Category, by the ladder:
 *
 *   1. a declared product type — the merchant's own field (absent today)
 *   2. a STORED category — the confirmed niche
 *   3. inferred from shared wording across product names
 *   4. a model's reading of the same catalogue (the caller's tier, not this one's)
 *
 * `deriveProductCategory` covers tiers 1 and 3 and says WHICH it used, so the
 * stored category is slotted between them by checking that `source`. A stored
 * category still loses to a real declared type — a merchant's own field outranks
 * a value that may itself have been derived on an earlier visit.
 */
export function resolveSeedCategory(
  input: SeedContextInput,
): { value: string; source: CategorySource } | null {
  const products = input.products ?? [];
  const derived = deriveProductCategory(products);

  if (derived?.source === "productType") {
    return { value: derived.value, source: "product_type" };
  }

  const stored = isPlaceholderCategory(input.productCategory)
    ? null
    : cleanText(input.productCategory);
  if (stored) return { value: stored, source: "stored_category" };

  if (derived?.source === "productName") {
    return { value: derived.value, source: "product_name" };
  }

  return null;
}

interface Clusterable {
  name: string;
  selected: boolean;
  collections?: string[] | null;
  tags?: string[] | null;
}

/**
 * A phrase is only a NAME-clustering signal when it does not already describe
 * most of the catalogue. A phrase over this share is the kind of dominant,
 * storewide phrase `deriveProductCategory` would propose AS the category, so
 * grouping on it would put nearly everything in one bucket.
 */
export const CLUSTER_PHRASE_MAX_SHARE = 0.35;

/** A phrase shared by fewer than this many products is a coincidence, not a theme. */
export const MIN_PRODUCTS_PER_NAME_THEME = 2;

function cleanLabels(raw: string[] | null | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw ?? []) {
    const value = (item ?? "").replace(/\s+/g, " ").trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

/** How many products carry each label. */
function labelFrequency<T>(items: T[], pick: (item: T) => string[]): Map<string, number> {
  const freq = new Map<string, number>();
  for (const item of items) {
    for (const label of pick(item)) {
      const key = label.toLowerCase();
      freq.set(key, (freq.get(key) ?? 0) + 1);
    }
  }
  return freq;
}

/**
 * The MOST SPECIFIC of a product's labels — the one carried by the fewest
 * products.
 *
 * Picking the rarest gives a product a theme that distinguishes it from its
 * neighbours; picking the most common would file most of the catalogue under one
 * broad label and reproduce the single-bucket problem this exists to fix. Ties
 * break on the longer label then alphabetically, so the same catalogue always
 * groups the same way.
 */
function mostSpecificLabel(labels: string[], freq: Map<string, number>): string | null {
  let best: string | null = null;
  let bestFreq = Infinity;
  for (const label of labels) {
    const count = freq.get(label.toLowerCase()) ?? 0;
    if (count < 1) continue;
    if (
      count < bestFreq ||
      (count === bestFreq &&
        best !== null &&
        (label.length > best.length ||
          (label.length === best.length && label.localeCompare(best) < 0)))
    ) {
      best = label;
      bestFreq = count;
    }
  }
  return best;
}

/**
 * Name-derived theme labels — the fallback when no merchant grouping exists,
 * which today is always.
 *
 * DELIBERATELY NOT TRANSITIVE. The reference's first version used union-find over
 * shared phrases, and measured against a live 113-product catalogue it merged 101
 * of them into a SINGLE cluster: products chain together through ordinary words
 * ("art" → "print" → "gold" → "divine"), and union-find makes that chain one set.
 * Worse, the eleven products left over were lexical one-offs, so round-robin then
 * spent eleven of its twelve slots on outliers (a car poster, a candy print, a
 * mermaid, a banyan tree) and returned an example set with none of the real
 * themes in it — a different bias, not a fixed one.
 *
 * Assignment instead: each product takes its OWN most distinctive qualifying
 * phrase as a label. No product can pull two groups together.
 */
export function nameThemeLabels(names: string[]): (string | null)[] {
  const phraseSets = names.map((name) => phrasesOf(nameWords(name)));

  const freq = new Map<string, number>();
  for (const phrases of phraseSets) {
    for (const phrase of phrases) freq.set(phrase, (freq.get(phrase) ?? 0) + 1);
  }

  const maxCount = names.length * CLUSTER_PHRASE_MAX_SHARE;
  const qualifying = phraseSets.map((phrases) =>
    [...phrases].filter((p) => {
      const count = freq.get(p) ?? 0;
      return count >= MIN_PRODUCTS_PER_NAME_THEME && count <= maxCount;
    }),
  );

  return qualifying.map((phrases) => mostSpecificLabel(phrases, freq));
}

/**
 * One theme label per product, by the ladder:
 *
 *   1. MERCHANT COLLECTIONS — a field they filled in to say "these belong
 *      together". Nothing beats it. Absent today.
 *   2. TAGS — same idea, noisier, so it only answers where collections are absent.
 *   3. The product NAME — a guess about the catalogue rather than a statement
 *      from it, so it ranks last. It also CANNOT recover a theme the names do not
 *      spell out, which is the known ceiling on this tier and the reason tiers 1
 *      and 2 exist at all.
 */
export function resolveThemeLabels<T extends Clusterable>(
  items: T[],
): { labels: (string | null)[]; source: ThemeSource } {
  const collections = items.map((i) => cleanLabels(i.collections));
  if (collections.some((c) => c.length > 0)) {
    const freq = labelFrequency(collections, (c) => c);
    return {
      labels: collections.map((c) => mostSpecificLabel(c, freq)),
      source: "collection",
    };
  }

  const tags = items.map((i) => cleanLabels(i.tags));
  if (tags.some((t) => t.length > 0)) {
    const freq = labelFrequency(tags, (t) => t);
    return { labels: tags.map((t) => mostSpecificLabel(t, freq)), source: "tag" };
  }

  const labels = nameThemeLabels(items.map((i) => i.name));
  return { labels, source: labels.some((l) => l !== null) ? "name" : null };
}

/**
 * Products grouped by theme, LARGEST GROUP FIRST.
 *
 * Size ordering is what stops the outlier amplification described in
 * `nameThemeLabels`: when there are more themes than example slots, the slots go
 * to the themes that actually make up the catalogue, and a one-off product sorts
 * last instead of claiming a slot ahead of a 17-product line. Ties break
 * alphabetically so the order is stable across runs. Unthemed products are
 * collected into ONE trailing group rather than becoming a group each, for the
 * same reason.
 */
export function groupByTheme<T extends Clusterable>(
  items: T[],
): { groups: T[][]; labels: string[]; source: ThemeSource } {
  const { labels, source } = resolveThemeLabels(items);

  // Keyed on `string | null` rather than on a sentinel string: unthemed products
  // are genuinely label-less, and any sentinel could collide with a real label.
  const buckets = new Map<string | null, T[]>();
  items.forEach((item, i) => {
    const key = labels[i] ?? null;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(item);
    else buckets.set(key, [item]);
  });

  const ordered = [...buckets.entries()].sort((a, b) => {
    if (a[0] === null) return 1;
    if (b[0] === null) return -1;
    if (a[1].length !== b[1].length) return b[1].length - a[1].length;
    return a[0].localeCompare(b[0]);
  });

  return {
    groups: ordered.map(([, group]) => group),
    labels: ordered.map(([label]) => label).filter((l): l is string => l !== null),
    source,
  };
}

/**
 * Diverse example selection: group by theme, then take products round-robin
 * across groups — one per group per pass, largest group first, cycling until
 * `cap` is reached or every group is exhausted.
 *
 * Within a group, `selected: true` products are offered before unselected ones,
 * but a group with no selected member of its own is NOT skipped — it still gets
 * its turn. That is the exact gap this replaces; see this file's header for the
 * measurement.
 *
 * Falls back to the flat rule when there are too few products to trust any
 * signal (`MIN_PRODUCTS_FOR_CATEGORY`, shared with category derivation — the
 * same judgement), when grouping found no theme signal, or when it produced a
 * single group. In all three there is no diversity to sample for.
 */
export function pickDiverseExamples<T extends Clusterable>(items: T[], cap: number): T[] {
  const flat = (): T[] => {
    const selected = items.filter((p) => p.selected);
    const pool = selected.length > 0 ? selected : items;
    return pool.slice(0, cap);
  };

  if (items.length < MIN_PRODUCTS_FOR_CATEGORY) return flat();

  const { groups, source } = groupByTheme(items);
  if (source === null || groups.length <= 1) return flat();

  const ordered = groups.map((group) => [
    ...group.filter((p) => p.selected),
    ...group.filter((p) => !p.selected),
  ]);

  const out: T[] = [];
  for (let round = 0; out.length < cap; round++) {
    let addedThisRound = false;
    for (const group of ordered) {
      if (out.length >= cap) break;
      const item = group[round];
      if (item === undefined) continue;
      out.push(item);
      addedThisRound = true;
    }
    if (!addedThisRound) break; // every group exhausted
  }
  return out;
}

/**
 * The merchant's OWN theme names, largest first — read from COLLECTIONS ONLY.
 *
 * Tags are excluded even though `resolveThemeLabels` will group by them: they mix
 * medium and material in with theme, and this list is rendered into the prompt as
 * a STATEMENT about what the business sells. Grouping on a noisy label costs
 * nothing; telling a model the themes are "vintage" and "acrylic-painting" would
 * actively mislead the seeds. Name-derived labels are excluded for the same
 * reason — they are fragments of titles, not names anybody chose.
 *
 * Empty today, and empty means NOT SOURCED, so no theme line is rendered at all.
 */
export function resolveCatalogueThemes(products: SeedProductInput[]): CatalogueTheme[] {
  const freq = new Map<string, { label: string; count: number }>();
  for (const p of products) {
    for (const label of cleanLabels(p.collections)) {
      const key = label.toLowerCase();
      const entry = freq.get(key);
      if (entry) entry.count += 1;
      else freq.set(key, { label, count: 1 });
    }
  }
  return [...freq.values()]
    .sort((a, b) => (b.count === a.count ? a.label.localeCompare(b.label) : b.count - a.count))
    .map(({ label, count }) => ({ label, productCount: count }));
}

/**
 * Example products. Prefers feed-shaped rows, sampled for thematic spread, and
 * falls back to the crawl snapshot when there are none — which is the path taken
 * today, and it correctly reports `exampleSource: "crawl_snapshot"` rather than
 * claiming these came from a synced catalogue.
 */
export function resolveSeedExamples(input: SeedContextInput): {
  examples: SeedContext["examples"];
  source: ExampleSource | null;
} {
  const products = input.products ?? [];
  const named = products
    .filter((p) => cleanText(p.name) !== null)
    .map((p) => ({ ...p, name: cleanText(p.name)!, selected: p.selected === true }));

  if (named.length > 0) {
    return {
      examples: pickDiverseExamples(named, MAX_EXAMPLE_PRODUCTS).map((p) => ({
        name: p.name,
        description: cleanText(p.description),
      })),
      source: "products",
    };
  }

  const crawled = (input.extractedProducts ?? [])
    .filter((p) => cleanText(p.name) !== null)
    .map((p) => ({ ...p, name: cleanText(p.name)!, selected: false }));

  if (crawled.length > 0) {
    return {
      examples: pickDiverseExamples(crawled, MAX_EXAMPLE_PRODUCTS).map((p) => ({
        name: p.name,
        description: cleanText(p.description),
      })),
      source: "crawl_snapshot",
    };
  }

  return { examples: [], source: null };
}

/**
 * How many themes are named in the prompt.
 *
 * 12, not 8. The reference measured a cap of 8 against a live catalogue's 16
 * collections: it cut the list off and excluded an 8-product line that the
 * merchant had reported getting no keywords for. Several collections tie on size
 * in the 7–9 range, so a tight cap drops real product lines on an alphabetical
 * tiebreak. Twelve lines of "name (count)" is a handful of tokens.
 */
export const MAX_PROMPT_THEMES = 12;

export function buildSeedContext(input: SeedContextInput): SeedContext {
  const storeLabel = storeLabelFromUrl(input.url);
  const targetMarket = cleanText(input.targetMarket) ?? DEFAULT_SEED_TARGET_MARKET;
  const category = resolveSeedCategory(input);
  const { examples, source: exampleSource } = resolveSeedExamples(input);
  const themes = resolveCatalogueThemes(input.products ?? []);
  const { source: themeSource } = groupByTheme(
    (input.products ?? [])
      .filter((p) => cleanText(p.name) !== null)
      .map((p) => ({ ...p, name: cleanText(p.name)!, selected: p.selected === true })),
  );

  const hasContext = category !== null || examples.length > 0;

  const lines: string[] = [`Business: ${storeLabel}`];
  if (category) lines.push(`What it sells: ${category.value}`);

  // Rendered only when themes were ACTUALLY sourced. An empty list means "not
  // sourced", and inventing a theme line from product names would put fragments
  // of titles in front of a model as though somebody had chosen them.
  if (themes.length > 0) {
    lines.push(
      "Themes this catalogue is grouped into (product count each) — these are DISTINCT PRODUCT LINES, and they describe the shape of the WHOLE catalogue, not just the sample below:",
    );
    for (const t of themes.slice(0, MAX_PROMPT_THEMES)) {
      lines.push(`• ${t.label} (${t.productCount})`);
    }
    if (themes.length > MAX_PROMPT_THEMES) {
      lines.push(`• …and ${themes.length - MAX_PROMPT_THEMES} smaller themes`);
    }
  }

  if (examples.length > 0) {
    lines.push("Products or services:");
    for (const ex of examples) {
      const desc = ex.description
        ? ` — ${truncate(ex.description, MAX_DESCRIPTION_CHARS)}`
        : "";
      lines.push(`• ${ex.name}${desc}`);
    }
  }

  return {
    storeLabel,
    targetMarket,
    category: category?.value ?? null,
    categorySource: category?.source ?? null,
    examples,
    exampleSource,
    themes,
    themeSource,
    hasContext,
    promptBlock: hasContext ? lines.join("\n") : "",
  };
}

/** Case-insensitive dedupe, trimmed, capped. */
export function normalizeSeeds(raw: unknown, limit: number): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const kw = item.replace(/\s+/g, " ").trim();
    if (!kw) continue;
    const key = kw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(kw);
    if (out.length >= limit) break;
  }
  return out;
}

/** Longest category phrase accepted from a model. Beyond this it stops being a category. */
export const MAX_AI_CATEGORY_WORDS = 4;

/**
 * A model's category answer, or null.
 *
 * Rejected outright: blanks, anything longer than MAX_AI_CATEGORY_WORDS, and the
 * `"products"` placeholder — which is the exact string the tier exists to stop
 * being written, so accepting it back from a model would close the loop on the
 * bug. Lower-cased to match what `deriveProductCategory` produces, so the value
 * looks the same whichever tier answered.
 */
export function normalizeAiCategory(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.replace(/\s+/g, " ").trim().toLowerCase();
  if (!value) return null;
  if (isPlaceholderCategory(value)) return null;
  if (value.split(" ").length > MAX_AI_CATEGORY_WORDS) return null;
  return value;
}
