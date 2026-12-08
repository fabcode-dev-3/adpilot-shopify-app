import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  UNCLAIMED_GRACE_MS,
  describeFailure,
  describeGenerationStatus,
  type GenerationRunRow,
} from "./generation-status";
import { generateMetaCopy, type CopyGenerationPorts } from "./copy-generation";
import type { AiResult } from "../ai/anthropic";
import {
  DEFAULT_VARIANTS,
  MIN_VARIANTS,
  MAX_VARIANTS,
  buildCopyPrompt,
  type CreativeBriefInput,
} from "./brief";
import type { RecordVariantInput } from "../db/repo/creative";

// ─────────────────────────────────────────────────────────────────────────────
// WHY A QUEUED BATCH PRODUCED NO VARIANTS, AND WHY NOBODY COULD TELL.
//
// The reported bug: `POST …/creative/generate` → 202 with a batch id, then
// `GET …/creative/variants` → `{ variants: [], counts: { 0, 0, 0 } }` forever,
// and a screen stuck on "refresh in a moment".
//
// The variants endpoint returned the ROWS and nothing else. Rows are written by
// `recordVariants` inside the WORKER, so an empty list meant all of these with
// the same bytes: queued, running, failed, refused, nothing-asked-for, and
// **nothing consuming the queue at all**. The last one is the reported case —
// a job nothing claims leaves no `JobRun` row, which is precisely what an idle
// deployment looks like from outside.
//
// These tests pin the two halves of the fix:
//
//   · the generator DOES persist, including every blocked variant with its
//     reason — so an empty list can never mean "it ran and wrote nothing";
//   · the status derivation tells the six cases apart, and says the useful
//     thing about the one that was invisible.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function read(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

const NOW = new Date("2026-09-22T12:00:00.000Z");
const JUST_NOW = new Date(NOW.getTime() - 2_000);
const A_WHILE_AGO = new Date(NOW.getTime() - UNCLAIMED_GRACE_MS - 1);

const NONE = { proposed: 0, blocked: 0, selected: 0 };

function status(input: {
  run?: GenerationRunRow | null;
  counts?: { proposed: number; blocked: number; selected: number };
  enqueuedAt?: Date | null;
}) {
  return describeGenerationStatus({
    run: input.run ?? null,
    counts: input.counts ?? NONE,
    enqueuedAt: input.enqueuedAt === undefined ? JUST_NOW : input.enqueuedAt,
    now: NOW,
  });
}

// ── the case that was invisible ─────────────────────────────────────────────

test("NOTHING CONSUMING THE QUEUE IS NAMED, not shown as an endless wait", () => {
  // THE REPORTED BUG. A 202 proves the job reached Redis; no `JobRun` row
  // proves nothing ever claimed it. That is a running-worker problem, and the
  // screen has to say so rather than spin.
  const verdict = status({ run: null, enqueuedAt: A_WHILE_AGO });

  assert.equal(verdict.state, "not_started");
  assert.equal(verdict.polling, false, "a wait nobody will end must not keep polling");
  assert.match(verdict.detail, /background worker is not running/);
  // And it says the merchant has lost nothing.
  assert.match(verdict.detail, /Nothing was spent/);
  assert.match(verdict.detail, /your own copy still works/);
});

test("a job enqueued a moment ago is a WAIT, not a finding", () => {
  // Reporting a missing worker two seconds in would make a busy worker look
  // broken, which is how a real signal becomes noise.
  const verdict = status({ run: null, enqueuedAt: JUST_NOW });
  assert.equal(verdict.state, "queued");
  assert.equal(verdict.polling, true);
  assert.equal(UNCLAIMED_GRACE_MS, 30_000);
});

// ── the other five cases ────────────────────────────────────────────────────

test("a claimed run is RUNNING and keeps polling", () => {
  const verdict = status({ run: { status: "claimed" } });
  assert.equal(verdict.state, "running");
  assert.equal(verdict.polling, true);
});

test("A FAILED RUN IS VISIBLE, with the classified reason and no more polling", () => {
  for (const [kind, expected] of [
    ["cost_ceiling", /spending limit/],
    ["provider_unavailable", /could not be reached/],
    ["not_authorized", /nothing about your business to write from/],
  ] as const) {
    const verdict = status({ run: { status: "failed", failureKind: kind } });
    assert.equal(verdict.state, "failed", kind);
    assert.equal(verdict.polling, false, kind);
    assert.match(verdict.detail, expected, kind);
    assert.match(verdict.detail, /Nothing about your ad has changed/, kind);
  }
});

test("a refusal is a failure to the screen, and an unknown code is NAMED not diagnosed", () => {
  assert.equal(status({ run: { status: "refused", failureKind: "not_authorized" } }).state, "failed");
  assert.match(describeFailure("something_new"), /stopped with the code "something_new"/);
  assert.match(describeFailure(null), /without a recorded reason/);
});

test("a succeeded run with proposals is READY and stops polling", () => {
  const verdict = status({
    run: { status: "succeeded" },
    counts: { proposed: 3, blocked: 0, selected: 0 },
  });
  assert.equal(verdict.state, "ready");
  assert.equal(verdict.polling, false);
});

test("EVERY VARIANT BLOCKED IS REPORTED AS ITSELF, not as an empty result", () => {
  // The check did its job. What a merchant needs is the reason and the way
  // out — more facts, or their own words — never a quieter check.
  const verdict = status({
    run: { status: "succeeded" },
    counts: { proposed: 0, blocked: 3, selected: 0 },
  });
  assert.equal(verdict.state, "all_blocked");
  assert.equal(verdict.polling, false);
  assert.match(verdict.detail, /refused them all/);
  assert.match(verdict.detail, /could not trace back to anything on your site/);
  assert.match(verdict.detail, /Add the missing facts/);
  // Singular reads correctly too.
  assert.match(
    status({ run: { status: "succeeded" }, counts: { proposed: 0, blocked: 1, selected: 0 } })
      .detail,
    /1 option and refused it/,
  );
});

test("a succeeded run that wrote NOTHING is a failure, not an empty success", () => {
  // Unreachable through the generator — it writes before it reports — so if it
  // ever happens it is a bug, and "nothing to write about you" would be the
  // wrong thing to tell a merchant.
  const verdict = status({ run: { status: "succeeded" }, counts: NONE });
  assert.equal(verdict.state, "failed");
  assert.match(verdict.detail, /should not happen/);
});

test("a page tracking no run derives its state from the rows alone", () => {
  // What a reload looks like: the batch id is gone, so the honest answer is
  // whatever the rows say.
  assert.equal(status({ enqueuedAt: null }).state, "idle");
  assert.equal(
    status({ enqueuedAt: null, counts: { proposed: 2, blocked: 0, selected: 0 } }).state,
    "ready",
  );
  assert.equal(
    status({ enqueuedAt: null, counts: { proposed: 0, blocked: 2, selected: 0 } }).state,
    "all_blocked",
  );
  // A chosen variant counts as having options — the run succeeded.
  assert.equal(
    status({ enqueuedAt: null, counts: { proposed: 0, blocked: 1, selected: 1 } }).state,
    "ready",
  );
});

test("POLLING STOPS ON EVERY TERMINAL STATE", () => {
  // A client that kept asking after a verdict would hammer the route forever.
  for (const verdict of [
    status({ run: { status: "succeeded" }, counts: { proposed: 1, blocked: 0, selected: 0 } }),
    status({ run: { status: "succeeded" }, counts: { proposed: 0, blocked: 1, selected: 0 } }),
    status({ run: { status: "failed", failureKind: "provider_unavailable" } }),
    status({ run: null, enqueuedAt: A_WHILE_AGO }),
    status({ enqueuedAt: null }),
  ]) {
    assert.equal(verdict.polling, false, verdict.state);
  }
});

// ── the generator really does persist ───────────────────────────────────────

const WORKSPACE = "11111111-2222-4333-8444-555555555555";
const PIPELINE = "b1f3c2d4-0000-4000-8000-000000000001";
const BATCH = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function brief(overrides: Partial<CreativeBriefInput> = {}): CreativeBriefInput {
  return {
    workspaceId: WORKSPACE,
    businessName: "Clayfield",
    landingPageUrl: "https://example.com/mugs",
    facts: { product: ["Hand-thrown stoneware mugs"], policy: [] },
    subject: "Stoneware mugs",
    concept: "gift",
    style: "premium",
    callToAction: "SHOP_NOW",
    placement: "feed_square",
    variantCount: 2,
    ...overrides,
  };
}

/** Ports that capture what would have been written. No network, no database. */
function ports(reply: AiResult<unknown>) {
  const written: RecordVariantInput[][] = [];
  const audits: { action: string; outcome: string }[] = [];
  return {
    written,
    audits,
    ports: {
      callAi: async (
        _options: unknown,
        _prompt: string,
        parse: (text: string) => unknown,
      ) => {
        if (!reply.ok) return reply;
        // The real door parses inside itself, so the fixture does too — a
        // malformed reply therefore reaches the same failure path.
        try {
          return { ok: true, value: parse(reply.value as string) };
        } catch {
          return {
            ok: false,
            code: "malformed_response",
            message: "unreadable",
            retryable: true,
          };
        }
      },
      recordVariants: async (_workspaceId: string, rows: readonly RecordVariantInput[]) => {
        written.push([...rows]);
        return [];
      },
      appendAudit: async (entry: { action: string; outcome: string }) => {
        audits.push({ action: entry.action, outcome: entry.outcome });
      },
    } as unknown as CopyGenerationPorts,
  };
}

const CLEAN_REPLY = JSON.stringify({
  variants: [
    {
      primaryText: "Hand-thrown stoneware mugs, made to order.",
      headline: "Stoneware mugs",
      description: "Made to order.",
    },
    {
      primaryText: "Every mug is thrown by hand.",
      headline: "Thrown by hand",
      description: "Made to order.",
    },
  ],
});

test("A SUCCESSFUL RUN PERSISTS PROPOSED VARIANTS", async () => {
  const fixture = ports({ ok: true, value: CLEAN_REPLY } as AiResult<unknown>);
  const outcome = await generateMetaCopy(
    { brief: brief(), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
    fixture.ports,
  );

  assert.equal(outcome.ok, true);
  assert.equal(outcome.proposed, 2);
  assert.equal(fixture.written.length, 1, "nothing was written");
  assert.equal(fixture.written[0].length, 2);
  for (const row of fixture.written[0]) {
    assert.equal(row.status, "proposed");
    assert.equal(row.batchId, BATCH);
    assert.equal(row.metaPipelineId, PIPELINE);
  }
});

test("BLOCKED VARIANTS ARE PERSISTED WITH THEIR REASON — before any refusal", async () => {
  // This is why an empty list can never mean "it ran and wrote nothing": the
  // rows go in first, and the refusal comes after.
  const blockedReply = JSON.stringify({
    variants: [
      {
        primaryText: "The best mugs in the world, guaranteed.",
        headline: "Free shipping on everything",
        description: "50% off today only.",
      },
    ],
  });
  const fixture = ports({ ok: true, value: blockedReply } as AiResult<unknown>);
  const outcome = await generateMetaCopy(
    { brief: brief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
    fixture.ports,
  );

  // The run is reported as unsuccessful...
  assert.equal(outcome.ok, false);
  assert.equal(outcome.proposed, 0);
  assert.equal(outcome.blocked, 1);
  // ...AND the row was written anyway, with the reason on it.
  assert.equal(fixture.written.length, 1);
  const row = fixture.written[0][0];
  assert.equal(row.status, "blocked");
  assert.ok(row.issueKind, "a blocked row must carry why");
  assert.ok((row.issues?.length ?? 0) > 0, "a blocked row must carry its issues");
  // Nothing was repaired to make it pass.
  assert.match(row.headline, /Free shipping on everything/);
});

test("A PROVIDER FAILURE WRITES NO ROWS, and says so rather than looking empty", async () => {
  // `network` is the AI door's OWN code for an unreachable provider. The queue's
  // `provider_unavailable` is a different vocabulary — the handler maps one to
  // the other — and using the wrong one here would test a code that can never
  // arrive from this port.
  const fixture = ports({
    ok: false,
    code: "network",
    message: "down",
    retryable: true,
  } as AiResult<unknown>);
  const outcome = await generateMetaCopy(
    { brief: brief(), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
    fixture.ports,
  );

  assert.equal(outcome.ok, false);
  assert.equal(fixture.written.length, 0);
  assert.ok(fixture.audits.some((entry) => entry.action === "creative.generation_refused"));

  // And THAT is the state the screen now shows, rather than an empty list.
  assert.equal(status({ run: { status: "failed", failureKind: "provider_unavailable" } }).state, "failed");
});

test("nothing in the generator applies copy to the ad — variants stay proposals", async () => {
  const fixture = ports({ ok: true, value: CLEAN_REPLY } as AiResult<unknown>);
  await generateMetaCopy(
    { brief: brief(), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
    fixture.ports,
  );
  // COMMENTS STRIPPED: the module's own header explains that a SELECTION writes
  // through `setMetaCreative`, and a raw scan matches that sentence rather than
  // any code.
  assert.doesNotMatch(
    read("lib/creative/copy-generation.ts"),
    /setMetaCreative|setMetaAdCreative|advanceMetaPipelineStage/,
  );
});

// ── the wiring ──────────────────────────────────────────────────────────────

const VARIANTS_ROUTE = read(
  "app/api/meta-pipelines/[metaPipelineId]/creative/variants/route.ts",
);

test("THE VARIANTS GET REPORTS THE RUN, not only the rows", () => {
  // Looked up by the batch the CLIENT asked about: a job it has not enqueued
  // has no claim row, and the newest stored batch is one that already finished.
  assert.match(
    VARIANTS_ROUTE,
    /findJobRun\(workspace\._id, "creative\.generate", requestedBatchId\)/,
  );
  assert.match(VARIANTS_ROUTE, /describeGenerationStatus\(/);
  assert.match(VARIANTS_ROUTE, /generation,/);
});

test("the job row is looked up SCOPED TO THE WORKSPACE", () => {
  // A batch id belonging to another tenant must read as missing.
  const repo = read("lib/db/repo/job-runs.ts");
  assert.match(repo, /JobRun\.findOne\(\{ workspaceId, jobType, jobKey \}\)/);
});

test("THE GET STILL SPENDS NOTHING — it reads two collections", () => {
  const get = VARIANTS_ROUTE.slice(
    VARIANTS_ROUTE.indexOf("export async function GET"),
    VARIANTS_ROUTE.indexOf("export async function POST"),
  );
  assert.doesNotMatch(get, /callAnthropic|enqueueWorkspaceJob|consumeRateLimit/);
});

test("the editor polls while the SERVER says it is worth it, and stops", () => {
  const editor = read("components/campaigns/ad/AdWorkspace.tsx");
  // The client holds no opinion about how long a generation takes.
  assert.match(editor, /payload\?\.generation\?\.polling/);
  assert.match(editor, /attempt >= MAX_POLLS/);
  assert.match(editor, /clearTimeout\(pollRef\.current\)/);
  // And the fixed sentence that could not tell the cases apart is gone.
  assert.doesNotMatch(editor, /refresh in a moment/i);
  assert.doesNotMatch(editor, /generateNote/);
});

test("the editor still applies a variant only on an explicit press", () => {
  // The bug fix must not have turned a proposal into an application.
  const editor = read("components/campaigns/ad/AdWorkspace.tsx");
  const load = editor.slice(editor.indexOf("async function loadVariants"));
  const body = load.slice(0, load.indexOf("async function useVariant"));
  assert.doesNotMatch(body, /setPrimaryText|setHeadline|setDescription/);
  assert.match(editor, /decision: "selected"/);
});

// ── exactly three, from one batch ───────────────────────────────────────────

test("A GENERATION ASKS FOR EXACTLY THREE, and three is the ceiling a caller can skip to", () => {
  // The count was never the bug — `DEFAULT_VARIANTS` has always been 3. What
  // produced "10+ options" was the SCREEN listing every batch ever generated.
  assert.equal(DEFAULT_VARIANTS, 3);
  assert.ok(MIN_VARIANTS <= DEFAULT_VARIANTS && DEFAULT_VARIANTS <= MAX_VARIANTS);

  // And the route defaults to it rather than to something larger.
  assert.match(
    read("app/api/meta-pipelines/[metaPipelineId]/creative/generate/route.ts"),
    /variantCount: input\.variantCount \?\? DEFAULT_VARIANTS/,
  );
});

test("THE VARIANTS GET RETURNS ONE BATCH, not every batch ever", () => {
  // The actual cause of the long list: each regenerate wrote three more and
  // the screen showed the union — 3 → 6 → 9 → 12.
  assert.match(VARIANTS_ROUTE, /findLatestVariantBatchId\(/);
  assert.doesNotMatch(VARIANTS_ROUTE, /listCreativeVariants\(workspace\._id, metaPipelineId\)/);
  // And it says which batch, so a regenerate can tell them apart.
  assert.match(VARIANTS_ROUTE, /batchId,/);

  // MATCHED ON THE CALL, NOT THE NAME. A first version asserted only that
  // `listCreativeVariantsForBatch` appeared, and a probe that called it with an
  // empty batch id and a limit of 200 — i.e. the old behaviour under the new
  // name — sailed past it. What has to be true is that NO batch means NO
  // variants, and that the limit is not widened back to a whole pipeline's
  // worth.
  assert.match(
    VARIANTS_ROUTE,
    /const variants = batchId\s*\n?\s*\? await listCreativeVariantsForBatch\(workspace\._id, metaPipelineId, batchId\)\s*\n?\s*: \[\];/,
  );
  assert.doesNotMatch(
    VARIANTS_ROUTE,
    /listCreativeVariantsForBatch\([^)]*,\s*\d{2,}\s*\)/,
    "the batch read must not be widened with a large limit",
  );
});

test("the batch read is SCOPED TO THE WORKSPACE, like every other read", () => {
  const repo = read("lib/db/repo/creative.ts");
  assert.match(repo, /MetaCreativeVariant\.find\(\{ workspaceId, metaPipelineId, batchId \}\)/);
  assert.match(repo, /MetaCreativeVariant\.findOne\(\{ workspaceId, metaPipelineId \}\)/);
});

test("REGENERATING REPLACES THE THREE ON SCREEN — it never appends", () => {
  const editor = read("components/campaigns/ad/AdWorkspace.tsx");
  // A new run clears the old batch before the new one lands, so a merchant
  // cannot press Use this on a stale option under a "writing…" banner.
  const generate = editor.slice(editor.indexOf("async function generate()"));
  const body = generate.slice(0, generate.indexOf("async function loadVariants"));
  assert.match(body, /setVariants\(\[\]\)/);
  assert.match(body, /setShownBatchId\(null\)/);
  // The list is keyed on the batch, so it re-mounts rather than reconciling.
  assert.match(editor, /key=\{shownBatchId \?\? "none"\}/);
});

test("the UI offers `Generate 3 more` and never an unbounded list", () => {
  const editor = read("components/campaigns/ad/AdWorkspace.tsx");
  assert.match(editor, /Generate 3 more/);
  assert.match(editor, /suggestions ready/);
  // The old permanent-empty message is still gone.
  assert.doesNotMatch(editor, /refresh in a moment/i);
});

test("A REFUSED OPTION IS NOT COUNTED AS A SUGGESTION", () => {
  // "3 suggestions ready" over two offers and one refusal would be counting a
  // refusal as an option.
  const editor = read("components/campaigns/ad/AdWorkspace.tsx");
  assert.match(editor, /variants\.filter\(\(variant\) => variant\.status !== "blocked"\)/);
  assert.match(editor, /refused/);
});

// ── three angles, not three rewrites ────────────────────────────────────────

test("THE PROMPT ASKS FOR A DIFFERENT ANGLE PER VARIANT", () => {
  const prompt = buildCopyPrompt({
    workspaceId: WORKSPACE,
    businessName: "Clayfield",
    landingPageUrl: "https://example.com/mugs",
    facts: { product: ["Hand-thrown stoneware mugs"], policy: [] },
    subject: "Stoneware mugs",
    concept: null,
    style: null,
    callToAction: "SHOP_NOW",
    placement: "feed_square",
    variantCount: 3,
  });

  assert.match(prompt, /MUST TAKE A DIFFERENT ANGLE/);
  for (const angle of ["what the thing IS", "PROBLEM it solves", "BENEFIT", "CAPABILITY", "who it is FOR"]) {
    assert.ok(prompt.includes(angle), angle);
  }
  assert.match(prompt, /Do not repeat a core claim or a headline concept/);
  // FEWER STRONG VARIANTS BEAT PADDING: the app would rather be given two real
  // angles than three rewrites of one.
  assert.match(prompt, /write fewer strong variants rather than/);
});

test("THE ANGLES ARE WITHIN THE EVIDENCE — the hard rules are unchanged", () => {
  // Variety is asked for INSIDE the facts, never as licence to reach outside
  // them. Weakening the grounding to make three different options appear is
  // the one thing this must not do.
  const prompt = buildCopyPrompt({
    workspaceId: WORKSPACE,
    businessName: "Clayfield",
    landingPageUrl: null,
    facts: { product: ["Hand-thrown stoneware mugs"], policy: [] },
    subject: null,
    concept: null,
    style: null,
    callToAction: "SHOP_NOW",
    placement: "feed_square",
    variantCount: 3,
  });
  assert.match(prompt, /Use ONLY the facts listed above/);
  assert.match(prompt, /No prices, percentages, discounts/);
  assert.match(prompt, /No superlatives/);
  assert.match(prompt, /choosing only angles the facts support/);
});

test("a single-variant brief gets no diversity block", () => {
  // One variant cannot differ from anything, and the instruction would be
  // noise the model has to reconcile with "return exactly 1".
  const prompt = buildCopyPrompt({
    workspaceId: WORKSPACE,
    businessName: "Clayfield",
    landingPageUrl: null,
    facts: { product: ["Mugs"], policy: [] },
    subject: null,
    concept: null,
    style: null,
    callToAction: "SHOP_NOW",
    placement: "feed_square",
    variantCount: 1,
  });
  assert.doesNotMatch(prompt, /MUST TAKE A DIFFERENT ANGLE/);
});

test("DIVERSITY IS ASKED FOR, NEVER ENFORCED IN CODE", () => {
  // Deciding two sentences "mean the same thing" is a judgement this project
  // does not make about a merchant's own copy — so a run that returns three
  // rewrites still stores three rows and the merchant can see it did.
  const generator = read("lib/creative/copy-generation.ts");
  assert.doesNotMatch(generator, /similarity|dedupe|deduplicate|distinct/i);
});
