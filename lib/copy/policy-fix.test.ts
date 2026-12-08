import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  buildFixPrompt,
  checkReplacement,
  parseFix,
  suggestLineFix,
  type FixPorts,
  type FixRequest,
} from "./policy-fix";
import { buildApplyBody } from "./apply-fix";
import type { CopyContext } from "./context";

// A context with NO evidence: any specific claim is unsupported.
const context = {
  businessKind: "services",
  objective: "leads",
  storeLabel: "Acme",
  facts: { pricingAllowed: [], supportedClaims: [], text: "" },
  vocabulary: {},
  keywordPhrases: [],
  keywordCount: 0,
  adGroupNames: [],
  excludedTerms: [],
  landingPage: null,
  blocks: { business: "BUSINESS", facts: "FACTS", keywords: "KEYWORDS", landingPage: "", excludedTerms: "" },
} as unknown as CopyContext;

const headlines = ["Shopify Development", "Custom Store Builds", "Get A Free Quote"];
const descriptions = ["We build stores", "Talk to our team today", "Plans for every budget", "Fast and clear process"];

const base = (over: Partial<FixRequest> = {}): FixRequest => ({
  field: "headline",
  index: 0,
  headlines,
  descriptions,
  reason: "Unsupported claim.",
  context,
  ...over,
});

test("parseFix reads the replacement and refuses anything without one", () => {
  assert.equal(parseFix('{"replacement":"  Shopify   Store Setup ","explanation":"x"}').replacement, "Shopify Store Setup");
  assert.equal(parseFix('```json\n{"replacement":"Ok line"}\n```').replacement, "Ok line");
  assert.throws(() => parseFix('{"replacement":""}'));
  assert.throws(() => parseFix('{"nope":1}'));
  assert.throws(() => parseFix("not json"));
});

test("checkReplacement: only a line that keeps the set sendable and is not a copy is offered", () => {
  assert.equal(checkReplacement(base(), "Shopify Store Setup").ok, true);
  assert.equal(checkReplacement(base(), "shopify development").ok, false); // same as the flagged line
  assert.equal(checkReplacement(base(), "x".repeat(31)).ok, false); // over 30
  assert.equal(checkReplacement(base(), "custom store builds").ok, false); // duplicates another headline
  assert.equal(checkReplacement(base(), "").ok, false);
  assert.equal(checkReplacement(base({ index: 9 }), "Fine Line").ok, false); // line gone
  // Descriptions have their own, longer limit.
  assert.equal(checkReplacement(base({ field: "description", index: 0 }), "y".repeat(90)).ok, true);
  assert.equal(checkReplacement(base({ field: "description", index: 0 }), "y".repeat(91)).ok, false);
});

test("the prompt names the line, the reviewer's reason and the evidence, and carries retry feedback", () => {
  const prompt = buildFixPrompt(base({ reason: "Claims 50% growth." }), "It was 40 characters.");
  assert.match(prompt, /Shopify Development/);
  assert.match(prompt, /Claims 50% growth\./);
  assert.match(prompt, /FACTS/);
  assert.match(prompt, /It was 40 characters\./);
  assert.match(prompt, /Use ONLY what the evidence/);
});

function fakePorts(replies: string[]): { ports: FixPorts; calls: number } {
  const state = { calls: 0 };
  const ports: FixPorts = {
    async callAi(_o, _p, parse) {
      const text = replies[state.calls++] ?? replies[replies.length - 1];
      return { ok: true, value: parse(text) } as never;
    },
  };
  return { ports, get calls() { return state.calls; } } as never;
}

test("suggestLineFix offers a passing reply, retries once on a bad one, and gives up honestly", async () => {
  const good = await suggestLineFix({ ...base(), workspaceId: "w" }, fakePorts(['{"replacement":"Shopify Store Setup","explanation":"Removed the claim."}']).ports);
  assert.ok(good.ok);
  assert.equal(good.ok && good.replacement, "Shopify Store Setup");

  const retried = fakePorts(['{"replacement":"' + "z".repeat(40) + '"}', '{"replacement":"Shopify Store Setup"}']);
  const second = await suggestLineFix({ ...base(), workspaceId: "w" }, retried.ports);
  assert.ok(second.ok);

  const never = await suggestLineFix({ ...base(), workspaceId: "w" }, fakePorts(['{"replacement":"' + "z".repeat(40) + '"}']).ports);
  assert.equal(never.ok, false);
  assert.equal(never.ok === false && never.kind, "none");
});

test("a provider refusal is passed through, not turned into 'no suggestion'", async () => {
  const ports: FixPorts = {
    async callAi() {
      return { ok: false, code: "rate_limited_locally", message: "slow down", retryable: true } as never;
    },
  };
  const r = await suggestLineFix({ ...base(), workspaceId: "w" }, ports);
  assert.equal(r.ok === false && r.kind, "provider");
});

test("buildApplyBody replaces exactly one line and refuses if it changed meanwhile", () => {
  const ok = buildApplyBody(headlines, descriptions, { field: "headline", index: 1, original: "Custom Store Builds", replacement: "Store Setup" });
  assert.ok(ok.ok);
  assert.deepEqual(ok.ok && ok.body.headlines, ["Shopify Development", "Store Setup", "Get A Free Quote"]);
  assert.deepEqual(ok.ok && ok.body.descriptions, descriptions);
  const stale = buildApplyBody(headlines, descriptions, { field: "headline", index: 1, original: "Different", replacement: "X" });
  assert.equal(stale.ok, false);
});

test("wiring: the suggest routes write nothing, apply goes through the existing copy PUT, and extensions get no fix button", () => {
  const read = (p: string) => readFileSync(p, "utf8");
  for (const path of [
    "app/api/pipelines/[pipelineId]/copy/policy-fix/route.ts",
    "app/api/pipelines/[pipelineId]/ad-groups/[adGroupId]/copy/policy-fix/route.ts",
    "lib/copy/policy-fix-route.ts",
    "lib/copy/policy-fix.ts",
  ]) {
    const src = read(path).replace(/\/\/.*$/gm, "");
    assert.equal(/upsert|saveAd|replace[A-Z]|updateOne|findOneAndUpdate/.test(src), false, `${path} must not write`);
  }
  // Every route authorizes through the shared guard first.
  assert.match(read("app/api/pipelines/[pipelineId]/copy/policy-fix/route.ts"), /guardCopyRoute/);
  assert.match(read("app/api/pipelines/[pipelineId]/ad-groups/[adGroupId]/copy/policy-fix/route.ts"), /guardAdGroupCopyRoute/);
  // The line and reason come from what is saved; the client names only the line.
  assert.match(read("lib/copy/policy-fix-route.ts"), /issue\.text \?\? ""\) !== current/);
  // The control spends only on a click, and nothing runs on mount.
  const control = read("components/campaigns/IssueFixControl.tsx");
  assert.equal(/useEffect/.test(control), false);
  assert.match(control, /Apply/);
  assert.match(control, /Discard/);
  // Extensions are excluded from the fix control.
  assert.match(read("components/campaigns/PolicyReviewPanel.tsx"), /fix && !extension && issue\.index >= 0/);
});

test("a finding whose line was changed since is shown as fixed; an unchanged or missing line is not", async () => {
  const { fixedLineOf } = await import("./apply-fix");
  const issue = { field: "headline", index: 1, text: "Custom Store Builds" };
  assert.equal(fixedLineOf(issue, ["a", "Store Setup", "c"], []), "Store Setup");
  assert.equal(fixedLineOf(issue, ["a", "Custom Store Builds", "c"], []), null); // unchanged → still open
  assert.equal(fixedLineOf(issue, ["a"], []), null); // line gone → not "fixed"
  assert.equal(fixedLineOf({ ...issue, index: -1 }, ["a", "b"], []), null); // set-level finding
  assert.equal(fixedLineOf({ field: "description", index: 0, text: "Old" }, [], ["New"]), "New");
});

test("applying a fix does not trigger any re-review of the other lines", () => {
  const src = readFileSync("components/campaigns/IssueFixControl.tsx", "utf8").replace(/\/\/.*$/gm, "");
  assert.equal(/policy-review|recheck/i.test(src), false);
});
