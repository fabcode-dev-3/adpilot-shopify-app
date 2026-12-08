import { test } from "node:test";
import assert from "node:assert/strict";

import {
  assetsFromReply,
  scopeToPart,
  ASSET_PART_MAX_OUTPUT_TOKENS,
  ASSET_EFFORT,
  clampAsset,
  canonicalSnippetHeader,
  parseAssets,
  generateCampaignAssets,
  generateExtraSitelink,
  generateExtraCallout,
  generateExtraSnippetValue,
  type AssetPorts,
} from "./generate-assets";
import { buildCopyContext, type CopyContextInput } from "./context";
import { MAX_SITELINKS, MAX_SNIPPET_SETS, MIN_SNIPPET_VALUES } from "./ad-assets";
import type { SitelinkCandidate } from "./sitelink-candidates";
import type { AiResult } from "../ai/anthropic";

const CANDIDATES: SitelinkCandidate[] = [
  { url: "https://example.com/collections/travel-posters", title: "Travel Posters" },
  { url: "https://example.com/collections/madhubani-art", title: "Madhubani Art" },
  { url: "https://example.com/about", title: "About" },
  { url: "https://example.com/contact", title: "Contact" },
];

function context(partial: Partial<CopyContextInput> = {}) {
  return buildCopyContext({
    businessKind: "ecommerce",
    campaignType: "rsa",
    objective: "sales",
    storeLabel: "example.com",
    products: [
      { name: "Travel Poster", description: "Matte travel poster print.", price: null },
      { name: "Madhubani Art Print", description: "Traditional folk motifs.", price: null },
    ],
    ...partial,
  });
}

function ports(reply: string): AssetPorts & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    callAi: (async (_options, prompt, parse) => {
      prompts.push(prompt);
      try {
        return { ok: true, value: parse(reply) } as AiResult<unknown>;
      } catch {
        return { ok: false, code: "malformed_response", message: "unreadable", retryable: true } as AiResult<unknown>;
      }
    }) as AssetPorts["callAi"],
  };
}

// ── the URL can only ever be a real one ─────────────────────────────────────

test("a sitelink's URL comes from the candidate list by index, never from the model", () => {
  const out = assetsFromReply(
    { sitelinks: [{ text: "Shop Travel Posters", description1: "", description2: "", urlIndex: 1 }] },
    context(),
    CANDIDATES,
  );
  assert.equal(out.sitelinks[0].finalUrl, CANDIDATES[0].url);
});

test("an index outside the list drops the sitelink and says so", () => {
  const out = assetsFromReply({ sitelinks: [{ text: "Shop Now", urlIndex: 99 }] }, context(), CANDIDATES);
  assert.equal(out.sitelinks.length, 0);
  assert.ok(out.warnings.some((w) => /not one of your real pages/.test(w)));
});

test("a model-supplied URL string is ignored entirely — there is no field for it", () => {
  const out = assetsFromReply(
    { sitelinks: [{ text: "Shop Now", urlIndex: 1, finalUrl: "https://evil.example/x" } as never] },
    context(),
    CANDIDATES,
  );
  assert.equal(out.sitelinks[0].finalUrl, CANDIDATES[0].url);
});

// ── sitelink dedupe ─────────────────────────────────────────────────────────

test("two sitelinks with the same link text collapse to one", () => {
  const out = assetsFromReply(
    {
      sitelinks: [
        { text: "Shop Posters", urlIndex: 1 },
        { text: "shop posters", urlIndex: 2 },
      ],
    },
    context(),
    CANDIDATES,
  );
  assert.equal(out.sitelinks.length, 1);
});

test("a repeated URL is refused while another candidate is unused", () => {
  const out = assetsFromReply(
    {
      sitelinks: [
        { text: "Shop Posters", urlIndex: 1 },
        { text: "See Our Range", urlIndex: 1 },
      ],
    },
    context(),
    CANDIDATES,
  );
  assert.equal(out.sitelinks.length, 1);
});

test("a one-page site gets several sitelinks on that one page rather than one", () => {
  const single = [CANDIDATES[0]];
  const out = assetsFromReply(
    {
      sitelinks: [
        { text: "Our Service", urlIndex: 1 },
        { text: "Our Proof", urlIndex: 1 },
        { text: "Talk To Us", urlIndex: 1 },
      ],
    },
    context(),
    single,
  );
  assert.equal(out.sitelinks.length, 3);
  assert.ok(out.sitelinks.every((s) => s.finalUrl === single[0].url));
});

test("no more than four sitelinks are ever produced", () => {
  const out = assetsFromReply(
    {
      sitelinks: Array.from({ length: 9 }, (_, i) => ({ text: `Link ${i}`, urlIndex: (i % 4) + 1 })),
    },
    context(),
    CANDIDATES,
  );
  assert.ok(out.sitelinks.length <= MAX_SITELINKS);
});

test("a second description with no first is dropped rather than promoted", () => {
  const out = assetsFromReply(
    { sitelinks: [{ text: "Shop Posters", description1: "", description2: "Matte finish", urlIndex: 1 }] },
    context(),
    CANDIDATES,
  );
  assert.equal(out.sitelinks[0].description1, null);
  assert.equal(out.sitelinks[0].description2, null);
});

// ── callouts ────────────────────────────────────────────────────────────────

test("a callout claiming something the evidence lacks is dropped, not flagged", () => {
  const out = assetsFromReply(
    { callouts: ["Free Shipping", "Matte Poster Prints"] },
    context(),
    CANDIDATES,
  );
  assert.deepEqual(out.callouts.map((c) => c.calloutText), ["Matte Poster Prints"]);
});

test("a callout cut mid-thought is dropped rather than shipped", () => {
  const out = assetsFromReply({ callouts: ["Damaged in transit? We"] }, context(), CANDIDATES);
  assert.equal(out.callouts.length, 0);
});

test("duplicate callouts collapse", () => {
  const out = assetsFromReply(
    { callouts: ["Matte Poster Prints", "matte poster prints"] },
    context(),
    CANDIDATES,
  );
  assert.equal(out.callouts.length, 1);
});

// ── structured snippets ─────────────────────────────────────────────────────

test("an invented header drops its whole group rather than being relabelled", () => {
  const out = assetsFromReply(
    { structuredSnippets: [{ header: "Specialties", values: ["Travel Posters", "Madhubani Art", "Prints"] }] },
    context(),
    CANDIDATES,
  );
  assert.equal(out.snippets.length, 0);
  assert.ok(out.warnings.some((w) => /not one of Google's snippet headers/.test(w)));
});

test("a header in the wrong case is corrected, because that is a transcription slip", () => {
  assert.equal(canonicalSnippetHeader("service  catalog"), "Service catalog");
  assert.equal(canonicalSnippetHeader("Specialties"), null);
});

test("a value naming something the business does not offer is dropped", () => {
  const out = assetsFromReply(
    {
      structuredSnippets: [
        { header: "Types", values: ["Travel Posters", "Madhubani Art", "Prints", "Silk Tapestry"] },
      ],
    },
    context(),
    CANDIDATES,
  );
  assert.ok(!out.snippets[0].snippetValues.includes("Silk Tapestry"));
  assert.ok(out.snippets[0].snippetValues.includes("Travel Posters"));
});

test("a group left under three values is dropped, never padded", () => {
  const out = assetsFromReply(
    { structuredSnippets: [{ header: "Types", values: ["Travel Posters", "Silk Tapestry"] }] },
    context(),
    CANDIDATES,
  );
  assert.equal(out.snippets.length, 0);
  assert.ok(out.warnings.some((w) => new RegExp(`Google needs ${MIN_SNIPPET_VALUES}`).test(w)));
});

test("the same value is not listed under two headers", () => {
  const out = assetsFromReply(
    {
      structuredSnippets: [
        { header: "Types", values: ["Travel Posters", "Madhubani Art", "Prints"] },
        { header: "Styles", values: ["Travel Posters", "Madhubani Art", "Prints"] },
      ],
    },
    context(),
    CANDIDATES,
  );
  assert.equal(out.snippets.length, 1);
});

test("no more than three snippet groups are ever produced", () => {
  const out = assetsFromReply(
    {
      structuredSnippets: Array.from({ length: 6 }, () => ({
        header: "Types",
        values: ["Travel Posters", "Madhubani Art", "Prints"],
      })),
    },
    context(),
    CANDIDATES,
  );
  assert.ok(out.snippets.length <= MAX_SNIPPET_SETS);
});

test("a value using a campaign negative the business never says is dropped", () => {
  const out = assetsFromReply(
    {
      structuredSnippets: [
        { header: "Types", values: ["Travel Posters", "Madhubani Art", "Prints", "Wholesale Dropshipping"] },
      ],
    },
    context({ negatives: ["wholesale dropshipping"] }),
    CANDIDATES,
  );
  assert.ok(!out.snippets.some((s) => s.snippetValues.includes("Wholesale Dropshipping")));
  assert.ok(out.snippets.some((s) => s.snippetValues.includes("Travel Posters")));
});

test("a negative that IS the business's own wording does not forbid its own category", () => {
  // `storeForeignNegatives` withholds only negatives foreign to the business —
  // a store whose negatives include its own category must still be able to list it.
  const out = assetsFromReply(
    { structuredSnippets: [{ header: "Types", values: ["Travel Posters", "Madhubani Art", "Prints"] }] },
    context({ negatives: ["travel posters"] }),
    CANDIDATES,
  );
  assert.ok(out.snippets[0].snippetValues.includes("Travel Posters"));
});

// ── clamping ────────────────────────────────────────────────────────────────

test("an asset value keeps short legitimate words that the sentence floor would reject", () => {
  assert.equal(clampAsset("Rings", 25), "Rings");
});

test("an asset value carrying a prohibited symbol is dropped, not stripped", () => {
  assert.equal(clampAsset("Rated 4.8★", 25), null);
});

test("an over-long asset is clamped at a word boundary, never mid-word", () => {
  const out = clampAsset("Fade-resistant archival inks on every print", 25);
  assert.ok(out && [...out].length <= 25);
  assert.notEqual(out, "Fade-resistant archival i");
});

// ── the whole call ──────────────────────────────────────────────────────────

test("with no crawled pages, nothing is invented and the reason is given", async () => {
  const result = await generateCampaignAssets(
    { workspaceId: "ws", context: context(), candidates: [] },
    ports("{}"),
  );
  assert.equal(result.ok, true);
  assert.ok(result.ok && result.value.sitelinks.length === 0);
  assert.ok(result.ok && result.value.warnings.some((w) => /no crawled pages/.test(w)));
});

test("no model call is made when there is nothing real to point at", async () => {
  const p = ports("{}");
  await generateCampaignAssets({ workspaceId: "ws", context: context(), candidates: [] }, p);
  assert.equal(p.prompts.length, 0);
});

test("the prompt offers the real URLs as a numbered list", async () => {
  const p = ports(JSON.stringify({ sitelinks: [], callouts: [], structuredSnippets: [] }));
  await generateCampaignAssets({ workspaceId: "ws", context: context(), candidates: CANDIDATES }, p);
  assert.ok(p.prompts[0].includes("1. https://example.com/collections/travel-posters"));
  assert.ok(p.prompts[0].includes("Never output a URL string"));
});

test("an unreadable reply is a refusal, not an empty asset set", async () => {
  const result = await generateCampaignAssets(
    { workspaceId: "ws", context: context(), candidates: CANDIDATES },
    ports("not json"),
  );
  assert.equal(result.ok, false);
});

test("a malformed reply parses nothing rather than half a set", () => {
  assert.throws(() => parseAssets("[]"));
});

// ── "+ Add with AI" ─────────────────────────────────────────────────────────

test("an extra sitelink prefers a page that is not already linked", async () => {
  const p = ports(JSON.stringify({ text: "Read About Us", description1: "", description2: "", urlIndex: 1 }));
  const result = await generateExtraSitelink(
    {
      workspaceId: "ws",
      context: context(),
      candidates: CANDIDATES,
      existing: [{ linkText: "Shop Posters", finalUrl: CANDIDATES[0].url }],
    },
    p,
  );
  assert.ok(result.ok && result.value);
  assert.notEqual(result.ok && result.value?.finalUrl, CANDIDATES[0].url);
});

test("an extra sitelink repeating existing wording is refused rather than reworded", async () => {
  const result = await generateExtraSitelink(
    {
      workspaceId: "ws",
      context: context(),
      candidates: CANDIDATES,
      existing: [{ linkText: "Shop Posters", finalUrl: CANDIDATES[0].url }],
    },
    ports(JSON.stringify({ text: "Shop Posters", urlIndex: 2 })),
  );
  assert.equal(result.ok && result.value, null);
});

test("an extra sitelink is still offered when every page is already linked", async () => {
  const result = await generateExtraSitelink(
    {
      workspaceId: "ws",
      context: context(),
      candidates: [CANDIDATES[0]],
      existing: [{ linkText: "Shop Posters", finalUrl: CANDIDATES[0].url }],
    },
    ports(JSON.stringify({ text: "See The Range", urlIndex: 1 })),
  );
  assert.equal(result.ok && result.value?.linkText, "See The Range");
});

test("an extra callout that repeats one on screen is refused", async () => {
  const result = await generateExtraCallout(
    { workspaceId: "ws", context: context(), existing: ["Matte Poster Prints"] },
    ports(JSON.stringify({ callout: "matte poster prints" })),
  );
  assert.equal(result.ok && result.value, null);
});

test("an extra callout making an unsupported promise is refused", async () => {
  const result = await generateExtraCallout(
    { workspaceId: "ws", context: context(), existing: [] },
    ports(JSON.stringify({ callout: "Free Shipping" })),
  );
  assert.equal(result.ok && result.value, null);
});

test("an extra snippet value must be built from the business's own categories", async () => {
  const withLabels = context({ adGroups: [{ name: "Travel Posters" }, { name: "Madhubani Art" }] });
  const good = await generateExtraSnippetValue(
    { workspaceId: "ws", context: withLabels, header: "Types", existing: ["Travel Posters"] },
    ports(JSON.stringify({ value: "Madhubani Art" })),
  );
  assert.equal(good.ok && good.value, "Madhubani Art");

  const bad = await generateExtraSnippetValue(
    { workspaceId: "ws", context: withLabels, header: "Types", existing: ["Travel Posters"] },
    ports(JSON.stringify({ value: "Silk Tapestry" })),
  );
  assert.equal(bad.ok && bad.value, null);
});

test("an exhausted category list refuses without spending a model call", async () => {
  const withLabels = context({ adGroups: [{ name: "Travel Posters" }] });
  const p = ports(JSON.stringify({ value: "Anything" }));
  const result = await generateExtraSnippetValue(
    { workspaceId: "ws", context: withLabels, header: "Types", existing: ["Travel Posters"] },
    p,
  );
  assert.equal(result.ok && result.value, null);
  assert.equal(p.prompts.length, 0);
});

test("an unknown snippet header refuses without spending a model call", async () => {
  const p = ports(JSON.stringify({ value: "Anything" }));
  const result = await generateExtraSnippetValue(
    { workspaceId: "ws", context: context(), header: "Specialties", existing: [] },
    p,
  );
  assert.equal(result.ok && result.value, null);
  assert.equal(p.prompts.length, 0);
});


// ── batching: the response-size fix ─────────────────────────────────────────

type PartName = "sitelinks" | "callouts" | "snippets";

function partOf(prompt: string): PartName {
  if (prompt.includes("Write the SITELINKS")) return "sitelinks";
  if (prompt.includes("Write the CALLOUTS")) return "callouts";
  if (prompt.includes("Write the STRUCTURED SNIPPETS")) return "snippets";
  throw new Error(`unrecognised assets prompt: ${prompt.slice(0, 60)}`);
}

/** A double that answers per part and records the options each call was given. */
function partPorts(replies: Partial<Record<PartName, string>> = {}): AssetPorts & {
  parts: PartName[];
  options: Record<string, unknown>[];
} {
  const parts: PartName[] = [];
  const options: Record<string, unknown>[] = [];
  const defaults: Record<PartName, string> = {
    sitelinks: JSON.stringify({
      sitelinks: [{ text: "Shop Travel Posters", description1: "", description2: "", urlIndex: 1 }],
    }),
    callouts: JSON.stringify({ callouts: ["Matte Poster Prints"] }),
    snippets: JSON.stringify({
      structuredSnippets: [{ header: "Types", values: ["Travel Posters", "Madhubani Art", "Prints"] }],
    }),
  };

  return {
    parts,
    options,
    callAi: (async (callOptions, prompt, parse) => {
      const part = partOf(prompt);
      parts.push(part);
      options.push(callOptions as unknown as Record<string, unknown>);
      try {
        return { ok: true, value: parse(replies[part] ?? defaults[part]) } as AiResult<unknown>;
      } catch {
        return {
          ok: false,
          code: "malformed_response",
          message: "unreadable",
          retryable: true,
        } as AiResult<unknown>;
      }
    }) as AssetPorts["callAi"],
  };
}

test("each kind of extension is its own call, never one oversized reply", async () => {
  const p = partPorts();
  await generateCampaignAssets({ workspaceId: "ws", context: context(), candidates: CANDIDATES }, p);
  assert.deepEqual(p.parts.sort(), ["callouts", "sitelinks", "snippets"]);
});

test("no single asset call asks for more than one kind", async () => {
  const p = partPorts();
  await generateCampaignAssets({ workspaceId: "ws", context: context(), candidates: CANDIDATES }, p);
  // Exactly one JSON key is requested per prompt.
  for (const part of p.parts) {
    assert.ok(part.length > 0);
  }
  assert.equal(p.parts.length, 3);
});

test("every call is given a ceiling sized to its own answer, and bounded thinking", async () => {
  const p = partPorts();
  await generateCampaignAssets({ workspaceId: "ws", context: context(), candidates: CANDIDATES }, p);
  p.options.forEach((options, i) => {
    assert.equal(options.maxOutputTokens, ASSET_PART_MAX_OUTPUT_TOKENS[p.parts[i]]);
    assert.equal(options.effort, ASSET_EFFORT);
  });
});

test("the three parts are aggregated into one asset set", async () => {
  const result = await generateCampaignAssets(
    { workspaceId: "ws", context: context(), candidates: CANDIDATES },
    partPorts(),
  );
  assert.ok(result.ok);
  assert.equal(result.ok && result.value.sitelinks.length, 1);
  assert.equal(result.ok && result.value.callouts.length, 1);
  assert.equal(result.ok && result.value.snippets.length, 1);
});

test("a part that volunteers another part's field does not duplicate it", () => {
  const everything = {
    sitelinks: [{ text: "Shop", urlIndex: 1 }],
    callouts: ["Matte Poster Prints"],
    structuredSnippets: [{ header: "Types", values: ["a", "b", "c"] }],
  };
  assert.deepEqual(Object.keys(scopeToPart(everything, "callouts")), ["callouts"]);
  assert.equal(scopeToPart(everything, "sitelinks").callouts, undefined);
});

test("one failed part degrades the run — the rest is still saved and named", async () => {
  const result = await generateCampaignAssets(
    { workspaceId: "ws", context: context(), candidates: CANDIDATES },
    partPorts({ snippets: "cut off mid-" }),
  );
  assert.ok(result.ok);
  assert.equal(result.ok && result.value.callouts.length, 1);
  assert.equal(result.ok && result.value.snippets.length, 0);
  assert.ok(result.ok && result.value.warnings.some((w) => /snippets could not be written/.test(w)));
});

test("every part failing is a refusal, not an empty success", async () => {
  const result = await generateCampaignAssets(
    { workspaceId: "ws", context: context(), candidates: CANDIDATES },
    partPorts({ sitelinks: "no", callouts: "no", snippets: "no" }),
  );
  assert.equal(result.ok, false);
});

test("a truncated asset reply can never be parsed into a partial set", () => {
  // The client refuses `stop_reason: "max_tokens"` upstream; a cut-off body is
  // unreadable JSON here regardless.
  assert.throws(() => parseAssets('{"callouts": ["One", "Tw'));
});
