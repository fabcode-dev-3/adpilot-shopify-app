import { test } from "node:test";
import assert from "node:assert/strict";

import { generateCreativeAsset, type AssetGenerationPorts } from "./asset-generation";
import { IMAGE_MODEL } from "../images/replicate";
import type { AiResult } from "../ai/anthropic";
import type { GeneratedImage } from "../images/replicate";
import type { CreativeBriefInput } from "./brief";
import type { CreativeAssetAttrs } from "../db/models";

// ─────────────────────────────────────────────────────────────────────────────
// IMAGE GENERATION, DRIVEN BY FIXTURES. No token, no network, no S3, no Mongo.
//
// The order is the whole design, and these tests assert it:
//
//   the row already exists → generate → STORE THE BYTES → mark `ready`
//
// A row claiming `ready` with a key that holds nothing would be a broken image
// in a merchant's ad, so the store must precede the status write; and a failure
// must leave a `failed` row carrying a classified code, because a merchant who
// was charged an operation always has a reason to read.
// ─────────────────────────────────────────────────────────────────────────────

const WORKSPACE = "11111111-2222-4333-8444-555555555555";
const PIPELINE = "b1f3c2d4-0000-4000-8000-000000000001";
const ASSET = "cccccccc-dddd-4eee-8fff-000000000000";

function brief(overrides: Partial<CreativeBriefInput> = {}): CreativeBriefInput {
  return {
    workspaceId: WORKSPACE,
    businessName: "Pixelfex",
    landingPageUrl: "https://example.com/wall-art",
    facts: { product: ["Handmade framed wall art"], policy: [] },
    subject: "Framed wall art",
    concept: "product_showcase",
    style: "premium",
    callToAction: "SHOP_NOW",
    placement: "feed_square",
    variantCount: 1,
    ...overrides,
  };
}

function assetRow(overrides: Partial<CreativeAssetAttrs> = {}): CreativeAssetAttrs {
  return {
    _id: ASSET,
    workspaceId: WORKSPACE,
    metaPipelineId: PIPELINE,
    status: "queued",
    placement: "feed_square",
    aspectRatio: "1:1",
    concept: "product_showcase",
    style: "premium",
    briefFingerprint: "fingerprint-abc",
    provider: "replicate",
    model: IMAGE_MODEL,
    s3Key: null,
    contentType: null,
    byteSize: null,
    metaImageHash: null,
    metaUploadedAt: null,
    selectedAt: null,
    lastErrorCode: null,
    lastErrorAt: null,
    requestedByUserId: "user-1",
    createdAt: new Date("2026-09-08T00:00:00.000Z"),
    updatedAt: new Date("2026-09-08T00:00:00.000Z"),
    ...overrides,
  } as CreativeAssetAttrs;
}

interface Log {
  calls: string[];
  prompts: string[];
  ratios: string[];
  stored: { workspaceId: string; assetId: string; contentType: string; byteSize: number }[];
  ready: { s3Key: string; contentType: string; byteSize: number }[];
  failed: string[];
  audits: { action: string; outcome: string; detail: Record<string, unknown> }[];
}

interface HarnessOptions {
  row?: CreativeAssetAttrs | null;
  generated?: AiResult<GeneratedImage>;
  storeThrows?: boolean;
}

function harness(options: HarnessOptions = {}): { ports: AssetGenerationPorts; log: Log } {
  const log: Log = {
    calls: [],
    prompts: [],
    ratios: [],
    stored: [],
    ready: [],
    failed: [],
    audits: [],
  };

  const ports: AssetGenerationPorts = {
    findAsset: async (workspaceId, assetId) => {
      assert.equal(workspaceId, WORKSPACE, "every read is workspace-scoped");
      assert.equal(assetId, ASSET);
      log.calls.push("find");
      return options.row === undefined ? assetRow() : options.row;
    },
    generate: async ({ workspaceId, prompt, aspectRatio }) => {
      assert.equal(workspaceId, WORKSPACE, "the generation is metered on this workspace");
      log.calls.push("generate");
      log.prompts.push(prompt);
      log.ratios.push(aspectRatio);
      return (
        options.generated ?? {
          ok: true,
          value: {
            bytes: new Uint8Array([1, 2, 3, 4]),
            contentType: "image/jpeg",
            aspectRatio,
          },
        }
      );
    },
    store: async (input) => {
      log.calls.push("store");
      if (options.storeThrows) throw new Error("s3 unavailable");
      log.stored.push({
        workspaceId: input.workspaceId,
        assetId: input.assetId,
        contentType: input.contentType,
        byteSize: input.bytes.byteLength,
      });
      return {
        key: `adpilot-shopify/workspaces/${input.workspaceId}/creative/${input.assetId}.jpg`,
        byteSize: input.bytes.byteLength,
      };
    },
    markReady: async (workspaceId, assetId, input) => {
      log.calls.push("ready");
      log.ready.push(input);
      return assetRow({ status: "ready", ...input });
    },
    markFailed: async (_workspaceId, _assetId, code) => {
      log.calls.push("failed");
      log.failed.push(code);
      return assetRow({ status: "failed", lastErrorCode: "generation_failed" });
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

const REQUEST = {
  brief: brief(),
  metaPipelineId: PIPELINE,
  assetId: ASSET,
  actorUserId: "user-1",
};

// ── the order ──────────────────────────────────────────────────────────────

test("THE BYTES ARE STORED BEFORE THE ROW CLAIMS THEY EXIST", () => {
  return (async () => {
    const { ports, log } = harness();
    const outcome = await generateCreativeAsset(REQUEST, ports);

    assert.equal(outcome.ok, true);
    assert.deepEqual(log.calls, ["find", "generate", "store", "ready"]);
    assert.deepEqual(log.ready[0], {
      s3Key: `adpilot-shopify/workspaces/${WORKSPACE}/creative/${ASSET}.jpg`,
      contentType: "image/jpeg",
      byteSize: 4,
    });
  })();
});

test("the key is built from the WORKSPACE and the ASSET id, inside both prefixes", () => {
  return (async () => {
    const { ports, log } = harness();
    await generateCreativeAsset(REQUEST, ports);
    assert.deepEqual(log.stored[0], {
      workspaceId: WORKSPACE,
      assetId: ASSET,
      contentType: "image/jpeg",
      byteSize: 4,
    });
    assert.match(log.ready[0].s3Key, new RegExp(`^adpilot-shopify/workspaces/${WORKSPACE}/`));
  })();
});

test("the prompt is the BRIEF'S image prompt, at the placement's ratio", () => {
  return (async () => {
    const { ports, log } = harness();
    await generateCreativeAsset(REQUEST, ports);
    assert.deepEqual(log.ratios, ["1:1"]);
    assert.match(log.prompts[0], /NO text, words, letters/);
    assert.match(log.prompts[0], /Handmade framed wall art/);
  })();
});

test("a story placement asks for 9:16, not the square default", () => {
  return (async () => {
    const { ports, log } = harness();
    await generateCreativeAsset({ ...REQUEST, brief: brief({ placement: "story" }) }, ports);
    assert.deepEqual(log.ratios, ["9:16"]);
  })();
});

test("THE MISMATCH IS REPORTED, NOT FIXED — nothing resizes anything", () => {
  return (async () => {
    // 4:5 generated at 3:4 leaves ~6% of the frame unfilled. There is no
    // `sharp` here, so the number is reported and the pixels are untouched.
    const { ports } = harness();
    const outcome = await generateCreativeAsset(
      { ...REQUEST, brief: brief({ placement: "feed_portrait" }) },
      ports,
    );
    assert.ok(outcome.unfilled !== undefined);
    assert.ok(outcome.unfilled > 0.06 && outcome.unfilled < 0.07, String(outcome.unfilled));

    const square = await generateCreativeAsset(REQUEST, ports);
    assert.ok((square.unfilled ?? 1) < 1e-9, "an exact match reports nothing unfilled");
  })();
});

test("NOTHING IS UPLOADED TO META AND NOTHING IS SELECTED", () => {
  return (async () => {
    // Attaching to a merchant's ad account is an explicit user action, not the
    // tail of a background job. The ports contain no uploader and no selector —
    // a future edit reaching for one would have to appear here.
    const { ports, log } = harness();
    const outcome = await generateCreativeAsset(REQUEST, ports);
    assert.deepEqual(Object.keys(ports).sort(), [
      "appendAudit",
      "findAsset",
      "generate",
      "markFailed",
      "markReady",
      "store",
    ]);
    assert.equal(outcome.asset?.metaImageHash ?? null, null);
    assert.equal(outcome.asset?.selectedAt ?? null, null);
    assert.doesNotMatch(JSON.stringify(log.audits), /image_attached/);
  })();
});

// ── idempotency ────────────────────────────────────────────────────────────

test("A ROW THAT IS NOT `queued` IS NOT REGENERATED — a retry costs nothing", () => {
  return (async () => {
    for (const status of ["ready", "attached", "failed"] as const) {
      const { ports, log } = harness({ row: assetRow({ status }) });
      const outcome = await generateCreativeAsset(REQUEST, ports);
      assert.equal(outcome.ok, false, status);
      assert.equal(outcome.refusal?.code, "already_generated");
      assert.match(outcome.refusal?.message ?? "", /Nothing was charged again/);
      assert.deepEqual(log.calls, ["find"], `${status}: the provider must not be called`);
    }
  })();
});

test("a missing row refuses without generating", () => {
  return (async () => {
    const { ports, log } = harness({ row: null });
    const outcome = await generateCreativeAsset(REQUEST, ports);
    assert.equal(outcome.refusal?.code, "asset_missing");
    assert.deepEqual(log.calls, ["find"]);
  })();
});

// ── the failure paths ──────────────────────────────────────────────────────

test("AN INVALID BRIEF FAILS THE ROW AND CALLS NO PROVIDER", () => {
  return (async () => {
    const { ports, log } = harness();
    const outcome = await generateCreativeAsset(
      { ...REQUEST, brief: brief({ subject: null, facts: { product: [], policy: [] } }) },
      ports,
    );
    assert.equal(outcome.refusal?.code, "brief_invalid");
    assert.deepEqual(log.calls, ["find", "failed"]);
    assert.deepEqual(log.failed, ["generation_failed"]);
    assert.equal(log.audits[0].action, "creative.generation_refused");
  })();
});

test("A PROVIDER FAILURE LEAVES A `failed` ROW WITH A CLASSIFIED CODE", () => {
  return (async () => {
    const { ports, log } = harness({
      generated: { ok: false, code: "http", message: "busy", retryable: true },
    });
    const outcome = await generateCreativeAsset(REQUEST, ports);

    assert.equal(outcome.ok, false);
    assert.equal(outcome.refusal?.code, "provider");
    if (outcome.refusal?.code === "provider") {
      assert.equal(outcome.refusal.retryable, true);
      assert.equal(outcome.refusal.failure, "http");
    }
    assert.deepEqual(log.calls, ["find", "generate", "failed"]);
    assert.equal(log.audits[0].outcome, "failure");
    // The provider's own text never reaches the row or the log.
    assert.doesNotMatch(JSON.stringify(log.audits), /busy/);
  })();
});

test("a cost-ceiling breach is audited as REFUSED, not as a failure", () => {
  return (async () => {
    const { ports, log } = harness({
      generated: { ok: false, code: "cost_ceiling", message: "estimate, not a bill", retryable: false },
    });
    await generateCreativeAsset(REQUEST, ports);
    assert.equal(log.audits[0].outcome, "refused");
    assert.equal(log.audits[0].detail.reason, "cost_ceiling");
  })();
});

test("A STORAGE FAILURE SAYS THE GENERATION WAS ALREADY COUNTED", () => {
  return (async () => {
    // The uncomfortable honest case: the money is spent and the bytes are lost.
    // Saying "nothing happened" would be false.
    const { ports, log } = harness({ storeThrows: true });
    const outcome = await generateCreativeAsset(REQUEST, ports);
    assert.equal(outcome.refusal?.code, "storage");
    assert.match(outcome.refusal?.message ?? "", /already been counted against this workspace/);
    assert.deepEqual(log.calls, ["find", "generate", "store", "failed"]);
  })();
});

// ── the audit record ───────────────────────────────────────────────────────

test("A SUCCESSFUL GENERATION RECORDS PROVENANCE, NOT THE PROMPT", () => {
  return (async () => {
    const { ports, log } = harness();
    await generateCreativeAsset(REQUEST, ports);

    const audit = log.audits.find((entry) => entry.action === "creative.generated");
    assert.ok(audit);
    assert.equal(audit.detail.assetId, ASSET);
    assert.equal(audit.detail.target, "image");
    assert.equal(audit.detail.model, IMAGE_MODEL);
    assert.equal(audit.detail.aspectRatio, "1:1");
    assert.equal(audit.detail.byteSize, 4);
    assert.equal(audit.detail.briefFingerprint, "fingerprint-abc");

    // The prompt carries the merchant's own facts; the 24-month audit log gets
    // the fingerprint instead (§3.5.2 minimum collection).
    assert.doesNotMatch(JSON.stringify(audit.detail), /NO text, words|Handmade framed/);
  })();
});
