// ─────────────────────────────────────────────────────────────────────────────
// THE BATCH SIZE, AND NOTHING ELSE.
//
// ITS OWN FILE FOR ONE REASON: the progress line in the Keywords step is a
// CLIENT component, and it needs this number to say how many batches are left.
// Importing it from `analysis.ts` drags that module's imports along — the
// Anthropic client, the rate limiter, the cost ledger, and through them
// `ioredis`, which requires `dns` and cannot be bundled for a browser. The build
// fails with `Module not found: Can't resolve 'dns'`, which names none of that.
//
// The reference hit exactly this and split the constant out for exactly this
// reason (`lib/keywords/analyze-batch.ts` there too). Keeping the same shape
// keeps the same fix.
//
// SO: NO IMPORTS IN THIS FILE. Anything added here is added to the browser
// bundle of every page that renders the keyword table.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How many unclassified keywords one `/analyze` call claims.
 *
 * Forty is the reference's measured figure: a 40-keyword reply is ~7.5k output
 * tokens, comfortably inside the 32k ceiling, and small enough that a failed
 * batch loses little work. Raising it raises the truncation risk that ceiling
 * exists to hold off.
 */
export const ANALYZE_BATCH_SIZE = 40;
