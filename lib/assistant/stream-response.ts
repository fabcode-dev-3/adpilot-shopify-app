import { ASSISTANT_STREAM_CONTENT_TYPE, encodeStreamEvent, type AssistantStreamEvent } from "./stream";

// ─────────────────────────────────────────────────────────────────────────────
// A TURN AS AN NDJSON RESPONSE. The route has already authorized the workspace
// and validated the body; this only carries events.
//
//   · events from the turn (`status`, `delta`, `reset`) are forwarded as they
//     happen, each with the next `seq`;
//   · the turn's final body becomes ONE `done` (success) or `error` (failure) —
//     the same body and status the JSON route returns;
//   · a throw becomes a generic `error`: no stack, no provider text;
//   · a client that goes away does not stop the turn — the question and the
//     CHECKED answer are still saved, and the next load shows them.
// ─────────────────────────────────────────────────────────────────────────────

export function wantsStream(request: Request): boolean {
  return (request.headers.get("accept") ?? "").includes(ASSISTANT_STREAM_CONTENT_TYPE);
}

export function streamTurnResponse(
  run: (sink: (event: AssistantStreamEvent) => void) => Promise<{ status: number; body: Record<string, unknown> }>,
): Response {
  const encoder = new TextEncoder();
  let seq = 0;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: AssistantStreamEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(encodeStreamEvent({ ...event, seq: seq++ } as never)));
        } catch {
          closed = true;
        }
      };
      try {
        const result = await run(send);
        if (result.status >= 200 && result.status < 300) send({ type: "done", payload: result.body });
        else send({ type: "error", error: String(result.body.error ?? "The message could not be sent."), status: result.status });
      } catch {
        send({ type: "error", error: "Something went wrong while answering. Your question is saved — try again.", status: 500 });
      } finally {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // already closed by the client
          }
        }
      }
    },
    cancel() {
      closed = true;
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": ASSISTANT_STREAM_CONTENT_TYPE, "cache-control": "no-store", "x-accel-buffering": "no" },
  });
}
