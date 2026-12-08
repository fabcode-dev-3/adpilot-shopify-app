import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { loadWorkingCrawl } from "@/lib/store/knowledge";
import { updateStoreCrawl, StoreKnowledgeError } from "@/lib/db/repo/store";
import { confirmNiche, resolveNiche, type NicheResolution } from "@/lib/store/niche";
import { generateNiche } from "@/lib/store/niche-generation";
import type { CompactCrawlSnapshot } from "@/lib/crawl/types";

// Ported from the SaaS `app/api/workspaces/[id]/store/niche/route.ts` (Phase 5). Changes forced by
// S3/S6/S8 only: the workspace comes from the verified session (`requireWorkspace`), the
// audit user is the Shopify staff `sub`, and the store URL is the shop's primary domain
// (`storeWebsiteUrl`), which is set in Shopify and never accepted from a request.

// ─────────────────────────────────────────────────────────────────────────────
// STEP 2: what does this business sell?
//
// WHY THE MODEL TIER IS NOT IN THE AUTOMATIC PATH
//
// `resolveNiche` has four tiers and this route's automatic path runs only the
// first three — a human's own words, a declared product type, and inference over
// the crawled product names. The fourth is a MODEL READING of the same products,
// and at this point in the flow there is a person on the other end of the
// request being asked to confirm the answer anyway. Asking a model what a
// business sells while its owner is sitting there waiting to be asked would be
// the wrong way round, and it would spend a metered call to produce something
// that person then has to check.
//
// So when tiers 1–3 all decline — a genuinely mixed catalogue, or too few items
// to judge — this returns NO suggestion and the field is required input, with
// the item names it actually read handed back so the answer is a two-second one.
// That is the "derive from real data or return null" rule with the human as the
// fallback rather than a guess.
//
// `generate: true` is the ONE branch that spends a model call, and only on an
// explicit button press. It PERSISTS NOTHING — the answer lands in the input and
// Confirm is still what saves it, which is what keeps `nicheSource` honest.
// ─────────────────────────────────────────────────────────────────────────────

export const maxDuration = 60;

const bodySchema = z.object({
  /** The value being confirmed or edited. Omitted on the first, asking call. */
  niche: z.string().max(120).optional(),
  /** True when the user pressed Confirm — the value becomes theirs, not a guess. */
  confirm: z.boolean().optional(),
  /** True when the user pressed "Work it out with AI". Persists nothing. */
  generate: z.boolean().optional(),
});

/**
 * A handful of the item names the crawl actually read, for when no tier could
 * suggest a niche.
 *
 * "Your product names do not agree on a single category" is a TRUE statement and
 * a useless one alone: the person is left guessing what the app even saw.
 * Handing back the real names turns it into an immediate answer.
 *
 * THIS IS NOT A SUGGESTION and must not be rendered as one. It is a report of
 * what was read; the tiers still declined, and the human still answers.
 */
const NICHE_EXAMPLE_COUNT = 6;

function itemNamesFrom(snapshot: CompactCrawlSnapshot | null | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of snapshot?.extractedProducts ?? []) {
    const name = typeof p?.name === "string" ? p.name.trim() : "";
    if (name.length === 0) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= NICHE_EXAMPLE_COUNT) break;
  }
  return out;
}

/** The deterministic tiers, over whatever the crawl actually stored. */
function suggestFrom(
  snapshot: CompactCrawlSnapshot | null | undefined,
): NicheResolution | null {
  return resolveNiche({
    crawlProducts: (snapshot?.extractedProducts ?? []).map((p) => ({
      name: p.name,
      description: p.description,
      price: p.price,
    })),
    // No feed-shaped rows exist in this project, so the declared-product-type
    // tier correctly declines rather than being skipped.
    feedProducts: [],
    // Tier 4 is not offered on the automatic path — see the header.
    aiCategory: null,
  });
}

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspaceId = auth.workspace._id;

  const target = await loadWorkingCrawl(workspaceId);
  if (!target.ok) {
    return NextResponse.json({ error: target.error }, { status: target.status });
  }
  const { crawl } = target;

  if (!crawl.snapshot) {
    return NextResponse.json(
      { error: "This business's website has not been read yet — do that first." },
      { status: 409 },
    );
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "That is not a valid value." }, { status: 400 });
  }

  const snapshot = crawl.snapshot as CompactCrawlSnapshot;
  const suggestion = suggestFrom(snapshot);

  // ── Working it out with AI, on request ───────────────────────────────────
  // Checked BEFORE the ask/answer branches, because it is neither: it reads the
  // crawl, returns a candidate for the field, and writes nothing — so a person
  // who does not like the answer has lost nothing but the call.
  if (parsed.data.generate) {
    const generated = await generateNiche(workspaceId, {
      storeUrl: snapshot.sourceUrl,
      // Often absent: branding is advisory and Firecrawl omits it for many sites.
      storeName: crawl.extracted?.storeName ?? null,
      snapshot,
    });

    if (!generated.ok) {
      // A provider refusal, a rate limit or a cost ceiling. NOT a finding about
      // the business, and it must not block a step a person can complete by
      // typing — so the suggestion (or its absence) still comes back.
      return NextResponse.json(
        { error: generated.message, code: generated.code, generated: null, suggestion },
        { status: generated.code === "cost_ceiling" || generated.code === "not_configured" ? 409 : 502 },
      );
    }

    if (!generated.value.niche) {
      return NextResponse.json(
        {
          error:
            generated.value.refusedAnswer !== null
              ? `The suggestion that came back was not usable ("${generated.value.refusedAnswer}") — ` +
                `it named an industry rather than what this business does, or was not a ` +
                `complete phrase. Describe it in your own words instead.`
              : "We could not work out a niche from what was read. Describe it in your own words.",
          generated: null,
          suggestion,
        },
        { status: 422 },
      );
    }

    return NextResponse.json({ generated: generated.value.niche, suggestion });
  }

  // ── Asking, not answering ────────────────────────────────────────────────
  // No confirmation and nothing typed: hand back the suggestion (or the absence
  // of one) and PERSIST NOTHING. A derived value written without the person
  // seeing it would show up later captioned as their own answer.
  if (!parsed.data.confirm && !parsed.data.niche) {
    return NextResponse.json({
      suggestion,
      // What the row already holds, so a revisit shows the previous answer.
      current: crawl.niche
        ? {
            niche: crawl.niche,
            source: crawl.nicheSource,
            derivation: crawl.nicheDerivation,
          }
        : null,
      requiresInput: suggestion === null,
      // Only when we are asking the human to answer — beside a suggestion they
      // are simply confirming, it is noise.
      ...(suggestion === null && { readItems: itemNamesFrom(snapshot) }),
    });
  }

  // ── Answering ────────────────────────────────────────────────────────────
  // `confirmNiche` decides the SOURCE: unchanged text keeps the tier that
  // suggested it, edited text carries none, and either way the source becomes
  // `user_confirmed` — which is what stops the UI captioning the value as a guess.
  const resolved = confirmNiche(suggestion, parsed.data.niche ?? null);
  if (!resolved) {
    return NextResponse.json(
      {
        error:
          "Say what this business sells, in a few words — a product category like " +
          '"handmade ceramics", or a service like "shopify development".',
        suggestion,
        requiresInput: true,
      },
      { status: 400 },
    );
  }

  try {
    const saved = await updateStoreCrawl(workspaceId, crawl._id, {
      niche: resolved.niche,
      nicheSource: resolved.source,
      nicheDerivation: resolved.derivation,
    });

    return NextResponse.json({
      niche: saved.niche,
      nicheSource: saved.nicheSource,
      nicheDerivation: saved.nicheDerivation,
      // The basis line — CLAUDE.md requires a derived value to say what it came
      // from, visibly rather than in a tooltip.
      basis: resolved.basis,
      status: saved.status,
    });
  } catch (err) {
    const message =
      err instanceof StoreKnowledgeError ? err.message : "Could not save that.";
    console.error("[store/niche] persist failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
