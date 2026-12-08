import { callAnthropicJson, streamAnthropicJson, type AiResult } from "../../ai/anthropic";
import { parseAssistantReply } from "./reply";

// ─────────────────────────────────────────────────────────────────────────────
// THE ASSISTANT'S MODEL PORT. The only assistant module that reaches the model,
// and it does so through the project's ONE metered door (`lib/ai/anthropic.ts`):
// per-workspace rate limit → per-workspace cost reservation (gated, not just
// recorded) → the request with a hard timeout → classified failure. No SDK, no
// logging, no tool definitions — the door accepts a prompt and a parser only.
//
// A port so the conversation flow is testable without the network: tests inject
// a fake; production uses `anthropicAssistantModel`.
// ─────────────────────────────────────────────────────────────────────────────

export interface AssistantModelRequest {
  workspaceId: string;
  system: string;
  prompt: string;
}

export type AssistantModel = (request: AssistantModelRequest) => Promise<AiResult<unknown>>;

/** Room for a few paragraphs, not an essay — a runaway answer is a runaway bill. */
export const ASSISTANT_MAX_OUTPUT_TOKENS = 2_400;
/** Well under the routes' 120-second `maxDuration`, so this — not the platform — ends a slow reply. */
export const ASSISTANT_TIMEOUT_MS = 45_000;

export const anthropicAssistantModel: AssistantModel = (request) =>
  callAnthropicJson(
    {
      workspaceId: request.workspaceId,
      system: request.system,
      subject: "business",
      maxOutputTokens: ASSISTANT_MAX_OUTPUT_TOKENS,
      timeoutMs: ASSISTANT_TIMEOUT_MS,
      costMode: "reserve",
    },
    request.prompt,
    parseAssistantReply,
  );

/**
 * The streaming variant of the same door (`streamAnthropicJson`). `onText`
 * receives raw text deltas — the model's JSON as it is written — for a PREVIEW
 * only; the result is decided on the complete reply, exactly as the plain port.
 */
export type AssistantStreamModel = (request: AssistantModelRequest, onText: (delta: string) => void) => Promise<AiResult<unknown>>;

export const anthropicAssistantStreamModel: AssistantStreamModel = (request, onText) =>
  streamAnthropicJson(
    {
      workspaceId: request.workspaceId,
      system: request.system,
      subject: "business",
      maxOutputTokens: ASSISTANT_MAX_OUTPUT_TOKENS,
      timeoutMs: ASSISTANT_TIMEOUT_MS,
      costMode: "reserve",
    },
    request.prompt,
    parseAssistantReply,
    onText,
  );
