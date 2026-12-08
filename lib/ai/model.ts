// ─────────────────────────────────────────────────────────────────────────────
// WHICH CLAUDE MODEL EVERY ASSISTANT CALL USES. **PURE — no imports at all.**
//
// One resolver, read by the single Anthropic door (`lib/ai/anthropic.ts`) and
// by the three places that RECORD which model produced something. There is
// deliberately no per-call `model` option: a caller that could choose would be
// D43's escape hatch, and the first one to get it wrong would silently bill a
// merchant's generation to a different model than the row claims.
//
// ── THE OVERRIDE IS FOR TESTING, AND IT FAILS SAFE ──
//
// `ASSISTANT_USE_HAIKU=true` switches every assistant call to Haiku so a QA
// pass costs a fraction of a production run. ONLY the exact string "true"
// (trimmed, any case) enables it — "1", "yes", "TRUE " with a stray character,
// or a typo all leave the production model in place. That direction is chosen
// deliberately: a mistyped flag must not quietly downgrade the model a
// merchant's live ad copy is written with, and an override that silently fails
// ON is much worse than one that silently fails OFF.
//
// ── THE FLAG IS A DEFAULT ARGUMENT, NOT A MODULE-SCOPE READ ──
//
// The D15 pattern. Reading `process.env` once at import time would make the
// value fixed for the life of the process and make both branches untestable
// without reassigning `process.env` — which is read-only under Next's types.
// Passing it in means the tests exercise the real function.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The production model. A named constant rather than a literal in a call, for
 * the same reason `GOOGLE_ADS_API_VERSION` is one: the current model id is a
 * documentation fact, not something to answer from memory, and pinning it
 * means a change is a diff rather than a surprise.
 */
export const ANTHROPIC_MODEL = "claude-sonnet-5";

/** The cheap model the override selects. Pinned for the same reason. */
export const ANTHROPIC_HAIKU_MODEL = "claude-haiku-4-5-20251001";

/** The environment variable that selects it. Named once. */
export const HAIKU_FLAG = "ASSISTANT_USE_HAIKU";

/**
 * Whether this deployment is running assistant calls on Haiku.
 *
 * Strict by design — see the header. Anything that is not exactly `"true"`
 * leaves production behaviour untouched.
 */
export function assistantUsesHaiku(
  flag: string | undefined = process.env.ASSISTANT_USE_HAIKU,
): boolean {
  return (flag ?? "").trim().toLowerCase() === "true";
}

/**
 * The model id every assistant call and every provenance record must use.
 *
 * The ONE place the choice is made. `lib/ai/anthropic.ts` puts the result in
 * the request body, and the rows that record "which model wrote this" call the
 * same function — so a stored variant can never claim a model that did not
 * produce it.
 */
export function resolveAnthropicModel(
  flag: string | undefined = process.env.ASSISTANT_USE_HAIKU,
): string {
  return assistantUsesHaiku(flag) ? ANTHROPIC_HAIKU_MODEL : ANTHROPIC_MODEL;
}

// ─────────────────────────────────────────────────────────────────────────────
// WHAT EACH MODEL ACCEPTS
//
// `output_config.effort` is NOT universal, and the difference is a hard 400
// rather than a politely ignored field. Measured against the live API with the
// exact body this app sends:
//
//   claude-sonnet-5              + effort → 200
//   claude-haiku-4-5-20251001    + effort → 400 invalid_request_error,
//                                  "This model does not support the effort parameter."
//   both, WITHOUT effort                 → 200
//
// That is what `ASSISTANT_USE_HAIKU=true` hit: every path that tunes effort —
// ad copy drafting, keyword classification, asset generation — refused, while
// the policy review (which sends no effort) worked. The failure surfaced as
// "The AI service refused this request", which points at the provider rather
// than at the one parameter this app added.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Models measured to accept `output_config.effort`.
 *
 * An ALLOW-LIST, and unknown models are treated as NOT supporting it. The two
 * directions fail very differently: omitting the parameter is accepted by
 * every model tested and costs only the latency tuning, while sending it to a
 * model that refuses it breaks generation outright. So an id nobody has
 * measured gets the request that is known to work, and whoever pins a new
 * model measures it and adds it here.
 */
const EFFORT_CAPABLE_MODELS: readonly string[] = [ANTHROPIC_MODEL];

export function modelSupportsEffort(model: string): boolean {
  return EFFORT_CAPABLE_MODELS.includes(model);
}
