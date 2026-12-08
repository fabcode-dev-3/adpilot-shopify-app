import { test } from "node:test";
import assert from "node:assert/strict";

import {
  prepareDraft,
  describeLineIssues,
  unavailableLines,
  lineKey,
  RSA_TARGET_HEADLINES,
  RSA_TARGET_DESCRIPTIONS,
} from "./draft";
import { generateAdCopy, type GenerationPorts } from "./generate";
import { buildCopyContext } from "./context";
import { performanceCheckKeys } from "./policy-checks";
import type { AiResult } from "../ai/anthropic";

// ─────────────────────────────────────────────────────────────────────────────
// TWO AD GROUPS MUST NOT RUN THE SAME LINE. **DETERMINISTICALLY.**
//
// The scoped prompt asks the writer not to reuse a sibling's copy. That is an
// instruction, and this project's standing rule is that an instruction is
// something a model can ignore — the same reason `stripKeywordVerbatim` exists
// beside the rule about bare keywords. So the lines are also handed to
// `prepareDraft` as UNAVAILABLE and dropped whole if they come back anyway.
//
// Dropped, never truncated and never swapped for something invented: the
// drafter over-draws 30 headlines for 15, so losing a few to a sibling still
// fills the set, and when it does not the existing shortfall feedback asks for
// more and names the lines.
// ─────────────────────────────────────────────────────────────────────────────

// ── the filter itself ───────────────────────────────────────────────────────

test("a line another ad group already uses is DROPPED, and reported as such", () => {
  const prepared = prepareDraft(
    { headlines: ["Mine One", "Sibling Line", "Mine Two"], descriptions: ["A description here."] },
    { unavailable: { headlines: unavailableLines(["Sibling Line"]) } },
  );

  assert.deepEqual(prepared.headlines, ["Mine One", "Mine Two"]);
  const issue = prepared.issues.find((entry) => entry.reason === "used_elsewhere");
  assert.ok(issue);
  assert.equal(issue?.original, "Sibling Line");
  // The INDEX in the writer's own array, so the retry prompt points at the
  // line the writer actually wrote.
  assert.equal(issue?.index, 1);
});

test("CASE AND SPACING CANNOT SMUGGLE A SIBLING'S LINE BACK IN", () => {
  const prepared = prepareDraft(
    { headlines: ["free  SHIPPING today", "Something Else"], descriptions: [] },
    { unavailable: { headlines: unavailableLines(["Free Shipping Today"]) } },
  );

  assert.deepEqual(prepared.headlines, ["Something Else"]);
  assert.equal(prepared.issues.filter((i) => i.reason === "used_elsewhere").length, 1);
});

test("the constraint is PER FIELD — a sibling's headline does not block a description", () => {
  const shared = "Free Shipping Today";
  const prepared = prepareDraft(
    { headlines: ["Something Else"], descriptions: [shared] },
    { unavailable: { headlines: unavailableLines([shared]) } },
  );

  assert.deepEqual(prepared.descriptions, [shared]);
  assert.equal(prepared.issues.filter((i) => i.reason === "used_elsewhere").length, 0);
});

test("with no siblings the behaviour is byte-identical to before", () => {
  const raw = { headlines: ["One", "Two"], descriptions: ["A description."] };
  assert.deepEqual(prepareDraft(raw), prepareDraft(raw, { unavailable: {} }));
  assert.deepEqual(prepareDraft(raw), prepareDraft(raw, { unavailable: { headlines: new Set() } }));
});

test("the retry feedback NAMES the line and says why, so the writer can act", () => {
  const prepared = prepareDraft(
    { headlines: ["Sibling Line"], descriptions: [] },
    { unavailable: { headlines: unavailableLines(["Sibling Line"]) } },
  );
  const [sentence] = describeLineIssues(prepared.issues);

  assert.match(sentence, /ALREADY USED by another ad group/);
  assert.match(sentence, /"Sibling Line"/);
});

test("`unavailableLines` normalises and drops blanks rather than blocking everything", () => {
  const set = unavailableLines(["  Free  Shipping ", "", "   "]);
  assert.equal(set.size, 1);
  assert.ok(set.has(lineKey("FREE SHIPPING")));
  // An empty string in the sibling set must not make every empty candidate a
  // "duplicate" — blanks are dropped earlier and this must not resurrect them.
  assert.ok(!set.has(""));
});

// ── end to end through the real generator ───────────────────────────────────

function context() {
  return buildCopyContext({
    businessKind: "ecommerce",
    campaignType: "rsa",
    objective: "sales",
    storeLabel: "example.com",
    products: [{ name: "Canvas Print", description: "Printed on archival canvas." }],
    keywords: [{ text: "canvas wall art" }],
  });
}

const SIBLING_HEADLINES = [
  "Shop Canvas Art 1",
  "Browse Canvas Art 2",
  "Discover Canvas Art 3",
  "Choose Canvas Art 4",
  "Find Canvas Art 5",
];
const SIBLING_DESCRIPTION = "Archival canvas art for real walls, option 1 of the range.";

const OPENERS = [
  "Shop", "Browse", "Discover", "Choose", "Find", "Order", "See", "Pick", "View", "Explore",
  "Frame", "Hang", "Style", "Gift", "Collect", "Print", "Design", "Refresh", "Brighten", "Transform",
  "Compare", "Select", "Enjoy", "Own", "Display", "Match", "Create", "Upgrade", "Decorate", "Arrange",
];

/** Ten headlines for the given batch, numbered so batch 1 yields the siblings. */
function headlineBatch(batch: number): string[] {
  return OPENERS.slice((batch - 1) * 10, batch * 10).map(
    (word, i) => `${word} Canvas Art ${(batch - 1) * 10 + i + 1}`,
  );
}

function descriptions(): string[] {
  const openers = ["Archival", "Printed", "Ready", "Choose", "Framed", "Delivered", "Designed", "Made"];
  return openers.map((word, i) => `${word} canvas art for real walls, option ${i + 1} of the range.`);
}

function reviewReply(): string {
  return JSON.stringify({
    issues: [],
    summary: "Clean pass.",
    qualityRating: "strong",
    qualityReasoning: "Reads well.",
    performanceChecks: performanceCheckKeys().map((check) => ({ check, passed: true, note: "Note." })),
  });
}

/** A ports double that answers by role, as the real calls carry their own instructions. */
function ports(): GenerationPorts & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    callAi: (async (_options, prompt: string, parse: (text: string) => unknown) => {
      prompts.push(prompt);
      const batch = /THIS IS BATCH (\d+) OF/.exec(prompt);
      const text = prompt.includes("POLICY compliance reviewer")
        ? reviewReply()
        : prompt.includes("writing HEADLINES")
          ? JSON.stringify({ headlines: headlineBatch(batch ? Number(batch[1]) : 1) })
          : prompt.includes("writing the DESCRIPTIONS")
            ? JSON.stringify({ descriptions: descriptions() })
            : JSON.stringify({ lines: [] });
      return { ok: true, value: parse(text) } as AiResult<unknown>;
    }) as GenerationPorts["callAi"],
  };
}

test("A SIBLING'S LINES NEVER REACH THE SAVED SET, even when the model returns them", async () => {
  const result = await generateAdCopy(
    {
      workspaceId: "ws-alpha",
      context: context(),
      unavailable: { headlines: SIBLING_HEADLINES, descriptions: [SIBLING_DESCRIPTION] },
    },
    ports(),
  );

  assert.equal(result.ok, true);
  for (const line of SIBLING_HEADLINES) {
    assert.ok(!result.headlines.includes(line), `"${line}" belongs to another ad group`);
  }
  assert.ok(!result.descriptions.includes(SIBLING_DESCRIPTION));
});

test("…AND THE SET STILL FILLS — the over-draw absorbs the loss, nothing is invented", async () => {
  const result = await generateAdCopy(
    {
      workspaceId: "ws-alpha",
      context: context(),
      unavailable: { headlines: SIBLING_HEADLINES, descriptions: [SIBLING_DESCRIPTION] },
    },
    ports(),
  );

  assert.equal(result.headlines.length, RSA_TARGET_HEADLINES);
  assert.equal(result.descriptions.length, RSA_TARGET_DESCRIPTIONS);
  // Every surviving line is one the writer actually produced — nothing padded.
  const written = new Set([...headlineBatch(1), ...headlineBatch(2), ...headlineBatch(3)]);
  for (const line of result.headlines) assert.ok(written.has(line), `"${line}" was never written`);
});

test("the same run WITHOUT siblings keeps those lines, so the filter is what removed them", async () => {
  const result = await generateAdCopy({ workspaceId: "ws-alpha", context: context() }, ports());

  assert.equal(result.ok, true);
  assert.ok(result.headlines.includes(SIBLING_HEADLINES[0]));
});

test("a shortfall caused by siblings is fed back to the writer, naming the lines", async () => {
  // Twenty of the thirty candidates belong to siblings, so the first attempt
  // cannot fill fifteen and the retry must say why.
  const many = OPENERS.slice(0, 20).map((word, i) => `${word} Canvas Art ${i + 1}`);
  const double = ports();
  const result = await generateAdCopy(
    {
      workspaceId: "ws-alpha",
      context: context(),
      unavailable: { headlines: many, descriptions: [] },
    },
    double,
  );

  const retried = double.prompts.filter((prompt) => prompt.includes("ALREADY USED by another ad group"));
  assert.ok(retried.length > 0, "the writer was never told which lines were unavailable");
  // The run still refuses rather than saving a short set.
  assert.equal(result.ok, false);
  assert.equal(result.refusal?.code, "incomplete");
});
