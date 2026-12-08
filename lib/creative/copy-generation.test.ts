import { test } from "node:test";
import assert from "node:assert/strict";

import {
  generateMetaCopy,
  parseVariants,
  type CopyGenerationPorts,
} from "./copy-generation";
import { ANTHROPIC_MODEL, type AiResult } from "../ai/anthropic";
import type { CreativeBriefInput } from "./brief";
import type { RecordVariantInput } from "../db/repo/creative";

// ─────────────────────────────────────────────────────────────────────────────
// AI COPY GENERATION, DRIVEN BY FIXTURES.
//
// The ports exist for this: no API key, no network, no database, and every
// refusal path reachable on demand — a malformed reply, a blocked claim, a cost
// ceiling, a provider outage.
//
// The properties under test are the three gates and what is recorded:
//
//   · a variant that fails SENDABILITY or GROUNDING is stored as `blocked`
//     WITH its reason, never discarded and never repaired;
//   · nothing is applied to the pipeline — this module writes no copy anywhere
//     except its own variant rows;
//   · every run leaves an audit row, including the refusals.
// ─────────────────────────────────────────────────────────────────────────────

const WORKSPACE = "11111111-2222-4333-8444-555555555555";
const PIPELINE = "b1f3c2d4-0000-4000-8000-000000000001";
const BATCH = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function brief(overrides: Partial<CreativeBriefInput> = {}): CreativeBriefInput {
  return {
    workspaceId: WORKSPACE,
    businessName: "Pixelfex",
    landingPageUrl: "https://example.com/wall-art",
    facts: { product: ["Handmade framed wall art"], policy: ["30-day returns"] },
    subject: "Framed wall art",
    concept: "gift",
    style: "premium",
    callToAction: "SHOP_NOW",
    placement: "feed_square",
    variantCount: 2,
    ...overrides,
  };
}

interface Log {
  recorded: RecordVariantInput[][];
  audits: { action: string; outcome: string; detail: Record<string, unknown> }[];
  prompts: string[];
  meteredWorkspaces: string[];
}

function harness(
  reply: string | AiResult<never>,
): { ports: CopyGenerationPorts; log: Log } {
  const log: Log = { recorded: [], audits: [], prompts: [], meteredWorkspaces: [] };

  const ports: CopyGenerationPorts = {
    callAi: async (options, prompt, parse) => {
      log.prompts.push(prompt);
      log.meteredWorkspaces.push(options.workspaceId);
      if (typeof reply !== "string") return reply;
      try {
        return { ok: true, value: parse(reply) };
      } catch {
        return {
          ok: false,
          code: "malformed_response",
          message: "unreadable",
          retryable: true,
        };
      }
    },
    recordVariants: async (workspaceId, variants) => {
      assert.equal(workspaceId, WORKSPACE, "every write is workspace-scoped");
      log.recorded.push([...variants]);
      return [];
    },
    appendAudit: async (entry) => {
      assert.equal(entry.workspaceId, WORKSPACE);
      log.audits.push({
        action: entry.action,
        outcome: entry.outcome ?? "success",
        detail: (entry.detail ?? {}) as Record<string, unknown>,
      });
    },
  };

  return { ports, log };
}

const CLEAN_REPLY = JSON.stringify({
  variants: [
    {
      primaryText: "Wall art, made by hand and framed ready to hang.",
      headline: "Handmade wall art",
      description: "See the collection",
    },
    {
      primaryText: "Framed pieces for a wall that needs something.",
      headline: "Framed wall art",
      description: "Browse now",
    },
  ],
});

// ── the happy path ─────────────────────────────────────────────────────────

test("CLEAN VARIANTS ARE STORED AS `proposed`, WITH PROVENANCE", () => {
  return (async () => {
    const { ports, log } = harness(CLEAN_REPLY);
    const outcome = await generateMetaCopy(
      { brief: brief(), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: "user-1" },
      ports,
    );

    assert.equal(outcome.ok, true);
    assert.equal(outcome.proposed, 2);
    assert.equal(outcome.blocked, 0);

    const rows = log.recorded[0];
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.status, "proposed");
      assert.equal(row.metaPipelineId, PIPELINE);
      assert.equal(row.batchId, BATCH);
      assert.equal(row.model, ANTHROPIC_MODEL);
      assert.equal(row.concept, "gift");
      assert.equal(row.style, "premium");
      assert.ok(row.briefFingerprint.length > 16, "provenance must be recorded");
      assert.equal(row.issueKind, null);
    }
  })();
});

test("THE PROMPT IS THE BRIEF'S, AND THE CALL IS METERED ON THIS WORKSPACE", () => {
  return (async () => {
    const { ports, log } = harness(CLEAN_REPLY);
    await generateMetaCopy(
      { brief: brief(), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );
    assert.equal(log.prompts.length, 1);
    assert.match(log.prompts[0], /Handmade framed wall art/);
    assert.deepEqual(log.meteredWorkspaces, [WORKSPACE]);
  })();
});

test("NOTHING IS APPLIED TO THE PIPELINE — generation only proposes", () => {
  return (async () => {
    // The ports do not even include a pipeline writer. This asserts the shape:
    // if a future edit reached for one, it would have to appear here.
    const { ports } = harness(CLEAN_REPLY);
    assert.deepEqual(Object.keys(ports).sort(), ["appendAudit", "callAi", "recordVariants"]);
  })();
});

// ── the gates ──────────────────────────────────────────────────────────────

test("AN UNGROUNDED CLAIM IS BLOCKED, STORED, AND CARRIES ITS REASON", () => {
  return (async () => {
    const reply = JSON.stringify({
      variants: [
        {
          primaryText: "40% off this week only — the best wall art in India.",
          headline: "Free shipping always",
          description: "Guaranteed",
        },
        {
          primaryText: "Wall art, made by hand.",
          headline: "Handmade wall art",
          description: "See the collection",
        },
      ],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: brief(), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: "user-1" },
      ports,
    );

    assert.equal(outcome.ok, true, "one clean variant still makes this a success");
    assert.equal(outcome.proposed, 1);
    assert.equal(outcome.blocked, 1);

    const blocked = log.recorded[0].find((row) => row.status === "blocked");
    assert.ok(blocked, "the blocked variant must be STORED, not discarded");
    assert.ok(blocked.issueKind, "it must carry a countable reason code");
    assert.ok((blocked.issues ?? []).length >= 3, "every issue is recorded");
    for (const issue of blocked.issues ?? []) {
      assert.ok(issue.message.length > 20, "each issue carries a merchant sentence");
      assert.ok(issue.phrase.length > 0);
    }
  })();
});

test("A BLOCKED VARIANT IS NEVER REPAIRED — the text is stored verbatim", () => {
  return (async () => {
    const offending = "40% off this week only.";
    const reply = JSON.stringify({
      variants: [{ primaryText: offending, headline: "Wall art", description: "Browse" }],
    });
    const { ports, log } = harness(reply);
    await generateMetaCopy(
      { brief: brief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );
    assert.equal(log.recorded[0][0].primaryText, offending);
  })();
});

test("A LENGTH PROBLEM IS BLOCKED THROUGH THE SAME `validateCreative` AS HAND-WRITTEN COPY", () => {
  return (async () => {
    const reply = JSON.stringify({
      variants: [{ primaryText: "Wall art.", headline: "h".repeat(300), description: "Browse" }],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: brief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );
    assert.equal(outcome.ok, false);
    const row = log.recorded[0][0];
    assert.equal(row.status, "blocked");
    assert.ok((row.sendabilityProblems ?? []).length > 0);
    assert.match((row.sendabilityProblems ?? [])[0], /beyond what this app will send/);
  })();
});

test("A RENDERING WARNING DOES NOT BLOCK, and is stored with the variant", () => {
  return (async () => {
    const reply = JSON.stringify({
      variants: [
        { primaryText: "Wall art.", headline: "h".repeat(60), description: "Browse" },
      ],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: brief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );
    assert.equal(outcome.ok, true);
    const row = log.recorded[0][0];
    assert.equal(row.status, "proposed");
    assert.ok((row.warnings ?? []).length > 0, "the warning is kept, not hidden");
  })();
});

test("EVERY VARIANT BLOCKED IS A REFUSAL THAT NAMES WHAT TO DO", () => {
  return (async () => {
    const reply = JSON.stringify({
      variants: [
        { primaryText: "The best wall art, guaranteed.", headline: "40% off", description: "Hurry" },
      ],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: brief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );

    assert.equal(outcome.ok, false);
    assert.equal(outcome.refusal?.code, "no_usable_variants");
    assert.match(outcome.refusal?.message ?? "", /add the missing facts/i);
    assert.match(outcome.refusal?.message ?? "", /Nothing about your ad has changed/);
    // The rows are still written, so the reason survives the request.
    assert.equal(log.recorded[0].length, 1);
    // …and the run is audited as a refusal rather than a success.
    const audit = log.audits.find((entry) => entry.action === "creative.generated");
    assert.equal(audit?.outcome, "refused");
  })();
});

// ── the brief gate: nothing is spent ───────────────────────────────────────

test("AN INVALID BRIEF IS REFUSED WITHOUT CALLING THE PROVIDER AT ALL", () => {
  return (async () => {
    const { ports, log } = harness(CLEAN_REPLY);
    const outcome = await generateMetaCopy(
      {
        brief: brief({ subject: null, facts: { product: [], policy: [] } }),
        metaPipelineId: PIPELINE,
        batchId: BATCH,
        actorUserId: "user-1",
      },
      ports,
    );

    assert.equal(outcome.ok, false);
    assert.equal(outcome.refusal?.code, "brief_invalid");
    assert.deepEqual(log.prompts, [], "no prompt was built, so nothing was spent");
    assert.deepEqual(log.recorded, []);
    assert.equal(log.audits[0].action, "creative.generation_refused");
    assert.equal(log.audits[0].outcome, "refused");
  })();
});

// ── provider failures ─────────────────────────────────────────────────────

test("A MALFORMED REPLY IS A STATED REFUSAL, NOT A HALF-READ RESULT", () => {
  return (async () => {
    for (const reply of [
      "not json at all",
      JSON.stringify({ variants: [] }),
      JSON.stringify({ variants: [{ primaryText: "x" }] }),
      JSON.stringify({ variants: ["a string"] }),
      JSON.stringify({ nope: true }),
    ]) {
      const { ports, log } = harness(reply);
      const outcome = await generateMetaCopy(
        { brief: brief(), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
        ports,
      );
      assert.equal(outcome.ok, false, reply);
      assert.equal(outcome.refusal?.code, "provider");
      assert.deepEqual(log.recorded, [], "nothing is stored from an unreadable reply");
    }
  })();
});

test("a cost-ceiling refusal is audited as REFUSED and reported as not retryable", () => {
  return (async () => {
    const { ports, log } = harness({
      ok: false,
      code: "cost_ceiling",
      message: "estimated spend, not a bill",
      retryable: false,
    } as AiResult<never>);

    const outcome = await generateMetaCopy(
      { brief: brief(), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );
    assert.equal(outcome.refusal?.code, "provider");
    if (outcome.refusal?.code !== "provider") return;
    assert.equal(outcome.refusal.failure, "cost_ceiling");
    assert.equal(outcome.refusal.retryable, false);
    assert.equal(log.audits[0].outcome, "refused");
  })();
});

test("a transient provider failure is audited as a FAILURE and stays retryable", () => {
  return (async () => {
    const { ports, log } = harness({
      ok: false,
      code: "network",
      message: "could not be reached",
      retryable: true,
    } as AiResult<never>);

    const outcome = await generateMetaCopy(
      { brief: brief(), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );
    assert.equal(outcome.refusal?.code, "provider");
    if (outcome.refusal?.code !== "provider") return;
    assert.equal(outcome.refusal.retryable, true);
    assert.equal(log.audits[0].outcome, "failure");
  })();
});

// ── the audit record ──────────────────────────────────────────────────────

test("A SUCCESSFUL RUN RECORDS COUNTS AND THE BLOCK REASONS, NOT THE COPY", () => {
  return (async () => {
    const reply = JSON.stringify({
      variants: [
        { primaryText: "40% off.", headline: "Wall art", description: "Browse" },
        { primaryText: "Wall art, by hand.", headline: "Handmade", description: "Browse" },
      ],
    });
    const { ports, log } = harness(reply);
    await generateMetaCopy(
      { brief: brief(), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: "user-1" },
      ports,
    );

    const audit = log.audits.find((entry) => entry.action === "creative.generated");
    assert.ok(audit);
    assert.equal(audit.detail.proposed, 1);
    assert.equal(audit.detail.blocked, 1);
    assert.deepEqual(audit.detail.issueKinds, ["unsupported_specific"]);
    assert.equal(audit.detail.model, ANTHROPIC_MODEL);
    assert.equal(audit.detail.batchId, BATCH);

    // The audit log is retained 24 months and outlives the Workspace, so it
    // carries counts and codes — never the generated text itself.
    const serialized = JSON.stringify(audit.detail);
    assert.doesNotMatch(serialized, /40% off|Wall art, by hand/);
  })();
});

// ── the parser ────────────────────────────────────────────────────────────

test("the parser tolerates a code fence and nothing else", () => {
  const fenced = "```json\n{\"variants\":[{\"primaryText\":\"a\",\"headline\":\"b\",\"description\":\"c\"}]}\n```";
  assert.equal(parseVariants(fenced, 1).length, 1);
  assert.throws(() => parseVariants("Here you go: {…}", 1));
});

test("the parser COLLAPSES whitespace and takes at most the count asked for", () => {
  const reply = JSON.stringify({
    variants: [
      { primaryText: "a\n\n b", headline: "  c  ", description: "d" },
      { primaryText: "e", headline: "f", description: "g" },
      { primaryText: "h", headline: "i", description: "j" },
    ],
  });
  const parsed = parseVariants(reply, 2);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].primaryText, "a b");
  assert.equal(parsed[0].headline, "c");
});

// ─────────────────────────────────────────────────────────────────────────────
// CAROUSEL GENERATION — a shared primary text plus one card per selected
// product, each card carrying the exact `shopifyProductRef` it is for.
// ─────────────────────────────────────────────────────────────────────────────

const CARD_A = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CARD_B = "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CARD_C = "33333333-cccc-4ccc-8ccc-cccccccccccc";

function carouselBrief(overrides: Partial<CreativeBriefInput> = {}): CreativeBriefInput {
  return brief({
    subject: "a carousel of 2 products from this shop: Oak Chair, Oak Table",
    facts: { product: ["Handmade oak furniture, made in-house."], policy: [] },
    cards: [
      {
        shopifyProductRef: CARD_A,
        title: "Oak Chair",
        facts: ["Oak Chair is a product this shop sells.", "Oak Chair is listed at ₹120."],
      },
      {
        shopifyProductRef: CARD_B,
        title: "Oak Table",
        facts: ["Oak Table is a product this shop sells.", "Oak Table is listed at ₹420."],
      },
    ],
    ...overrides,
  });
}

function cleanCarouselReply(): string {
  return JSON.stringify({
    variants: [
      {
        primaryText: "Handmade oak furniture for every room in the house.",
        cards: [
          { shopifyProductRef: CARD_A, headline: "Oak Chair", description: "Solid oak" },
          { shopifyProductRef: CARD_B, headline: "Oak Table", description: "Seats six" },
        ],
      },
    ],
  });
}

test("A CAROUSEL VARIANT CONTAINS A CARD FOR EVERY SELECTED PRODUCT", () => {
  return (async () => {
    const three = carouselBrief({
      variantCount: 1,
      cards: [
        ...carouselBrief().cards!,
        { shopifyProductRef: CARD_C, title: "Oak Bench", facts: ["Oak Bench is a product this shop sells."] },
      ],
    });
    const reply = JSON.stringify({
      variants: [
        {
          primaryText: "Handmade oak furniture for every room.",
          cards: [
            { shopifyProductRef: CARD_A, headline: "Oak Chair", description: "Solid oak" },
            { shopifyProductRef: CARD_B, headline: "Oak Table", description: "Seats six" },
            { shopifyProductRef: CARD_C, headline: "Oak Bench", description: "" },
          ],
        },
      ],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: three, metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: "user-1" },
      ports,
    );

    assert.equal(outcome.ok, true);
    const row = log.recorded[0][0];
    assert.equal(row.format, "carousel");
    assert.equal(row.cards?.length, 3, "every selected product must get a card");
    assert.deepEqual(
      (row.cards ?? []).map((c) => c.shopifyProductRef).sort(),
      [CARD_A, CARD_B, CARD_C].sort(),
    );
  })();
});

test("EACH CARD IS MAPPED TO THE EXACT PRODUCT IT NAMED, never by position", () => {
  return (async () => {
    // The reply lists Card B's product BEFORE Card A's — the stored row must
    // still tie each headline to the ref it was returned under, not the slot.
    const reply = JSON.stringify({
      variants: [
        {
          primaryText: "Handmade oak furniture for every room in the house.",
          cards: [
            { shopifyProductRef: CARD_B, headline: "Oak Table", description: "Seats six" },
            { shopifyProductRef: CARD_A, headline: "Oak Chair", description: "Solid oak" },
          ],
        },
      ],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: carouselBrief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );
    assert.equal(outcome.ok, true);
    const row = log.recorded[0][0];
    const byRef = new Map((row.cards ?? []).map((c) => [c.shopifyProductRef, c]));
    assert.equal(byRef.get(CARD_A)?.headline, "Oak Chair");
    assert.equal(byRef.get(CARD_B)?.headline, "Oak Table");
  })();
});

test("CLEAN CAROUSEL COPY IS STORED AS `proposed`, WITH THE FORMAT AND THE CARDS", () => {
  return (async () => {
    const { ports, log } = harness(cleanCarouselReply());
    const outcome = await generateMetaCopy(
      { brief: carouselBrief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: "user-1" },
      ports,
    );
    assert.equal(outcome.ok, true);
    assert.equal(outcome.proposed, 1);
    const row = log.recorded[0][0];
    assert.equal(row.status, "proposed");
    assert.equal(row.format, "carousel");
    assert.equal(row.cards?.length, 2);
  })();
});

// ─────────────────────────────────────────────────────────────────────────────
// A CARD-LEVEL CONTENT VIOLATION IS A `blocked` VARIANT, NOT A RETRY.
//
// These six pinned the opposite until an over-long card description took down
// a real run: `parseVariants` threw for each of them, the transport reported
// `malformed_response`, the queue classified that as a transient PROVIDER
// failure and retried the whole batch — forever, because asking the model
// again produces different wrong content, not a fix. The workspace's hourly AI
// budget went with it and no variant row was ever written, so the merchant was
// shown "it stopped without a recorded reason".
//
// The contract now: the reply is READ (schema), the violation is RECORDED
// against the variant with the sentence a merchant sees, and the run is NOT
// retried. `assertNotRetryable` is the half that matters most — it is what a
// regression would break first.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The outcome must never be the retryable provider refusal.
 *
 * `provider` is the ONLY refusal `creative-generate.ts` maps to
 * `provider_unavailable`, which `retry.ts` treats as retryable. Anything else
 * (here: `no_usable_variants`) becomes `not_authorized` — terminal.
 */
function assertNotRetryable(outcome: Awaited<ReturnType<typeof generateMetaCopy>>) {
  assert.notEqual(
    outcome.refusal?.code,
    "provider",
    "a card-level content violation must not be reported as a retryable provider failure",
  );
}

/** Every stored reason for one blocked variant, as a merchant would read it. */
function blockedReasons(rows: RecordVariantInput[]): string[] {
  assert.equal(rows.length, 1, "the variant must be STORED, not discarded");
  assert.equal(rows[0].status, "blocked");
  const reasons = rows[0].sendabilityProblems ?? [];
  assert.ok(reasons.length > 0, "a blocked variant must carry a visible reason");
  for (const reason of reasons) {
    assert.ok(reason.length > 10, `reason is not a sentence: ${reason}`);
  }
  return reasons;
}

test("A REPLY MISSING A CARD FOR A SELECTED PRODUCT IS BLOCKED, never retried", () => {
  return (async () => {
    const reply = JSON.stringify({
      variants: [
        {
          primaryText: "Handmade oak furniture.",
          // CARD_B is missing entirely.
          cards: [{ shopifyProductRef: CARD_A, headline: "Oak Chair", description: "Solid oak" }],
        },
      ],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: carouselBrief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );
    assert.equal(outcome.ok, false);
    assertNotRetryable(outcome);
    assert.equal(outcome.refusal?.code, "no_usable_variants");
    // …and the reason NAMES THE PRODUCT that was skipped.
    const reasons = blockedReasons(log.recorded[0]);
    assert.ok(
      reasons.some((r) => r.includes("Oak Table")),
      `no reason named the missing product: ${JSON.stringify(reasons)}`,
    );
  })();
});

test("A REPLY NAMING A PRODUCT THAT WAS NOT SELECTED IS BLOCKED, never retried", () => {
  return (async () => {
    const reply = JSON.stringify({
      variants: [
        {
          primaryText: "Handmade oak furniture.",
          cards: [
            { shopifyProductRef: CARD_A, headline: "Oak Chair", description: "Solid oak" },
            { shopifyProductRef: "not-a-selected-product", headline: "Oak Table", description: "Seats six" },
          ],
        },
      ],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: carouselBrief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );
    assert.equal(outcome.ok, false);
    assertNotRetryable(outcome);
    const reasons = blockedReasons(log.recorded[0]);
    assert.ok(
      reasons.some((r) => /not in this ad/i.test(r)),
      `no reason named the stray card: ${JSON.stringify(reasons)}`,
    );
  })();
});

test("A DUPLICATE CARD REFERENCE IS BLOCKED, never retried", () => {
  return (async () => {
    const reply = JSON.stringify({
      variants: [
        {
          primaryText: "Handmade oak furniture.",
          cards: [
            { shopifyProductRef: CARD_A, headline: "Oak Chair", description: "Solid oak" },
            { shopifyProductRef: CARD_A, headline: "Oak Chair again", description: "" },
          ],
        },
      ],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: carouselBrief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );
    assert.equal(outcome.ok, false);
    assertNotRetryable(outcome);
    blockedReasons(log.recorded[0]);
  })();
});

test("A CARD HEADLINE OVER META'S 45-CHARACTER LIMIT IS BLOCKED, never truncated and never retried", () => {
  return (async () => {
    const long = "h".repeat(46);
    const reply = JSON.stringify({
      variants: [
        {
          primaryText: "Handmade oak furniture.",
          cards: [
            { shopifyProductRef: CARD_A, headline: long, description: "" },
            { shopifyProductRef: CARD_B, headline: "Oak Table", description: "" },
          ],
        },
      ],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: carouselBrief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );
    assert.equal(outcome.ok, false);
    assertNotRetryable(outcome);
    const reasons = blockedReasons(log.recorded[0]);
    assert.ok(reasons.some((r) => r.includes("45")), `no reason cited the limit: ${JSON.stringify(reasons)}`);
    // NEVER TRUNCATED: the card is stored exactly as the model wrote it.
    const stored = (log.recorded[0][0].cards ?? []).find((c) => c.shopifyProductRef === CARD_A);
    assert.equal(stored?.headline, long);
  })();
});

test("A CARD DESCRIPTION OVER META'S 18-CHARACTER LIMIT IS BLOCKED, never truncated and never retried", () => {
  return (async () => {
    // THE EXACT SHAPE THAT CAUSED THE INCIDENT. 18 characters is small enough
    // that a model overshoots it routinely; it must cost one option, never a
    // retry loop.
    const long = "d".repeat(19);
    const reply = JSON.stringify({
      variants: [
        {
          primaryText: "Handmade oak furniture.",
          cards: [
            { shopifyProductRef: CARD_A, headline: "Oak Chair", description: long },
            { shopifyProductRef: CARD_B, headline: "Oak Table", description: "" },
          ],
        },
      ],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: carouselBrief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );
    assert.equal(outcome.ok, false);
    assertNotRetryable(outcome);
    const reasons = blockedReasons(log.recorded[0]);
    assert.ok(reasons.some((r) => r.includes("18")), `no reason cited the limit: ${JSON.stringify(reasons)}`);
    const stored = (log.recorded[0][0].cards ?? []).find((c) => c.shopifyProductRef === CARD_A);
    assert.equal(stored?.description, long, "the card is stored verbatim, never clipped");
  })();
});

test("AN EMPTY CARD HEADLINE IS BLOCKED, never retried — the description alone may be empty", () => {
  return (async () => {
    const reply = JSON.stringify({
      variants: [
        {
          primaryText: "Handmade oak furniture.",
          cards: [
            { shopifyProductRef: CARD_A, headline: "", description: "" },
            { shopifyProductRef: CARD_B, headline: "Oak Table", description: "" },
          ],
        },
      ],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: carouselBrief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );
    assert.equal(outcome.ok, false);
    assertNotRetryable(outcome);
    blockedReasons(log.recorded[0]);
  })();
});

test("ONE BAD CARD COSTS ONE OPTION, NOT THE WHOLE BATCH", () => {
  return (async () => {
    // The batch-level consequence of the fix: a run where two variants are
    // clean and one overshoots by a character still OFFERS THE TWO. Under the
    // old parse gate the single bad card threw and all three were lost.
    const reply = JSON.stringify({
      variants: [
        {
          primaryText: "Handmade oak furniture for every room.",
          cards: [
            { shopifyProductRef: CARD_A, headline: "Oak Chair", description: "Solid oak" },
            { shopifyProductRef: CARD_B, headline: "Oak Table", description: "Seats six" },
          ],
        },
        {
          primaryText: "Oak pieces, made by hand.",
          cards: [
            { shopifyProductRef: CARD_A, headline: "Oak Chair", description: "d".repeat(19) },
            { shopifyProductRef: CARD_B, headline: "Oak Table", description: "" },
          ],
        },
        {
          primaryText: "Furniture made in our own workshop.",
          cards: [
            { shopifyProductRef: CARD_A, headline: "Oak Chair", description: "" },
            { shopifyProductRef: CARD_B, headline: "Oak Table", description: "" },
          ],
        },
      ],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: carouselBrief({ variantCount: 3 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );

    assert.equal(outcome.ok, true, "two clean options still make this a success");
    assert.equal(outcome.proposed, 2);
    assert.equal(outcome.blocked, 1);
    assert.equal(log.recorded[0].length, 3, "all three are stored, verdicts and all");
  })();
});

test("A CARD CLAIMING ANOTHER CARD'S FACT IS BLOCKED — grounding is isolated per product", () => {
  return (async () => {
    // Card A's headline states a figure that is only Card B's fact (420) —
    // Card A's own facts say 120. Cross-card contamination must be caught
    // even though "420" is a real, supplied fact about the SHOP.
    const reply = JSON.stringify({
      variants: [
        {
          primaryText: "Handmade oak furniture for every room.",
          cards: [
            { shopifyProductRef: CARD_A, headline: "Oak Chair", description: "₹420" },
            { shopifyProductRef: CARD_B, headline: "Oak Table", description: "Seats six" },
          ],
        },
      ],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: carouselBrief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: "user-1" },
      ports,
    );
    assert.equal(outcome.ok, false, "the only variant is blocked");
    const row = log.recorded[0][0];
    assert.equal(row.status, "blocked");
    assert.ok(
      (row.issues ?? []).some((issue) => issue.field.includes(CARD_A)),
      "the issue must be attributed to the card that made the claim",
    );
  })();
});

test("A CARD GROUNDED IN ITS OWN FACT IS NOT BLOCKED BY ANOTHER CARD'S PRICE", () => {
  return (async () => {
    // Card A correctly states ITS OWN price (120); Card B's different price
    // (420) must not make Card A's true claim look unsupported or vice versa.
    const reply = JSON.stringify({
      variants: [
        {
          primaryText: "Handmade oak furniture for every room.",
          cards: [
            { shopifyProductRef: CARD_A, headline: "Oak Chair", description: "₹120" },
            { shopifyProductRef: CARD_B, headline: "Oak Table", description: "₹420" },
          ],
        },
      ],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: carouselBrief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: "user-1" },
      ports,
    );
    assert.equal(outcome.ok, true);
    assert.equal(log.recorded[0][0].status, "proposed");
  })();
});

test("THE SHARED PRIMARY TEXT IS GROUNDED ACROSS EVERY SELECTED PRODUCT'S FACTS", () => {
  return (async () => {
    // "120" is Card A's own fact and nothing else's — the shared primary text
    // must still be able to draw on it, because it is one of the facts about
    // the whole set the carousel is built from.
    const reply = JSON.stringify({
      variants: [
        {
          primaryText: "Oak furniture from ₹120.",
          cards: [
            { shopifyProductRef: CARD_A, headline: "Oak Chair", description: "" },
            { shopifyProductRef: CARD_B, headline: "Oak Table", description: "" },
          ],
        },
      ],
    });
    const { ports, log } = harness(reply);
    const outcome = await generateMetaCopy(
      { brief: carouselBrief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: "user-1" },
      ports,
    );
    assert.equal(outcome.ok, true);
    assert.equal(log.recorded[0][0].status, "proposed");
  })();
});

test("THE CAROUSEL PROMPT NAMES EVERY PRODUCT BY ITS EXACT REF, and forbids cross-card facts", () => {
  return (async () => {
    const { ports, log } = harness(cleanCarouselReply());
    await generateMetaCopy(
      { brief: carouselBrief({ variantCount: 1 }), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
      ports,
    );
    const prompt = log.prompts[0];
    assert.match(prompt, new RegExp(CARD_A));
    assert.match(prompt, new RegExp(CARD_B));
    assert.match(prompt, /never a fact or a claim that belongs to a different card/);
    assert.match(prompt, /"cards":\[\{"shopifyProductRef"/);
  })();
});

test("SINGLE-IMAGE GENERATION IS BYTE-IDENTICAL — no `cards` field, no carousel prompt block", () => {
  return (async () => {
    const { ports, log } = harness(CLEAN_REPLY);
    const outcome = await generateMetaCopy(
      { brief: brief(), metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: "user-1" },
      ports,
    );
    assert.equal(outcome.ok, true);
    for (const row of log.recorded[0]) {
      assert.equal(row.format, "single_image");
      assert.equal(row.cards, undefined);
    }
    assert.doesNotMatch(log.prompts[0], /CAROUSEL/);
  })();
});
