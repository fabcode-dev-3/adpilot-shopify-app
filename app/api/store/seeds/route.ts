import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { loadWorkingCrawl } from "@/lib/store/knowledge";
import { updateStoreCrawl, StoreKnowledgeError } from "@/lib/db/repo/store";
import { buildSeedContext } from "@/lib/keywords/seed-context";
import { generateSeedKeywords } from "@/lib/store/seed-generation";
import {
  cleanOptional,
  defaultSelectedSeeds,
  resolveSeedSelection,
  SEED_CANDIDATE_COUNT,
  SEED_MAX_SELECTED,
} from "@/lib/store/crawl-state";
import type { CompactCrawlSnapshot } from "@/lib/crawl/types";

// Ported from the SaaS `app/api/workspaces/[id]/store/seeds/route.ts` (Phase 5). Changes forced by
// S3/S6/S8 only: the workspace comes from the verified session (`requireWorkspace`), the
// audit user is the Shopify staff `sub`, and the store URL is the shop's primary domain
// (`storeWebsiteUrl`), which is set in Shopify and never accepted from a request.

// ─────────────────────────────────────────────────────────────────────────────
// STEP 3: the reusable store knowledge, and the seed terms.
//
// THIS IS THE STEP THAT MAKES THE ARCHITECTURE WORTH BUILDING. `promptBlock` and
// `hasContext` are what a keyword classifier, an ad-copy generator and a
// campaign builder read as their catalogue grounding, and `seeds` are the head
// terms keyword research will expand. Computed ONCE here, per Workspace, instead
// of on every generate click — which is exactly the cost the reference measured
// before it split store knowledge out of the per-campaign document.
//
// `buildSeedContext` IS THE SHARED FUNCTION, not a copy: it is pure, and when
// keyword research and ad copy arrive they read the STORED result rather than
// rebuilding it, so the products a classifier judges relevance against are
// byte-identical to the ones the seeds were written from.
//
// TWO OPERATIONS, ONE ROUTE:
//
//   • no body      → GENERATE a candidate list (one metered model call) and
//                    pre-select the first `SEED_DEFAULT_SELECTED`.
//   • `{ seeds }`  → SAVE the merchant's selection. NO model call: the
//                    candidates and the context are already stored, so choosing
//                    which of them to research must not re-spend a generation
//                    or re-derive the grounding a later feature reads.
//
// Kept as one route rather than two because both writes land on the same crawl
// row through the same `loadWorkingCrawl` refusals, and splitting them would
// mean two copies of those.
//
// NEITHER BRANCH ACTIVATES ANYTHING. Activation is its own route, and it is the
// only place the pointer moves.
// ─────────────────────────────────────────────────────────────────────────────

/** One model call. */
export const maxDuration = 60;

const bodySchema = z.object({
  /** The chosen subset of `seedCandidates`. Absent means "generate". */
  seeds: z.array(z.string()).optional(),
});

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspaceId = auth.workspace._id;

  const parsed = bodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Send the seed terms you picked, as a list of strings." },
      { status: 400 },
    );
  }

  const target = await loadWorkingCrawl(workspaceId);
  if (!target.ok) {
    return NextResponse.json({ error: target.error }, { status: target.status });
  }
  const { profile, crawl } = target;

  // ── Save a selection ─────────────────────────────────────────────────────
  if (parsed.data.seeds) {
    // A row seeded before `seedCandidates` existed falls back to its own `seeds`
    // as the candidate list — so an older attempt can still re-save its
    // selection rather than being told its own stored terms are unknown.
    const candidates = crawl.seedCandidates ?? crawl.seeds ?? [];
    if (candidates.length === 0) {
      return NextResponse.json(
        { error: "Work out the seed terms first, then pick the ones to keep." },
        { status: 409 },
      );
    }

    const selection = resolveSeedSelection(parsed.data.seeds, candidates, SEED_MAX_SELECTED);
    if (!selection.ok) {
      return NextResponse.json({ error: selection.reason }, { status: 400 });
    }

    try {
      // `seedContext` is NOT rewritten here. It describes the CATALOGUE, not the
      // seed choice, and it is already stored — recomputing it on this path
      // would put a second definition of the grounding on the row.
      const saved = await updateStoreCrawl(workspaceId, crawl._id, {
        seeds: selection.seeds,
      });
      return NextResponse.json({
        seeds: saved.seeds ?? [],
        candidates,
        status: saved.status,
        saved: true,
        // `statusAfterWrite` derives this: with a snapshot, a niche, seeds and a
        // context all present the row is now "seeded" and activation is the next
        // and last step. Reported so the caller does not have to re-derive it.
        readyToActivate: saved.status === "seeded",
      });
    } catch (err) {
      const message =
        err instanceof StoreKnowledgeError
          ? err.message
          : "Could not save the seed terms you picked.";
      console.error(
        "[store/seeds] selection persist failed:",
        err instanceof Error ? err.message : err,
      );
      return NextResponse.json({ error: message }, { status: 500 });
    }
  }

  // ── Generate a candidate list ────────────────────────────────────────────
  if (!crawl.snapshot) {
    return NextResponse.json(
      { error: "This business's website has not been read yet — do that first." },
      { status: 409 },
    );
  }

  // The niche is a HARD precondition, not a nicety: it is the category line in
  // the grounding block, and `activationReadiness` refuses this crawl without it.
  const niche = cleanOptional(crawl.niche);
  if (!niche) {
    return NextResponse.json(
      { error: "Confirm what this business sells first." },
      { status: 409 },
    );
  }

  const snapshot = crawl.snapshot as CompactCrawlSnapshot;

  // The confirmed niche goes in as the stored category. `buildSeedContext` will
  // therefore report `categorySource: "stored_category"`, which is true. The REAL
  // provenance lives on the crawl row's `nicheSource` / `nicheDerivation`, and
  // that pair is what the UI reads — so a derived niche is never displayed as
  // merchant-stated.
  const context = buildSeedContext({
    url: profile.storeUrl,
    productCategory: niche,
    // Empty, and honestly so: there is no product-feed sync, so `exampleSource`
    // correctly reports "crawl_snapshot" rather than claiming a synced catalogue.
    products: [],
    extractedProducts: snapshot.extractedProducts.map((p) => ({
      name: p.name,
      description: p.description,
    })),
  });

  // REFUSING RATHER THAN GUESSING. Moved to setup, where it can actually be
  // acted on, instead of surfacing on every future campaign.
  if (!context.hasContext) {
    return NextResponse.json(
      {
        error:
          "There is not enough on this website to research keywords from — we found no " +
          "products or services and no category. Try reading the website again.",
        retryable: true,
      },
      { status: 422 },
    );
  }

  const generated = await generateSeedKeywords(workspaceId, context, {
    // MORE candidates than will be kept, deliberately — see SEED_CANDIDATE_COUNT.
    // Still exactly one model call.
    count: SEED_CANDIDATE_COUNT,
  });

  if (!generated.ok) {
    return NextResponse.json(
      { error: generated.message, code: generated.code, retryable: generated.retryable },
      {
        status:
          generated.code === "cost_ceiling" || generated.code === "not_configured"
            ? 409
            : 502,
      },
    );
  }

  const candidates = generated.value.seeds;
  if (candidates.length === 0) {
    return NextResponse.json(
      {
        error: "Seed generation returned nothing usable — try again.",
        retryable: true,
      },
      { status: 502 },
    );
  }

  // Pre-selected so a merchant can press straight through without touching the
  // list. Capped at the selection limit as well as the default, so a model that
  // returned fewer than expected still yields a usable selection and one that
  // returned more never yields an over-cap one.
  const selected = defaultSelectedSeeds(candidates).slice(0, SEED_MAX_SELECTED);

  try {
    const saved = await updateStoreCrawl(workspaceId, crawl._id, {
      seedCandidates: candidates,
      seeds: selected,
      seedContext: {
        promptBlock: context.promptBlock,
        hasContext: context.hasContext,
        category: context.category,
        categorySource: context.categorySource,
        themes: context.themes,
        exampleSource: context.exampleSource,
        // How many products the block actually describes. Stored because a later
        // reader cannot recompute it without rebuilding the context — which is
        // the thing this step exists to avoid doing twice.
        productsUsed: context.examples.length,
      },
    });

    return NextResponse.json({
      seeds: saved.seeds ?? [],
      candidates: saved.seedCandidates ?? [],
      maxSelectable: SEED_MAX_SELECTED,
      status: saved.status,
      readyToActivate: saved.status === "seeded",
      context: {
        hasContext: context.hasContext,
        promptBlockChars: context.promptBlock.length,
        productsUsed: context.examples.length,
        exampleSource: context.exampleSource,
        themes: context.themes.length,
      },
      // Recorded in the response but NOT stored as the niche: a human already
      // confirmed one, and their answer outranks a model reading of the same
      // catalogue. Surfaced only so a mismatch is visible rather than silent.
      modelReadCategory: generated.value.category,
    });
  } catch (err) {
    const message =
      err instanceof StoreKnowledgeError ? err.message : "Could not save the seed terms.";
    console.error("[store/seeds] persist failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
