import { consumeRateLimit } from "../queue/rate-limit";
import { redisRateLimitStore } from "../queue/rate-limit-redis";
import { reserveWorkspaceCost, releaseWorkspaceCost } from "../queue/cost";
import { mongoCostLedger } from "../db/repo/usage";
import { modelSupportsEffort, resolveAnthropicModel } from "./model";

// ─────────────────────────────────────────────────────────────────────────────
// THE ONLY MODULE THAT CALLS ANTHROPIC. One door, metered, per workspace.
//
// Same shape and same order as `lib/google-ads/api.ts` (D37) and
// `lib/meta-ads/api.ts` (6b), for the same reasons:
//
//   1. RATE LIMIT, per workspace, BEFORE anything else — §3.6.5's rule is that
//      "a dashboard load must not throttle a user mid-launch", and multi-tenant
//      that failure crosses tenants: the API key is app-level and shared, so
//      one Workspace's generation burst is every other Workspace's outage.
//   2. COST RESERVATION, per workspace, day and month. This is the one provider
//      in this project that bills per call by volume, so the ceiling matters
//      more here than for Google Ads — and the figure is still OUR OWN
//      CONFIGURED estimate (`PROVIDER_UNIT_COST_MICROS`), never a bill, and the
//      breach message says so.
//   3. The request, with a hard timeout.
//   4. RELEASE, if the request never went out.
//
// ── NO SDK, DELIBERATELY (the D21 reasoning, third application) ──
//
// `@anthropic-ai/sdk` is not installed. The Messages API is one POST with a
// JSON body; an SDK would add a dependency, and a module that instantiates an
// SDK client at module scope is unimportable from pure code and from a client
// bundle — a gotcha this project's own CLAUDE.md lists. `fetch` has neither
// problem, and the client is never constructed at import time.
//
// ── WHAT NEVER HAPPENS HERE ──
//
// **Nothing in this file logs anything.** Not the prompt, not the response, not
// an error. The prompt carries a merchant's own business facts and the API key
// is a shared app-level credential; §3.5.2's NEVER list covers both. The error
// path returns a CLASSIFIED code and our own sentence — the provider's body is
// read for classification and discarded.
//
// The API key is read per call from the environment, never cached in a module
// variable and never returned. There is no exported getter for it, and there is
// no generic "call Anthropic with this body" export — the only exported call
// takes a prompt and a parser, so a caller cannot smuggle a different endpoint,
// a different model or a tool definition through it (D43's escape-hatch rule).
// ─────────────────────────────────────────────────────────────────────────────

const ANTHROPIC_HOST = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";

/**
 * The model, pinned — and the override that can swap it.
 *
 * Both live in `./model`, which is PURE: the choice is read by this door AND
 * by the rows that record which model produced something, and a resolver that
 * dragged in Redis and Mongo could not be imported by either a test or a
 * client bundle. `ANTHROPIC_MODEL` is re-exported so existing importers are
 * unchanged.
 */
export { ANTHROPIC_MODEL, ANTHROPIC_HAIKU_MODEL, resolveAnthropicModel } from "./model";

export const ANTHROPIC_REQUEST_TIMEOUT_MS = 60_000;

/** Bounded so a runaway completion cannot become a runaway bill. */
export const ANTHROPIC_MAX_OUTPUT_TOKENS = 2_000;

export type AiFailureCode =
  | "not_configured"
  | "rate_limited_locally"
  | "cost_ceiling"
  | "http"
  | "network"
  | "timeout"
  | "malformed_response";

export interface AiFailure {
  ok: false;
  code: AiFailureCode;
  /** OUR sentence for a merchant. Never the provider's. */
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
  /**
   * For `malformed_response` only: a FIXED internal code saying why — cut off
   * at the ceiling, no text block, an incomplete stream, or the caller's
   * parser's own `reasonCode`. For server logs; never shown to a merchant, and
   * never the reply's text.
   */
  reason?: string;
}

export type AiResult<T> = { ok: true; value: T } | AiFailure;

export function isAnthropicConfigured(): boolean {
  return (process.env.ANTHROPIC_API_KEY ?? "").trim().length > 0;
}

const NOT_CONFIGURED_MESSAGE =
  "AI copy generation is not configured on this deployment, so nothing was generated and " +
  "nothing was charged. Your own ad text is unaffected.";

export interface AnthropicCallOptions {
  workspaceId: string;
  /** How many units to meter. One request = one unit unless stated. */
  units?: number;
  /** System prompt. Instructions only — never a merchant credential. */
  system?: string;
  /**
   * The reply-length ceiling for THIS call.
   *
   * Defaults to `ANTHROPIC_MAX_OUTPUT_TOKENS`, which is sized for a single ad's
   * copy. A caller that asks for more output must say so, and keyword
   * classification does: forty keywords each carrying a verdict, a score, a
   * funnel stage and a sentence of reasoning do not fit in an ad's worth of
   * tokens.
   *
   * GETTING THIS WRONG DOES NOT LOOK LIKE A LIMIT. The reply is cut off
   * mid-string, the JSON no longer parses, and it surfaces as
   * `malformed_response` — "the AI service returned a reply this app could not
   * read" — which points at the model instead of at this number. The provider
   * is charged for every truncated token either way.
   */
  maxOutputTokens?: number;
  /**
   * What this call was FOR, in the merchant's words, used to end a failure
   * sentence: "Nothing about your {subject} has changed."
   *
   * This client is shared — ad copy, keyword classification, negative
   * suggestions, the store niche and the seed list all come through it — and
   * every message here used to say "your ad" regardless. A merchant who pressed
   * **Analyze keywords** was told "nothing about your ad has changed", which is
   * true and completely beside the point: it names the wrong thing and reads
   * like the wrong screen reported the error.
   *
   * Defaults to `"ad"` so the existing ad-copy wording is unchanged.
   */
  subject?: string;
  /**
   * Whether the per-workspace cost ceiling REFUSES this call, or only records it.
   *
   * `"reserve"` (the default) is the gate: over the ceiling, the call does not
   * happen. `"record"` accounts the spend against the same ledger and never
   * refuses — the mechanism §3.6 already uses for "never fail a launch already
   * in progress".
   *
   * IT IS NOT A WAY TO SPEND UNWATCHED. The ledger increments either way, so
   * the figure the usage row carries — and the total the V1 access-level
   * application will be made with — is unchanged. What changes is only whether
   * a merchant is stopped mid-run.
   *
   * Defaults to `"reserve"`, so every caller that does not ask is gated exactly
   * as before.
   */
  costMode?: "reserve" | "record";
  /**
   * How long to wait for THIS call before aborting.
   *
   * Defaults to `ANTHROPIC_REQUEST_TIMEOUT_MS`, which is sized for a single ad's
   * copy — a small, fast generation. A caller that asks for a long one must say
   * so, and keyword classification does.
   *
   * GETTING THIS WRONG DOES NOT LOOK LIKE A LIMIT, it looks like an outage. The
   * abort surfaces as `timeout` — "the AI service took too long to answer" —
   * which points at Anthropic instead of at this number, and the batch comes
   * back unclassified with the provider already charged for the work it did.
   */
  timeoutMs?: number;
  /**
   * How much deliberation the model spends before answering.
   *
   * Omitted by default, so every existing caller's request body is byte-for-byte
   * what it was. Passing `"low"` is the reference's own production setting for
   * the classifier, and it is a LATENCY control rather than a quality one — see
   * `CLASSIFIER_EFFORT` at the call site for the measurement.
   */
  effort?: "low" | "medium" | "high";
}

/**
 * The Messages request body, built in one place so it can be asserted.
 *
 * ── `effort` IS SENT ONLY TO A MODEL THAT ACCEPTS IT ──
 *
 * `output_config.effort` is a 400 on a model that does not support it, not a
 * politely ignored field — which is exactly what `ASSISTANT_USE_HAIKU=true`
 * hit. The capability lives beside the model ids in `./model`, where the
 * measurement is recorded, rather than as a condition here.
 *
 * NOTHING ELSE CHANGED. On the production model the body is byte-for-byte what
 * it was: same keys, same order, `output_config` still present whenever a
 * caller asked for it.
 *
 * Exported for tests only. There is no caller outside this module — asserted —
 * so it is not the generic "call the provider with this body" escape hatch D43
 * forbids: it takes a prompt and options, never a URL, a schema or a tool.
 */
export function buildMessagesBody(
  options: Pick<AnthropicCallOptions, "effort" | "system">,
  prompt: string,
  maxOutputTokens: number,
  model = resolveAnthropicModel(),
): Record<string, unknown> {
  return {
    // RESOLVED PER CALL, never a module-scope read: the override is an
    // environment flag, and caching it at import time would make it fixed for
    // the life of the process. There is no `model` option on
    // `AnthropicCallOptions`, so this is the only thing that decides.
    model,
    max_tokens: maxOutputTokens,
    // Only when a caller asked for it AND the model takes it.
    ...(options.effort && modelSupportsEffort(model)
      ? { output_config: { effort: options.effort } }
      : {}),
    system: options.system,
    messages: [{ role: "user", content: prompt }],
  };
}

interface MeteredContext {
  apiKey: string;
  subject: string;
  maxOutputTokens: number;
  timeoutMs: number;
  /** Call immediately before the request is sent: from then on the allowance is spent. */
  markSent: () => void;
}

/**
 * THE METERING, ONCE. Steps 1, 2 and 4 of the file header — the per-workspace
 * rate limit, the gated cost reservation, and the release when (and only when)
 * the request never went out — shared by the plain and the streaming call so a
 * stream is metered exactly like any other request.
 */
async function metered<T>(options: AnthropicCallOptions, perform: (ctx: MeteredContext) => Promise<AiResult<T>>): Promise<AiResult<T>> {
  const apiKey = (process.env.ANTHROPIC_API_KEY ?? "").trim();
  if (apiKey.length === 0) {
    return { ok: false, code: "not_configured", message: NOT_CONFIGURED_MESSAGE, retryable: false };
  }

  const units = Math.max(1, Math.round(options.units ?? 1));
  const subject = options.subject ?? "ad";
  const maxOutputTokens = Math.max(1, Math.round(options.maxOutputTokens ?? ANTHROPIC_MAX_OUTPUT_TOKENS));
  const timeoutMs = Math.max(1, Math.round(options.timeoutMs ?? ANTHROPIC_REQUEST_TIMEOUT_MS));

  // ── 1. the per-workspace rate limit ─────────────────────────────────────
  const limit = await consumeRateLimit(redisRateLimitStore, {
    workspaceId: options.workspaceId,
    resource: "anthropic_call",
  });
  if (!limit.allowed) {
    return {
      ok: false,
      code: "rate_limited_locally",
      message: limit.message,
      retryable: true,
      retryAfterMs: limit.retryAfterMs,
    };
  }

  // ── 2. the per-workspace cost reservation ───────────────────────────────
  const reservation = await reserveWorkspaceCost(mongoCostLedger, {
    workspaceId: options.workspaceId,
    provider: "anthropic",
    units,
    mode: options.costMode ?? "reserve",
  });
  if (!reservation.allowed) {
    return { ok: false, code: "cost_ceiling", message: reservation.message, retryable: false };
  }

  let spent = false;
  try {
    return await perform({ apiKey, subject, maxOutputTokens, timeoutMs, markSent: () => (spent = true) });
  } finally {
    // Only when the request was never sent. A call that WAS sent consumed the
    // provider's allowance whether or not it succeeded, so refunding it would
    // understate the per-workspace figures.
    if (!spent) {
      await releaseWorkspaceCost(mongoCostLedger, {
        workspaceId: options.workspaceId,
        provider: "anthropic",
        units,
      }).catch(() => undefined);
    }
  }
}

function unreachable(err: unknown, subject: string): AiFailure {
  // The request never completed, so nothing was generated. The provider's
  // own error object is inspected for its NAME only and then dropped.
  const timedOut = err instanceof Error && /timeout|abort/i.test(err.name);
  return {
    ok: false,
    code: timedOut ? "timeout" : "network",
    message:
      "The AI service could not be reached, so nothing was generated. Nothing about " +
      `your ${subject} has changed. Try again shortly.`,
    retryable: true,
  };
}

async function refused(response: Response, subject: string): Promise<AiFailure> {
  // Read for CLASSIFICATION ONLY — the body is not logged, returned or
  // attached to anything.
  await response.text().catch(() => "");
  const retryable = response.status === 429 || response.status >= 500;
  return {
    ok: false,
    code: "http",
    message: retryable
      ? "The AI service is busy or unavailable right now, so nothing was generated. " +
        `Nothing about your ${subject} has changed. Try again shortly.`
      : "The AI service refused this request, so nothing was generated. Nothing about " +
        `your ${subject} has changed.`,
    retryable,
  };
}

// TRUNCATION IS ITS OWN FAILURE, and saying so is the difference between a
// fixable problem and a mysterious one. A reply cut off at the ceiling is
// not malformed output from the model — it is this app asking for more than
// it allowed room for, and the merchant should be told to send fewer items
// rather than left to retry an identical request that will be cut off in
// exactly the same place.
function truncated(subject: string): AiFailure {
  return {
    ok: false,
    code: "malformed_response",
    reason: "truncated_at_max_tokens",
    message:
      `The AI service's reply was longer than this app allows, so it arrived cut off and ` +
      `nothing was saved. Nothing about your ${subject} has changed. Try again with fewer ` +
      "items at once.",
    retryable: true,
  };
}

function parsed<T>(text: string, parse: (text: string) => T, subject: string): AiResult<T> {
  try {
    return { ok: true, value: parse(text) };
  } catch (err) {
    // The parser's own reason code when it gives one; never its message, which
    // for `JSON.parse` quotes a slice of the reply.
    const code = (err as { reasonCode?: unknown } | null)?.reasonCode;
    return {
      ok: false,
      code: "malformed_response",
      reason: typeof code === "string" ? code : "parse_failed",
      message:
        `The AI service returned a reply this app could not read, so nothing was saved. ` +
        `Nothing about your ${subject} has changed.`,
      retryable: true,
    };
  }
}

function headers(apiKey: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "anthropic-version": ANTHROPIC_VERSION,
    "x-api-key": apiKey,
  };
}

/**
 * Ask Claude for JSON, and hand the parsed value back.
 *
 * `parse` THROWING IS A `malformed_response`, NOT AN EXCEPTION THE CALLER SEES.
 * That is the §3.6.3 rule "enums are validated rather than coerced" made
 * mechanical: the caller's parser is where validation happens, and a model that
 * returns something unreadable produces a stated refusal rather than a
 * half-populated object.
 */
export async function callAnthropicJson<T>(
  options: AnthropicCallOptions,
  prompt: string,
  parse: (text: string) => T,
): Promise<AiResult<T>> {
  return metered(options, async ({ apiKey, subject, maxOutputTokens, timeoutMs, markSent }) => {
    let response: Response;
    try {
      markSent();
      response = await fetch(`${ANTHROPIC_HOST}/v1/messages`, {
        method: "POST",
        headers: headers(apiKey),
        body: JSON.stringify(buildMessagesBody(options, prompt, maxOutputTokens)),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return unreachable(err, subject);
    }
    if (!response.ok) return refused(response, subject);

    const payload = (await response.json()) as { stop_reason?: unknown };
    if (payload.stop_reason === "max_tokens") return truncated(subject);

    let text: string;
    try {
      text = extractText(payload);
    } catch {
      return {
        ok: false,
        code: "malformed_response",
        reason: "no_text_block",
        message:
          "The AI service returned a response this app could not read, so nothing was " +
          `generated and nothing about your ${subject} has changed.`,
        retryable: true,
      };
    }
    return parsed(text, parse, subject);
  });
}

// ── streaming ──────────────────────────────────────────────────────────────

/**
 * Anthropic's server-sent events, decoded incrementally — pure, so it can be
 * tested without the network. Only three facts are kept: text deltas, the
 * stop reason, and whether the stream reported an error. Everything else
 * (ids, usage, the provider's error body) is dropped.
 */
export class AnthropicSseDecoder {
  private buffer = "";
  text = "";
  stopReason: string | null = null;
  errored = false;
  ended = false;

  /** Feed a chunk; returns the text deltas it completed. */
  push(chunk: string): string[] {
    this.buffer += chunk;
    const deltas: string[] = [];
    let cut: number;
    while ((cut = this.buffer.indexOf("\n\n")) !== -1) {
      const event = this.buffer.slice(0, cut);
      this.buffer = this.buffer.slice(cut + 2);
      const data = event
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .join("");
      if (!data) continue;
      let json: { type?: unknown; delta?: { type?: unknown; text?: unknown; stop_reason?: unknown } };
      try {
        json = JSON.parse(data);
      } catch {
        continue;
      }
      if (json.type === "content_block_delta" && json.delta?.type === "text_delta" && typeof json.delta.text === "string") {
        this.text += json.delta.text;
        deltas.push(json.delta.text);
      } else if (json.type === "message_delta" && typeof json.delta?.stop_reason === "string") {
        this.stopReason = json.delta.stop_reason;
      } else if (json.type === "message_stop") {
        this.ended = true;
      } else if (json.type === "error") {
        this.errored = true;
      }
    }
    return deltas;
  }
}

/**
 * The SAME metered call, streamed. `onText` receives each text delta as it
 * arrives — a PREVIEW for display only. The returned result is decided on the
 * COMPLETE text exactly as `callAnthropicJson` decides it: a stream that ended
 * without `message_stop`, reported an error, or stopped at the token ceiling
 * is a failure, never a partial success.
 */
export async function streamAnthropicJson<T>(
  options: AnthropicCallOptions,
  prompt: string,
  parse: (text: string) => T,
  onText: (delta: string) => void,
): Promise<AiResult<T>> {
  return metered(options, async ({ apiKey, subject, maxOutputTokens, timeoutMs, markSent }) => {
    let response: Response;
    try {
      markSent();
      response = await fetch(`${ANTHROPIC_HOST}/v1/messages`, {
        method: "POST",
        headers: headers(apiKey),
        body: JSON.stringify({ ...buildMessagesBody(options, prompt, maxOutputTokens), stream: true }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return unreachable(err, subject);
    }
    if (!response.ok || !response.body) return refused(response, subject);

    const decoder = new AnthropicSseDecoder();
    const reader = response.body.getReader();
    const utf8 = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const delta of decoder.push(utf8.decode(value, { stream: true }))) {
          try {
            onText(delta);
          } catch {
            // A preview consumer that fails (a closed client) never fails the call.
          }
        }
      }
    } catch (err) {
      return unreachable(err, subject);
    }

    if (decoder.stopReason === "max_tokens") return truncated(subject);
    if (decoder.errored || !decoder.ended) {
      return {
        ok: false,
        code: "malformed_response",
        reason: decoder.errored ? "stream_error" : "stream_incomplete",
        message: `The AI service's reply stopped before it finished, so nothing was saved. Nothing about your ${subject} has changed. Try again.`,
        retryable: true,
      };
    }
    return parsed(decoder.text, parse, subject);
  });
}

/**
 * The concatenated text blocks of a Messages response.
 *
 * Throws on any other shape rather than returning `""` — an empty string would
 * flow into the caller's JSON parse and surface as "the model returned no
 * variants", which is a different and misleading conclusion.
 */
export function extractText(payload: unknown): string {
  const content = (payload as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) throw new Error("no content array");
  const parts = content
    .filter(
      (block): block is { type: string; text: string } =>
        block !== null &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text);
  if (parts.length === 0) throw new Error("no text block");
  return parts.join("");
}

/**
 * Parse a model's JSON reply, tolerating a code fence and nothing else.
 *
 * A fence is the one deviation worth accommodating because it is a formatting
 * habit rather than a content error. Anything else throws, which the caller
 * turns into `malformed_response` — this project does not repair a model's
 * output, it refuses it.
 */
export function parseJsonReply(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return JSON.parse(fenced ? fenced[1] : trimmed);
}
