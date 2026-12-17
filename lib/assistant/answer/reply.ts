// ─────────────────────────────────────────────────────────────────────────────
// READING THE ASSISTANT MODEL'S REPLY. Pure.
//
// ── THE BUG THIS EXISTS FOR ──
//
// The prompt asks for `{"answer": "..."}`, and the answer quotes campaign names
// — `Your Meta campaign "Test-meta" is paused`. Models regularly write those
// quotes UNESCAPED inside the JSON string. The reply is then not valid JSON, the
// shared `parseJsonReply` throws, and a correct, checkable answer reached the
// merchant as "The AI service returned a reply AutoAds AI could not read" —
// reproduced against the live model on the exact failing turns (a Meta ad-set
// count, "which campaign is live"), 2026-09-25. Nothing in the answer was wrong;
// only its envelope was.
//
// ── WHAT IS ACCEPTED, IN ORDER ──
//
//  1. Valid JSON (optionally in a ```json fence) — exactly as before, so the
//     action reply `{"answer", "action"}` is read unchanged.
//  2. The ONE-KEY answer envelope whose only fault is unescaped quotes: the
//     text between `{"answer": "` and the final `"}`, with JSON escapes decoded.
//     This READS what the model wrote; it does not repair or rewrite it. It is
//     refused when the text looks like it holds a second key, because then the
//     boundary between the answer and the rest cannot be known.
//  3. Plain text with no JSON at all — the answer itself.
//
// Whatever is returned still goes through `checkAnswer` (numbers, dates, ids,
// acted-claims); nothing here decides that an answer is safe to show.
//
// Anything else THROWS a `ReplyUnreadable` carrying a fixed reason code, which
// the metered door records so the server log says WHY — never the reply text.
// ─────────────────────────────────────────────────────────────────────────────

export type ReplyUnreadableReason =
  | "empty_reply"
  | "not_an_object"
  | "json_syntax"
  | "json_ambiguous_keys";

export class ReplyUnreadable extends Error {
  readonly reasonCode: ReplyUnreadableReason;
  constructor(reason: ReplyUnreadableReason) {
    super(reason);
    this.name = "ReplyUnreadable";
    this.reasonCode = reason;
  }
}

const FENCE = /^```[a-z]*\s*([\s\S]*?)\s*```$/i;
const ANSWER_ENVELOPE = /^\{\s*"answer"\s*:\s*"([\s\S]*)"\s*\}$/;
/** `", "someKey":` — the shape of a second member, which makes the boundary unknowable. */
const SECOND_KEY = /"\s*,\s*"[A-Za-z_][A-Za-z0-9_]*"\s*:/;

const ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** JSON string escapes decoded; a bare quote (the reason we are here) is kept as written. */
function decodeJsonStringBody(body: string): string {
  let out = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = body[i + 1];
    if (next === "u" && /^[0-9a-f]{4}$/i.test(body.slice(i + 2, i + 6))) {
      out += String.fromCharCode(parseInt(body.slice(i + 2, i + 6), 16));
      i += 5;
    } else if (next !== undefined && next in ESCAPES) {
      out += ESCAPES[next];
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

export function parseAssistantReply(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new ReplyUnreadable("empty_reply");
  const body = (FENCE.exec(trimmed)?.[1] ?? trimmed).trim();
  if (body.length === 0) throw new ReplyUnreadable("empty_reply");

  if (body.startsWith("{") || body.startsWith("[")) {
    try {
      const value: unknown = JSON.parse(body);
      if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ReplyUnreadable("not_an_object");
      return value;
    } catch (err) {
      if (err instanceof ReplyUnreadable) throw err;
    }
    if (body.startsWith("[")) throw new ReplyUnreadable("not_an_object");
    // A broken object that looks like it has more than one member cannot be
    // split safely, so it is refused rather than guessed at.
    if (SECOND_KEY.test(body)) throw new ReplyUnreadable("json_ambiguous_keys");
    const envelope = ANSWER_ENVELOPE.exec(body);
    if (!envelope) throw new ReplyUnreadable("json_syntax");
    return { answer: decodeJsonStringBody(envelope[1]) };
  }

  // No envelope at all: the reply IS the answer.
  return { answer: body };
}
