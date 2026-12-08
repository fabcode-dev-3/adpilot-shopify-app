// ─────────────────────────────────────────────────────────────────────────────
// IS IMAGE GENERATION AVAILABLE ON THIS DEPLOYMENT? **PURE — one env read, and
// NOTHING ELSE IMPORTED.**
//
// ── WHY THIS IS ITS OWN FILE ──
//
// It used to live in `lib/images/replicate.ts`, which is the metered transport:
// it imports the rate limiter and the cost ledger, and through them `ioredis`.
// A SERVER COMPONENT that only wanted to know whether to enable a button was
// therefore pulling the whole queue stack into its module graph — and a page
// that fails to build that graph renders as "This page could not be loaded",
// which says nothing about the import that caused it.
//
// The project already settles this exact problem the same way: `analyze-batch.ts`
// exists so a client could read `ANALYZE_BATCH_SIZE` without dragging in the
// Anthropic client, the rate limiter and `ioredis` behind it — and that one was
// found by a build failing on `Can't resolve 'dns'`.
//
// `replicate.ts` re-exports this, so every existing importer is unchanged.
// ─────────────────────────────────────────────────────────────────────────────

export function isImageGenerationConfigured(): boolean {
  return (process.env.REPLICATE_API_TOKEN ?? "").trim().length > 0;
}
