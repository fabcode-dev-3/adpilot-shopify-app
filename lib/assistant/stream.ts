// ─────────────────────────────────────────────────────────────────────────────
// THE ASSISTANT'S STREAM — the wire protocol, pure and client-importable.
//
// Newline-delimited JSON (`application/x-ndjson`), one event per line, each
// with a monotonically increasing `seq` — the transport the reference
// assistant uses. The rules that matter:
//
//   · `delta` IS A PREVIEW. It is the answer text as the model writes it,
//     BEFORE the grounding check. The drawer labels it as unchecked and never
//     treats it as the answer.
//   · `done` IS THE ONLY ANSWER. Its payload is byte-for-byte the non-streaming
//     JSON body. Only what `done` carries was saved, and it was checked first.
//   · `reset` retracts the preview — sent when the checked reply is not the
//     previewed text (a refused answer, a model failure, an action proposal).
//   · A stream that ends without `done` or `error` is a DISCONNECT: the preview
//     is discarded and the saved conversation is re-read. Nothing is inferred.
// ─────────────────────────────────────────────────────────────────────────────

export const ASSISTANT_STREAM_CONTENT_TYPE = "application/x-ndjson";

export type AssistantStreamEvent =
  | { type: "status"; stage: "reading" | "writing" | "checking" }
  | { type: "delta"; text: string }
  | { type: "reset" }
  | { type: "done"; payload: unknown }
  | { type: "error"; error: string; status: number };

export type SequencedEvent = AssistantStreamEvent & { seq: number };

export function encodeStreamEvent(event: SequencedEvent): string {
  return `${JSON.stringify(event)}\n`;
}

const TYPES = new Set(["status", "delta", "reset", "done", "error"]);

/** Parse one line; anything unrecognised is dropped rather than guessed at. */
export function parseStreamEvent(line: string): SequencedEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const value = JSON.parse(trimmed) as { type?: unknown; seq?: unknown };
    if (typeof value.type !== "string" || !TYPES.has(value.type) || typeof value.seq !== "number") return null;
    return value as SequencedEvent;
  } catch {
    return null;
  }
}

/** Splits a byte stream into events; a line split across chunks is held until complete. */
export class StreamEventDecoder {
  private buffer = "";
  private lastSeq = -1;

  push(chunk: string): SequencedEvent[] {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    return this.accept(lines);
  }

  flush(): SequencedEvent[] {
    const rest = this.buffer;
    this.buffer = "";
    return this.accept([rest]);
  }

  private accept(lines: string[]): SequencedEvent[] {
    const out: SequencedEvent[] = [];
    for (const line of lines) {
      const event = parseStreamEvent(line);
      // Out-of-order or replayed events are ignored, never re-applied.
      if (event && event.seq > this.lastSeq) {
        this.lastSeq = event.seq;
        out.push(event);
      }
    }
    return out;
  }
}

// ── the answer text inside the model's JSON, as it arrives ─────────────────

const ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/**
 * The value of `"answer"` in a PARTIAL JSON reply (`{"answer": "…`), decoded
 * so far. A half-received escape (`\` or `\u00`) is held back, never shown as
 * garbage. `complete` is true once the closing quote has arrived.
 */
export function extractPartialAnswer(raw: string): { text: string; complete: boolean } {
  const key = /"answer"\s*:\s*"/.exec(raw);
  if (!key) return { text: "", complete: false };
  let i = key.index + key[0].length;
  let text = "";
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"') return { text, complete: true };
    if (ch !== "\\") {
      text += ch;
      i += 1;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) break;
    if (next === "u") {
      const hex = raw.slice(i + 2, i + 6);
      if (hex.length < 4) break;
      if (!/^[0-9a-f]{4}$/i.test(hex)) return { text, complete: false };
      text += String.fromCharCode(parseInt(hex, 16));
      i += 6;
      continue;
    }
    if (!(next in ESCAPES)) return { text, complete: false };
    text += ESCAPES[next];
    i += 2;
  }
  return { text, complete: false };
}
