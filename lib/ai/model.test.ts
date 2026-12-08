import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";

import {
  ANTHROPIC_HAIKU_MODEL,
  ANTHROPIC_MODEL,
  HAIKU_FLAG,
  assistantUsesHaiku,
  modelSupportsEffort,
  resolveAnthropicModel,
} from "./model";
import { buildMessagesBody } from "./anthropic";
import { readSourceText } from "../testing/source-scan";

// ─────────────────────────────────────────────────────────────────────────────
// ONE RESOLVER DECIDES WHICH MODEL EVERY ASSISTANT CALL USES. **PURE.**
//
// The flag is passed in rather than read from `process.env` inside the test,
// which is the D15 pattern: `process.env.NODE_ENV` is read-only under Next's
// types, and a test that reassigns the environment proves something about the
// test harness rather than about the function.
// ─────────────────────────────────────────────────────────────────────────────

// ── the three states the flag can be in ─────────────────────────────────────

test("TRUE => HAIKU", () => {
  assert.equal(resolveAnthropicModel("true"), ANTHROPIC_HAIKU_MODEL);
  assert.equal(assistantUsesHaiku("true"), true);
  // Case and surrounding space are not a typo worth failing on.
  for (const value of ["TRUE", "True", "  true  ", "\ttrue\n"]) {
    assert.equal(resolveAnthropicModel(value), ANTHROPIC_HAIKU_MODEL, value);
  }
});

test("FALSE => THE EXISTING PRODUCTION MODEL", () => {
  assert.equal(resolveAnthropicModel("false"), ANTHROPIC_MODEL);
  assert.equal(assistantUsesHaiku("false"), false);
});

test("UNSET => THE EXISTING PRODUCTION MODEL", () => {
  assert.equal(resolveAnthropicModel(undefined), ANTHROPIC_MODEL);
  assert.equal(resolveAnthropicModel(""), ANTHROPIC_MODEL);
  assert.equal(assistantUsesHaiku(undefined), false);
});

test("IT FAILS SAFE — anything that is not exactly `true` leaves production alone", () => {
  // A mistyped flag must not quietly downgrade the model a merchant's live ad
  // copy is written with. An override that silently fails ON is much worse
  // than one that silently fails OFF.
  for (const value of ["1", "yes", "on", "TRUEISH", "true false", "haiku", " t rue "]) {
    assert.equal(resolveAnthropicModel(value), ANTHROPIC_MODEL, value);
    assert.equal(assistantUsesHaiku(value), false, value);
  }
});

test("the production model is UNCHANGED by this feature", () => {
  // The whole point of the flag is that the default path is untouched.
  assert.equal(ANTHROPIC_MODEL, "claude-sonnet-5");
  assert.notEqual(ANTHROPIC_MODEL, ANTHROPIC_HAIKU_MODEL);
  assert.match(ANTHROPIC_HAIKU_MODEL, /haiku/);
  assert.equal(HAIKU_FLAG, "ASSISTANT_USE_HAIKU");
});

test("the resolver reads the flag PER CALL, not once at import", () => {
  // A module-scope read would fix the value for the life of the process and
  // make the override untestable without reassigning the environment.
  const source = readSourceText("lib/ai/model.ts");
  assert.match(source, /flag: string \| undefined = process\.env\.ASSISTANT_USE_HAIKU/);
  assert.ok(
    !/^const \w+ = process\.env/m.test(source),
    "the flag is cached in a module-scope constant",
  );
});

test("the resolver is PURE, so the door and a record can both read it", () => {
  const source = readSourceText("lib/ai/model.ts");
  assert.ok(!/^import /m.test(source), "lib/ai/model.ts must import nothing");
});

// ── nothing can bypass it ───────────────────────────────────────────────────

/** Every route and library source file, walked from disk. */
function sourceFiles(dir = "app", found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) sourceFiles(path, found);
    else if (/\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path)) found.push(path);
  }
  if (dir === "app") sourceFiles("lib", found);
  if (dir === "app") sourceFiles("components", found);
  return found;
}

function code(path: string): string {
  return readSourceText(path)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

test("NO GENERATION PATH CAN BYPASS THE RESOLVER — one file builds the request", () => {
  // The model reaches Anthropic from exactly one place, and that place asks
  // the resolver. Every other `model:` in the tree is a provenance record,
  // covered by the next test.
  //
  // The resolver sits in the body builder's DEFAULT ARGUMENT, so a caller that
  // passes nothing — which is every caller outside this file's own tests —
  // gets the resolved model. The runtime proof is the "defaults to the RESOLVED
  // model" test below; this one pins that the door still asks rather than pins.
  const door = code("lib/ai/anthropic.ts");
  assert.match(door, /model = resolveAnthropicModel\(\)/);
  assert.ok(
    !/model: ANTHROPIC_MODEL/.test(door),
    "the door is pinning the production model directly again",
  );
  // …and the body carries that parameter, rather than some other model.
  assert.match(door, /return \{[\s\S]*?\n {4}model,\n/);

  // Only this file talks to the provider at all — the existing boundary rule,
  // re-asserted here because it is what makes "one file" true.
  const callers = sourceFiles().filter((path) => code(path).includes("api.anthropic.com"));
  assert.deepEqual(callers, ["lib/ai/anthropic.ts"]);
});

test("A CALLER CANNOT CHOOSE THE MODEL — there is no option for it", () => {
  const door = code("lib/ai/anthropic.ts");
  const options = /export interface AnthropicCallOptions \{[\s\S]*?\n\}/.exec(door)?.[0] ?? "";
  assert.ok(options.length > 0, "AnthropicCallOptions was not found");
  assert.ok(!/\bmodel\b/.test(options), "a caller can pass a model — that is D43's escape hatch");
});

test("EVERY RECORDED MODEL IS THE ONE THAT ACTUALLY RAN", () => {
  // A variant row and two audit rows record "which model produced this". Under
  // the override they must say Haiku, or the record is a fabricated provenance
  // — the row would claim Sonnet wrote text that Haiku wrote.
  //
  // Scanned as the two shapes that actually regress: pinning the production
  // constant again, or hardcoding a model id. Reading one back off a stored
  // row (`model: variant.model`) is echoing what really ran and is correct.
  for (const path of sourceFiles()) {
    if (path === "lib/ai/model.ts") continue;
    const source = code(path);
    assert.ok(
      !/\bmodel:\s*ANTHROPIC_MODEL\b/.test(source),
      `${path} pins the production model directly instead of resolving it`,
    );
    assert.ok(
      !/\bmodel:\s*["'`]claude-/.test(source),
      `${path} hardcodes a model id`,
    );
  }

  // And the three known provenance sites really do go through the resolver.
  assert.match(code("lib/creative/copy-generation.ts"), /model: resolveAnthropicModel\(\)/);
  assert.match(
    code("app/api/meta-pipelines/[metaPipelineId]/creative/generate/route.ts"),
    /model: resolveAnthropicModel\(\)/,
  );
  // Three in the generation module: the stored single-image variant row, the
  // stored carousel variant row (`carouselVariantRow`), and the audit row.
  assert.equal(
    (code("lib/creative/copy-generation.ts").match(/model: resolveAnthropicModel\(\)/g) ?? []).length,
    3,
  );
});

test("the flag is documented in .env.example, defaulted off", () => {
  const example = readSourceText(".env.example");
  assert.match(example, /^ASSISTANT_USE_HAIKU=false$/m);

  // Explained in the comment block it sits under, so nobody has to grep the
  // code to learn what it does or that it is a testing control.
  const at = example.indexOf("ASSISTANT_USE_HAIKU=false");
  const blurb = example.slice(Math.max(0, at - 800), at);
  assert.match(blurb, /haiku/i);
  assert.match(blurb, /cost|cheap|QA|test/i);
  assert.match(blurb, /production/i);
});

// ── the request shape, per model ────────────────────────────────────────────
//
// MEASURED AGAINST THE LIVE API with the exact body this app sends:
//
//   claude-sonnet-5           + output_config.effort → 200
//   claude-haiku-4-5-20251001 + output_config.effort → 400 invalid_request_error,
//                               "This model does not support the effort parameter."
//   both, without it                                 → 200
//
// That 400 is what `ASSISTANT_USE_HAIKU=true` produced: a 502 reading "The AI
// service refused this request", which points at the provider rather than at
// the one parameter this app adds.

const PROMPT = "write something";

test("EFFORT CAPABILITY IS AN ALLOW-LIST, and Haiku is not on it", () => {
  assert.equal(modelSupportsEffort(ANTHROPIC_MODEL), true);
  assert.equal(modelSupportsEffort(ANTHROPIC_HAIKU_MODEL), false);
  // An unmeasured model gets the request that is known to work everywhere:
  // omitting the parameter costs latency tuning, sending it can 400.
  assert.equal(modelSupportsEffort("claude-something-new"), false);
  assert.equal(modelSupportsEffort(""), false);
});

test("PRODUCTION SHAPE: the body is byte-for-byte what it was", () => {
  const body = buildMessagesBody({ effort: "low", system: undefined }, PROMPT, 1500, ANTHROPIC_MODEL);

  assert.equal(
    JSON.stringify(body),
    JSON.stringify({
      model: "claude-sonnet-5",
      max_tokens: 1500,
      output_config: { effort: "low" },
      messages: [{ role: "user", content: PROMPT }],
    }),
  );
});

test("HAIKU SHAPE: identical except the parameter that model refuses", () => {
  const options = { effort: "low" as const, system: undefined };
  const production = buildMessagesBody(options, PROMPT, 1500, ANTHROPIC_MODEL);
  const haiku = buildMessagesBody(options, PROMPT, 1500, ANTHROPIC_HAIKU_MODEL);

  assert.ok(!("output_config" in haiku), "effort was sent to a model that refuses it");
  assert.equal(haiku.max_tokens, production.max_tokens);
  assert.deepEqual(haiku.messages, production.messages);
  // The ONLY differences are the model id and the dropped parameter.
  assert.deepEqual(
    Object.keys(production).filter((key) => key !== "output_config"),
    Object.keys(haiku),
  );
});

test("a caller that asks for no effort sends none, on either model", () => {
  for (const model of [ANTHROPIC_MODEL, ANTHROPIC_HAIKU_MODEL]) {
    const body = buildMessagesBody({ system: undefined }, PROMPT, 900, model);
    assert.ok(!("output_config" in body), model);
    assert.equal(body.model, model);
  }
});

test("the system prompt and the ceiling are carried through unchanged", () => {
  const body = buildMessagesBody({ effort: "high", system: "Be terse." }, PROMPT, 42, ANTHROPIC_MODEL);
  assert.equal(body.system, "Be terse.");
  assert.equal(body.max_tokens, 42);
  assert.deepEqual(body.output_config, { effort: "high" });
});

test("the body defaults to the RESOLVED model, so the override reaches the request", () => {
  assert.equal(buildMessagesBody({ system: undefined }, PROMPT, 10).model, resolveAnthropicModel());
});

test("the builder is not an escape hatch — nothing outside the door uses it", () => {
  const callers = sourceFiles().filter((path) => code(path).includes("buildMessagesBody"));
  assert.deepEqual(callers, ["lib/ai/anthropic.ts"]);
  // It takes a prompt and options; never a URL, a schema or a tool definition.
  const door = code("lib/ai/anthropic.ts");
  const signature = /export function buildMessagesBody\([\s\S]*?\): Record<string, unknown> \{/.exec(door)?.[0] ?? "";
  assert.ok(signature.length > 0, "the builder signature was not found");
  for (const forbidden of ["url", "tools", "schema", "endpoint"]) {
    assert.ok(!signature.includes(forbidden), `the builder takes a ${forbidden}`);
  }
});

test("THE MEASUREMENT IS RECORDED beside the allow-list", () => {
  // So the next person to pin a model reads why the list exists instead of
  // adding an id on the assumption that every model takes every parameter.
  const source = readSourceText("lib/ai/model.ts");
  assert.match(source, /does not support the effort parameter/);
  assert.match(source, /EFFORT_CAPABLE_MODELS/);
});
