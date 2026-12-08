import { NextResponse } from "next/server";
import { z } from "zod";
import { providerStatus } from "./route-helpers";
import { suggestLineFix, type FixField } from "./policy-fix";
import type { CopyContext } from "./context";

// Shared by the campaign-level and ad-group-level fix routes, so the two cannot
// disagree about what a suggestion request is or how it is answered.

export const fixBodySchema = z.object({
  field: z.enum(["headline", "description"]),
  index: z.number().int().min(0).max(19),
});

interface StoredIssue {
  field?: string;
  index?: number;
  text?: string;
  reason?: string;
}

/**
 * Turns a request into a suggestion — or a stated refusal. NOTHING IS WRITTEN.
 *
 * The line, and the reviewer's reason for flagging it, are read from what is
 * SAVED; the client supplies only which line. A request naming a line the saved
 * review did not flag, or one whose text has changed since it was flagged, is
 * refused: a verdict that describes text which is no longer there is not a
 * reason to rewrite what is.
 */
export async function answerFixRequest(input: {
  workspaceId: string;
  body: unknown;
  headlines: readonly string[];
  descriptions: readonly string[];
  issues: readonly StoredIssue[];
  context: CopyContext;
}): Promise<NextResponse> {
  const parsed = fixBodySchema.safeParse(input.body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Say which line to fix." }, { status: 400 });
  }
  const { field, index } = parsed.data as { field: FixField; index: number };

  const list = field === "headline" ? input.headlines : input.descriptions;
  const current = list[index];
  const issue = input.issues.find((i) => i.field === field && i.index === index);

  if (current === undefined || !issue) {
    return NextResponse.json(
      { error: "That line is not flagged in the saved review. Run the review again." },
      { status: 409 },
    );
  }
  if ((issue.text ?? "") !== current) {
    return NextResponse.json(
      {
        error:
          "This line was edited after it was reviewed, so the finding describes text that is no longer there. Run the review again.",
      },
      { status: 409 },
    );
  }

  const result = await suggestLineFix({
    workspaceId: input.workspaceId,
    field,
    index,
    headlines: input.headlines,
    descriptions: input.descriptions,
    reason: issue.reason ?? "Flagged by the policy reviewer.",
    context: input.context,
  });

  if (!result.ok) {
    if (result.kind === "provider") {
      return NextResponse.json(
        { error: result.result.message, retryable: result.result.retryable },
        { status: providerStatus(result.result.code) },
      );
    }
    // "No safe suggestion" is an answer, not an error.
    return NextResponse.json({ suggestion: null, message: result.message });
  }

  return NextResponse.json({
    suggestion: { field, index, original: result.original, replacement: result.replacement, explanation: result.explanation },
  });
}
