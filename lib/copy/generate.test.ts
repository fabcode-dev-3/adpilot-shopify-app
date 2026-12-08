import { test } from "node:test";
import assert from "node:assert/strict";

import {
  generateAdCopy,
  draftCandidates,
  parseDraftLines,
  parseRepair,
  HEADLINE_BATCH_SIZE,
  HEADLINE_BATCH_COUNT,
  HEADLINE_BATCH_MAX_OUTPUT_TOKENS,
  DESCRIPTION_MAX_OUTPUT_TOKENS,
  DRAFT_EFFORT,
  findGroundingDefects,
  buildRepairTargets,
  MAX_ATTEMPTS,
  type GenerationPorts,
} from "./generate";
import { parseReview } from "./policy-review";
import { buildCopyContext, type CopyContextInput } from "./context";
import { performanceCheckKeys } from "./policy-checks";
import { RSA_TARGET_HEADLINES, RSA_TARGET_DESCRIPTIONS, DESCRIPTION_DRAFT_COUNT } from "./draft";
import type { AiResult } from "../ai/anthropic";

// ── fixtures ────────────────────────────────────────────────────────────────

function context(partial: Partial<CopyContextInput> = {}) {
  return buildCopyContext({
    businessKind: "ecommerce",
    campaignType: "rsa",
    objective: "sales",
    storeLabel: "example.com",
    products: [{ name: "Canvas Print", description: "Printed on archival canvas." }],
    keywords: [{ text: "canvas wall art" }],
    ...partial,
  });
}

/**
 * Thirty distinct headlines, handed out ten per batch.
 *
 * Sliced BY BATCH so the three parallel calls return different lines, which is
 * what the real angle slices achieve. Returning the same ten from every batch
 * would leave the set at ten after dedupe and every count test would fail for
 * the wrong reason.
 */
const HEADLINE_OPENERS = [
  "Shop", "Browse", "Discover", "Choose", "Find", "Order", "See", "Pick", "View", "Explore",
  "Frame", "Hang", "Style", "Gift", "Collect", "Print", "Design", "Refresh", "Brighten", "Transform",
  "Compare", "Select", "Enjoy", "Own", "Display", "Match", "Create", "Upgrade", "Decorate", "Arrange",
];

function headlineBatch(batch: number, count = HEADLINE_BATCH_SIZE): string[] {
  return HEADLINE_OPENERS.slice((batch - 1) * count, batch * count).map(
    (word, i) => `${word} Canvas Art ${(batch - 1) * count + i + 1}`,
  );
}

function descriptionSet(count = DESCRIPTION_DRAFT_COUNT): string[] {
  const openers = ["Archival", "Printed", "Ready", "Choose", "Framed", "Delivered", "Designed", "Made"];
  return openers
    .slice(0, count)
    .map((word, i) => `${word} canvas art for real walls, option ${i + 1} of the range.`);
}

function headlineReply(lines: string[]): string {
  return JSON.stringify({ headlines: lines });
}

function descriptionReply(lines: string[] = descriptionSet()): string {
  return JSON.stringify({ descriptions: lines });
}

function reviewReply(
  overrides: { issues?: unknown[]; failed?: string[]; summary?: string } = {},
): string {
  return JSON.stringify({
    issues: overrides.issues ?? [],
    summary: overrides.summary ?? "Clean pass.",
    qualityRating: "strong",
    qualityReasoning: "Reads well.",
    performanceChecks: performanceCheckKeys().map((check) => ({
      check,
      passed: !(overrides.failed ?? []).includes(check),
      note: "Note.",
    })),
  });
}

type Role = "headlines" | "descriptions" | "review" | "repair";

/** Which call this prompt is. The batches run in PARALLEL, so order tells us nothing. */
function roleOf(prompt: string): Role {
  if (prompt.includes("fixing specific lines")) return "repair";
  if (prompt.includes("POLICY compliance reviewer")) return "review";
  if (prompt.includes("writing HEADLINES")) return "headlines";
  if (prompt.includes("writing the DESCRIPTIONS")) return "descriptions";
  throw new Error(`unrecognised prompt: ${prompt.slice(0, 80)}`);
}

interface Script {
  /** Called per headline batch, with the batch number read from its own prompt. */
  headlines?: (batch: number, attempt: number) => string;
  descriptions?: (attempt: number) => string;
  review?: (n: number) => string;
  repair?: (n: number) => string;
}

interface Recorder {
  prompts: string[];
  roles: Role[];
  options: Record<string, unknown>[];
  count(role: Role): number;
}

/**
 * A ports double that answers BY ROLE rather than by call order.
 *
 * The drafter now issues its batches concurrently, so a positional script would
 * hand a review reply to a headline parser depending on how the promises
 * happened to settle. Dispatching on the prompt is what the real system does
 * too — each call carries its own instructions.
 *
 * The real parser still runs on every fixture, so a malformed fixture fails
 * exactly the way a malformed reply would.
 */
function ports(script: Script = {}): GenerationPorts & Recorder {
  const prompts: string[] = [];
  const roles: Role[] = [];
  const options: Record<string, unknown>[] = [];
  const seen: Record<Role, number> = { headlines: 0, descriptions: 0, review: 0, repair: 0 };
  const attempts = { headlines: 0 };

  return {
    prompts,
    roles,
    options,
    count: (role: Role) => roles.filter((r) => r === role).length,
    callAi: (async (callOptions, prompt, parse) => {
      const role = roleOf(prompt);
      prompts.push(prompt);
      roles.push(role);
      options.push(callOptions as unknown as Record<string, unknown>);
      seen[role] += 1;

      let reply: string;
      if (role === "headlines") {
        const batch = Number(/THIS IS BATCH (\d+) OF/.exec(prompt)?.[1] ?? 1);
        if (batch === 1) attempts.headlines += 1;
        reply = script.headlines
          ? script.headlines(batch, attempts.headlines)
          : headlineReply(headlineBatch(batch));
      } else if (role === "descriptions") {
        reply = script.descriptions ? script.descriptions(seen.descriptions) : descriptionReply();
      } else if (role === "review") {
        reply = script.review ? script.review(seen.review) : reviewReply();
      } else {
        reply = script.repair ? script.repair(seen.repair) : JSON.stringify({ lines: [] });
      }

      try {
        return { ok: true, value: parse(reply) } as AiResult<unknown>;
      } catch {
        return {
          ok: false,
          code: "malformed_response",
          message: "unreadable",
          retryable: true,
        } as AiResult<unknown>;
      }
    }) as GenerationPorts["callAi"],
  };
}

/** Calls per attempt: one per headline batch, one for descriptions, one review. */
const CALLS_PER_ATTEMPT = HEADLINE_BATCH_COUNT + 2;

function refusingPorts(code: "cost_ceiling" | "rate_limited_locally" | "timeout"): GenerationPorts {
  return {
    callAi: (async () => ({
      ok: false,
      code,
      message: "refused",
      retryable: code !== "cost_ceiling",
    })) as GenerationPorts["callAi"],
  };
}

// ── the happy path ──────────────────────────────────────────────────────────

test("a clean draft produces exactly 15 headlines and 4 descriptions", async () => {
  const result = await generateAdCopy({ workspaceId: "ws", context: context() }, ports());
  assert.equal(result.ok, true);
  assert.equal(result.headlines.length, RSA_TARGET_HEADLINES);
  assert.equal(result.descriptions.length, RSA_TARGET_DESCRIPTIONS);
  assert.equal(result.policy.policyStatus, "passed");
  assert.equal(result.attempts, 1);
});

test("a clean first attempt stops the loop rather than spending the budget", async () => {
  const p = ports();
  await generateAdCopy({ workspaceId: "ws", context: context() }, p);
  assert.equal(p.prompts.length, CALLS_PER_ATTEMPT);
});

test("the copy is never longer than Google allows", async () => {
  const result = await generateAdCopy({ workspaceId: "ws", context: context() }, ports());
  assert.ok(result.headlines.every((h) => [...h].length <= 30));
  assert.ok(result.descriptions.every((d) => [...d].length <= 90));
});

// ── batching: the response-size fix ─────────────────────────────────────────

test("headlines are drafted in batches, never in one reply", async () => {
  const p = ports();
  await generateAdCopy({ workspaceId: "ws", context: context() }, p);
  assert.equal(p.count("headlines"), HEADLINE_BATCH_COUNT);
  assert.equal(p.count("descriptions"), 1);
});

test("each batch asks for a fraction of the set, and the over-draw is preserved", async () => {
  const p = ports();
  await generateAdCopy({ workspaceId: "ws", context: context() }, p);
  const headlinePrompts = p.prompts.filter((_, i) => p.roles[i] === "headlines");
  assert.ok(headlinePrompts.every((prompt) => prompt.includes(`Write ${HEADLINE_BATCH_SIZE} unique headlines`)));
  // Still 30 candidates for a 15-line set — the margin that lets a bad line be
  // dropped rather than cut is unchanged.
  assert.equal(HEADLINE_BATCH_SIZE * HEADLINE_BATCH_COUNT, 30);
});

test("every batch is given a ceiling far above its own answer", async () => {
  const p = ports();
  await generateAdCopy({ workspaceId: "ws", context: context() }, p);
  p.options.forEach((options, i) => {
    if (p.roles[i] === "headlines") {
      assert.equal(options.maxOutputTokens, HEADLINE_BATCH_MAX_OUTPUT_TOKENS);
    }
    if (p.roles[i] === "descriptions") {
      assert.equal(options.maxOutputTokens, DESCRIPTION_MAX_OUTPUT_TOKENS);
    }
  });
});

test("the drafter bounds its deliberation, because thinking shares the output ceiling", async () => {
  const p = ports();
  await generateAdCopy({ workspaceId: "ws", context: context() }, p);
  p.options.forEach((options, i) => {
    if (p.roles[i] === "headlines" || p.roles[i] === "descriptions") {
      assert.equal(options.effort, DRAFT_EFFORT);
    }
  });
});

test("no single draft call asks for both headlines and descriptions", async () => {
  const p = ports();
  await generateAdCopy({ workspaceId: "ws", context: context() }, p);
  p.prompts.forEach((prompt, i) => {
    if (p.roles[i] !== "headlines" && p.roles[i] !== "descriptions") return;
    const asksBoth = prompt.includes('"headlines"') && prompt.includes('"descriptions"');
    assert.equal(asksBoth, false, "a batch asking for both is what overran the ceiling");
  });
});

test("batches are aggregated into one candidate set", async () => {
  const drafted = await draftCandidates("ws", context(), "", ports());
  assert.equal(drafted.headlines.length, HEADLINE_BATCH_SIZE * HEADLINE_BATCH_COUNT);
  assert.equal(drafted.descriptions.length, DESCRIPTION_DRAFT_COUNT);
  assert.deepEqual(drafted.failures, []);
  // Aggregation must not collapse the batches into each other.
  assert.equal(new Set(drafted.headlines).size, drafted.headlines.length);
});

test("a batch that fails degrades the attempt rather than failing it", async () => {
  // Batch 2 comes back truncated; the other two still fill a 15-headline set.
  const p = ports({ headlines: (batch) => (batch === 2 ? "cut off mid-" : headlineReply(headlineBatch(batch))) });
  const result = await generateAdCopy({ workspaceId: "ws", context: context() }, p);
  assert.equal(result.ok, true);
  assert.equal(result.headlines.length, RSA_TARGET_HEADLINES);
});

test("a failed batch is reported rather than swallowed", async () => {
  const drafted = await draftCandidates(
    "ws",
    context(),
    "",
    ports({ headlines: (batch) => (batch === 2 ? "not json" : headlineReply(headlineBatch(batch))) }),
  );
  assert.equal(drafted.failures.length, 1);
  assert.equal(drafted.headlines.length, HEADLINE_BATCH_SIZE * 2);
});

test("every batch failing leaves the run with nothing and refuses", async () => {
  const result = await generateAdCopy(
    { workspaceId: "ws", context: context() },
    ports({ headlines: () => "not json", descriptions: () => "not json" }),
  );
  assert.equal(result.ok, false);
  assert.deepEqual(result.headlines, []);
});

test("a truncated reply is never parsed into a partial set", () => {
  // The client refuses `stop_reason: "max_tokens"` upstream, so this parser only
  // ever sees a complete body — and a cut-off one is unreadable JSON anyway.
  assert.throws(() => parseDraftLines('{"headlines": ["One", "Tw', "headlines"));
  assert.throws(() => parseDraftLines('{"headlines": []}', "headlines"));
});

// ── refusing rather than saving a short set ─────────────────────────────────

test("a set that never fills is REFUSED, not saved short", async () => {
  const result = await generateAdCopy(
    { workspaceId: "ws", context: context() },
    ports({ headlines: (batch) => headlineReply(headlineBatch(batch, 2)) }),
  );
  assert.equal(result.ok, false);
  assert.equal(result.refusal?.code, "incomplete");
  assert.ok(/Nothing was saved, and nothing was invented/.test(result.refusal?.message ?? ""));
});

test("nothing is invented to reach fifteen", async () => {
  const result = await generateAdCopy(
    { workspaceId: "ws", context: context() },
    ports({ headlines: (batch) => headlineReply(headlineBatch(batch, 2)) }),
  );
  assert.ok(result.headlines.length < RSA_TARGET_HEADLINES);
  assert.equal(result.ok, false);
});

test("the retry budget is bounded", async () => {
  const p = ports({ headlines: (batch) => headlineReply(headlineBatch(batch, 2)) });
  await generateAdCopy({ workspaceId: "ws", context: context() }, p);
  // Three attempts of drafting, and the review only on the last one.
  assert.equal(p.count("headlines"), MAX_ATTEMPTS * HEADLINE_BATCH_COUNT);
  assert.equal(p.count("descriptions"), MAX_ATTEMPTS);
  assert.equal(p.prompts.length, MAX_ATTEMPTS * (HEADLINE_BATCH_COUNT + 1) + 1);
});

// ── the expensive call runs once, not once per attempt ──────────────────────

test("a draft with deterministic defects is NOT sent for a policy review", async () => {
  // Short drafts are discarded by counting alone. Reviewing one costs the
  // slowest call in the pipeline to grade a set already known to be unusable.
  const p = ports({ headlines: (batch) => headlineReply(headlineBatch(batch, 2)) });
  await generateAdCopy({ workspaceId: "ws", context: context() }, p);
  // Exactly one — the last attempt, so a failing run still has a real verdict.
  assert.equal(p.count("review"), 1);
});

test("a clean first draft is reviewed once and stops", async () => {
  const p = ports();
  const result = await generateAdCopy({ workspaceId: "ws", context: context() }, p);
  assert.equal(result.ok, true);
  assert.equal(p.count("review"), 1);
  assert.equal(p.prompts.length, CALLS_PER_ATTEMPT);
});

test("the run reports where its time went", async () => {
  const p = ports();
  const result = await generateAdCopy({ workspaceId: "ws", context: context() }, p);
  assert.ok(result.timings.calls > 0);
  assert.ok(result.timings.stages.some((stage) => stage.stage === "draft:all"));
  assert.ok(result.timings.stages.some((stage) => stage.stage === "review"));
  // Labels and numbers only — never prompt or reply content.
  assert.ok(
    result.timings.stages.every(
      (stage) => typeof stage.ms === "number" && /^[a-z:-]+$/.test(stage.stage),
    ),
  );
});

// ── regenerating one field costs one field's work ───────────────────────────

const SAVED = {
  headlines: Array.from({ length: RSA_TARGET_HEADLINES }, (_, i) => `Saved headline ${i + 1}`),
  descriptions: Array.from({ length: RSA_TARGET_DESCRIPTIONS }, (_, i) => `Saved description ${i + 1}.`),
};

test("regenerating headlines makes NO description call", async () => {
  const p = ports();
  const result = await generateAdCopy(
    { workspaceId: "ws", context: context(), field: "headlines", existing: SAVED },
    p,
  );
  assert.equal(result.ok, true);
  assert.equal(p.count("descriptions"), 0);
  assert.equal(p.count("headlines"), HEADLINE_BATCH_COUNT);
});

test("regenerating headlines keeps the saved descriptions untouched", async () => {
  const result = await generateAdCopy(
    { workspaceId: "ws", context: context(), field: "headlines", existing: SAVED },
    ports(),
  );
  assert.deepEqual(result.descriptions, SAVED.descriptions);
  assert.notDeepEqual(result.headlines, SAVED.headlines);
});

test("regenerating descriptions makes NO headline call and keeps the headlines", async () => {
  const p = ports();
  const result = await generateAdCopy(
    { workspaceId: "ws", context: context(), field: "descriptions", existing: SAVED },
    p,
  );
  assert.equal(result.ok, true);
  assert.equal(p.count("headlines"), 0);
  assert.equal(p.count("descriptions"), 1);
  assert.deepEqual(result.headlines, SAVED.headlines);
});

test("a scoped run is judged on its own field, not the one it carried", async () => {
  // Three saved descriptions is valid copy a merchant may have written by hand.
  // A headline rewrite must not be refused for it.
  const result = await generateAdCopy(
    {
      workspaceId: "ws",
      context: context(),
      field: "headlines",
      existing: { headlines: SAVED.headlines, descriptions: SAVED.descriptions.slice(0, 3) },
    },
    ports(),
  );
  assert.equal(result.ok, true);
  assert.equal(result.descriptions.length, 3);
});

// ── a deterministic failure is not retried three times ──────────────────────

test("the same non-recoverable failure twice ends the run", async () => {
  let calls = 0;
  const result = await generateAdCopy(
    { workspaceId: "ws", context: context() },
    {
      callAi: (async () => {
        calls += 1;
        // Retryable by classification, but identical every time — a model that
        // cannot produce readable JSON will not start on attempt three.
        return { ok: false, code: "malformed_response", message: "unreadable", retryable: true };
      }) as GenerationPorts["callAi"],
    },
  );
  assert.equal(result.ok, false);
  // Two attempts' worth of batches, not three.
  assert.equal(calls, (HEADLINE_BATCH_COUNT + 1) * 2);
});

// ── retry feedback ──────────────────────────────────────────────────────────

test("a failed attempt feeds its own defects back into the next prompt", async () => {
  const p = ports({ headlines: (batch) => headlineReply(headlineBatch(batch, 2)) });
  await generateAdCopy({ workspaceId: "ws", context: context() }, p);
  const second = p.prompts.filter((_, i) => p.roles[i] === "headlines")[HEADLINE_BATCH_COUNT];
  assert.ok(/YOUR PREVIOUS DRAFT HAD THE FOLLOWING DEFECTS/.test(second));
  assert.ok(/COUNT \(must fix\)/.test(second));
});

test("feedback reaches every batch, not just the first", async () => {
  const p = ports({ headlines: (batch) => headlineReply(headlineBatch(batch, 2)) });
  await generateAdCopy({ workspaceId: "ws", context: context() }, p);
  const secondAttempt = p.prompts
    .filter((_, i) => p.roles[i] === "headlines")
    .slice(HEADLINE_BATCH_COUNT, HEADLINE_BATCH_COUNT * 2);
  assert.equal(secondAttempt.length, HEADLINE_BATCH_COUNT);
  assert.ok(secondAttempt.every((prompt) => /YOUR PREVIOUS DRAFT HAD/.test(prompt)));
});

test("a review's required-check failure drives another attempt", async () => {
  const p = ports({ review: () => reviewReply({ failed: ["differentiation"] }) });
  const result = await generateAdCopy({ workspaceId: "ws", context: context() }, p);
  assert.equal(p.count("review"), MAX_ATTEMPTS);
  assert.ok(/REQUIRED FIXES/.test(p.prompts.filter((_, i) => p.roles[i] === "headlines")[HEADLINE_BATCH_COUNT]));
  assert.equal(result.policy.policyStatus, "needs_revision");
});

test("an advisory check failing does NOT drive another attempt", async () => {
  const p = ports({ review: () => reviewReply({ failed: ["cta_clarity"] }) });
  const result = await generateAdCopy({ workspaceId: "ws", context: context() }, p);
  assert.equal(p.prompts.length, CALLS_PER_ATTEMPT);
  assert.equal(result.policy.policyStatus, "passed");
});

// ── grounding ───────────────────────────────────────────────────────────────

test("an ungrounded claim is found deterministically, whatever the reviewer says", () => {
  const issues = findGroundingDefects(
    { headlines: ["Free Shipping On All Art"], descriptions: [] },
    context(),
  );
  assert.equal(issues.length, 1);
  assert.equal(issues[0].kind, "unsupported_policy_claim");
  assert.equal(issues[0].field, "headline 1");
});

test("a services campaign's price claim is a defect even with a clean review", () => {
  const issues = findGroundingDefects(
    { headlines: ["Shopify Builds From $999"], descriptions: [] },
    context({
      businessKind: "services",
      landingPage: { url: "https://x.example.com", title: null, text: "Packages from $999." },
    }),
  );
  assert.ok(issues.some((i) => i.phrase.includes("$999")));
});

test("a term the campaign excludes is a defect", () => {
  const issues = findGroundingDefects(
    { headlines: ["Wholesale Dropshipping Art"], descriptions: [] },
    context({ negatives: ["wholesale dropshipping"] }),
  );
  assert.ok(issues.some((i) => i.phrase === "wholesale dropshipping"));
});

test("a surviving claim flags the copy for manual review and warns", async () => {
  const result = await generateAdCopy(
    { workspaceId: "ws", context: context() },
    ports({
      headlines: (batch) =>
        headlineReply(batch === 1 ? ["Free Shipping Always", ...headlineBatch(1).slice(1)] : headlineBatch(batch)),
      repair: () => JSON.stringify({ lines: ["Free Shipping Always"] }),
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.policy.policyStatus, "manual_review");
  assert.ok(result.warnings.some((w) => /unsupported claim/i.test(w)));
});

// ── the repair pass ─────────────────────────────────────────────────────────

test("a repair that fixes the claim is adopted", async () => {
  const result = await generateAdCopy(
    { workspaceId: "ws", context: context() },
    ports({
      headlines: (batch) =>
        headlineReply(batch === 1 ? ["Free Shipping Always", ...headlineBatch(1).slice(1)] : headlineBatch(batch)),
      repair: () => JSON.stringify({ lines: ["Archival Canvas Prints"] }),
    }),
  );
  assert.ok(!result.headlines.includes("Free Shipping Always"));
  assert.ok(result.headlines.includes("Archival Canvas Prints"));
  assert.ok(result.warnings.some((w) => /were rewritten/.test(w)));
});

test("a repair that swaps one defect for another is discarded", async () => {
  const result = await generateAdCopy(
    { workspaceId: "ws", context: context() },
    ports({
      headlines: (batch) =>
        headlineReply(batch === 1 ? ["Free Shipping Always", ...headlineBatch(1).slice(1)] : headlineBatch(batch)),
      repair: () => JSON.stringify({ lines: ["30-Day Money-Back Deal"] }),
    }),
  );
  assert.ok(!result.headlines.includes("30-Day Money-Back Deal"));
  assert.ok(result.headlines.includes("Free Shipping Always"));
});

test("repair targets merge a line flagged by both checks into one entry", () => {
  const targets = buildRepairTargets(
    { headlines: ["Best Free Shipping"], descriptions: [] },
    [{ kind: "unsupported_policy_claim", phrase: "free shipping", field: "headline 1", message: "No policy." }],
    [{ field: "headline", index: 0, text: "Best Free Shipping", reason: "Superlative.", severity: "block" }],
  );
  assert.equal(targets.length, 1);
  assert.equal(targets[0].problems.length, 2);
});

// ── provider refusals ───────────────────────────────────────────────────────

test("a cost ceiling refuses the run and says nothing was written", async () => {
  const result = await generateAdCopy({ workspaceId: "ws", context: context() }, refusingPorts("cost_ceiling"));
  assert.equal(result.ok, false);
  assert.equal(result.refusal?.code, "provider");
  assert.equal(result.refusal?.failure, "cost_ceiling");
  assert.deepEqual(result.headlines, []);
});

test("a non-retryable refusal does not burn the whole attempt budget", async () => {
  let calls = 0;
  const result = await generateAdCopy(
    { workspaceId: "ws", context: context() },
    {
      callAi: (async () => {
        calls += 1;
        return { ok: false, code: "cost_ceiling", message: "no", retryable: false };
      }) as GenerationPorts["callAi"],
    },
  );
  // One attempt's batches go out together; the run then stops rather than
  // spending two more attempts on a ceiling that will not clear.
  assert.equal(calls, HEADLINE_BATCH_COUNT + 1);
  assert.equal(result.ok, false);
});

test("an unreadable review holds the copy rather than passing it", async () => {
  const result = await generateAdCopy(
    { workspaceId: "ws", context: context() },
    ports({ review: () => "not json at all" }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.policy.policyStatus, "manual_review");
  assert.ok(/could not run/.test(result.policy.policySummary));
});

// ── parsers validate rather than coerce ─────────────────────────────────────

test("a draft missing its array is malformed, not an empty set", () => {
  assert.throws(() => parseDraftLines("{}", "headlines"));
  assert.throws(() => parseDraftLines('{"headlines":"nope"}', "headlines"));
});

test("a fenced draft is read, because a fence is a formatting habit", () => {
  assert.deepEqual(parseDraftLines('```json\n{"headlines":["One"]}\n```', "headlines"), ["One"]);
});

test("a non-string entry in a draft is dropped rather than coerced", () => {
  assert.deepEqual(parseDraftLines('{"headlines":["One",5,null]}', "headlines"), ["One"]);
});

test("a repair reply without lines is malformed", () => {
  assert.throws(() => parseRepair("{}", 1));
});

test("review issue text is filled from OUR array, never from the model", () => {
  const review = parseReview(
    JSON.stringify({
      issues: [{ field: "headline", index: 0, reason: "Superlative.", severity: "block", text: "something else" }],
      summary: "x",
      qualityRating: "weak",
      qualityReasoning: "y",
      performanceChecks: [],
    }),
    ["The Real Headline"],
    [],
  );
  assert.equal(review.issues[0].text, "The Real Headline");
});

test("a review index outside the set becomes a set-level finding, not an invention", () => {
  const review = parseReview(
    JSON.stringify({ issues: [{ field: "headline", index: 99, reason: "x", severity: "block" }] }),
    ["One"],
    [],
  );
  assert.equal(review.issues[0].text, "");
});

test("an omitted performance check defaults to passed and says it was not evaluated", () => {
  const review = parseReview(JSON.stringify({ issues: [] }), [], []);
  assert.equal(review.performanceChecks.length, performanceCheckKeys().length);
  assert.ok(review.performanceChecks.every((c) => c.passed));
  assert.ok(review.performanceChecks.every((c) => /Not evaluated/.test(c.note)));
});

// ── warnings ────────────────────────────────────────────────────────────────

test("a business with no published policies is told why no promise could be made", async () => {
  const result = await generateAdCopy({ workspaceId: "ws", context: context() }, ports());
  assert.ok(result.warnings.some((w) => /No published policies were found/.test(w)));
});

test("verified trust signals that went unused are surfaced", async () => {
  const withPolicy = context({
    pages: [
      {
        url: "https://example.com/returns",
        title: "Returns",
        markdown: "Damaged parcels qualify for a replacement within fourteen weekdays.",
      },
    ],
  });
  const result = await generateAdCopy({ workspaceId: "ws", context: withPolicy }, ports());
  assert.ok(result.warnings.some((w) => /verified trust signal/.test(w)));
});

test("a trust signal the copy actually used produces no such warning", async () => {
  const withPolicy = context({
    pages: [
      {
        url: "https://example.com/returns",
        title: "Returns",
        markdown: "Damaged parcels qualify for a replacement within fourteen weekdays.",
      },
    ],
  });
  const result = await generateAdCopy(
    { workspaceId: "ws", context: withPolicy },
    ports({
      descriptions: () =>
        descriptionReply(["Damaged parcels qualify for a replacement.", ...descriptionSet().slice(1)]),
    }),
  );
  assert.ok(!result.warnings.some((w) => /verified trust signal/.test(w)));
});
