import { test } from "node:test";
import assert from "node:assert/strict";

import { contextChangeIndices, followUps, inlineSpans, parseAnswer, pinnedProposal, proposalView, splitProposalSummary, starterSuggestions } from "./ui";
import {
  CANCELLED_MESSAGE,
  classifyActionMessage,
  DONE_PREFIX,
  EXPIRED_MESSAGE,
  INTERRUPTED_MESSAGE,
  NOT_DONE_PREFIX,
  proposalOutcome,
  STALE_PREFIX,
} from "./actions/messages";
import { EMPTY_CONTEXT, type AssistantContext, type DescribableContext } from "./context";
import { PROPOSAL_FOOTER } from "./actions/messages";

// Phase 5: the drawer's pure view model — answer layout, context dividers, and
// how a proposal and each action message are presented.

// ── answer layout ───────────────────────────────────────────────────────────

test("answers render as paragraphs, bullet and numbered lists, and bold — nothing dropped or reordered", () => {
  const blocks = parseAnswer("“Autumn sale” spent **500.00 INR**.\n\n- CTR 1.2%\n- 40 clicks\n\n1. Check the ad\n2. Check the audience\ntail line");
  assert.deepEqual(blocks.map((b) => b.kind), ["paragraph", "bullets", "numbers", "paragraph"]);
  assert.deepEqual(blocks[0], {
    kind: "paragraph",
    spans: [
      { text: "“Autumn sale” spent ", bold: false },
      { text: "500.00 INR", bold: true },
      { text: ".", bold: false },
    ],
  });
  const text = JSON.stringify(blocks);
  for (const fragment of ["CTR 1.2%", "40 clicks", "Check the ad", "Check the audience", "tail line"]) assert.ok(text.includes(fragment));
});

test("markup-looking text stays text: no HTML, and an unclosed ** is kept literally", () => {
  assert.deepEqual(inlineSpans("<b>x</b> **y"), [{ text: "<b>x</b> **y", bold: false }]);
  assert.deepEqual(parseAnswer(""), []);
});

// ── context dividers ────────────────────────────────────────────────────────

test("a divider marks the first user turn and every change of context — never an unchanged one", () => {
  const meta: DescribableContext = { ...EMPTY_CONTEXT, platform: "meta", campaign: { name: "Autumn" } };
  const google: DescribableContext = { ...EMPTY_CONTEXT, platform: "google", campaign: { name: "Search" } };
  const msgs = [
    { role: "user", context: meta },
    { role: "assistant", context: meta },
    { role: "user", context: meta },
    { role: "assistant", context: null },
    { role: "user", context: google },
    { role: "user", context: null },
  ];
  assert.deepEqual([...contextChangeIndices(msgs)], [0, 4, 5]);
});

// ── proposals ───────────────────────────────────────────────────────────────

const NOW = Date.parse("2026-09-25T10:00:00Z");

test("an awaiting proposal offers Confirm with a countdown; past its expiry it cannot be confirmed from here", () => {
  const open = proposalView({ outcome: "awaiting", expiresAt: new Date(NOW + 9.5 * 60_000).toISOString() }, NOW);
  assert.equal(open.canDecide, true);
  assert.equal(open.expiry, "Expires in 10 min");
  assert.equal(proposalView({ outcome: "awaiting", expiresAt: new Date(NOW + 30_000).toISOString() }, NOW).expiry, "Expires in under a minute");
  const lapsed = proposalView({ outcome: "awaiting", expiresAt: new Date(NOW - 1).toISOString() }, NOW);
  assert.equal(lapsed.canDecide, false);
  assert.match(lapsed.label, /Expired — nothing was sent/);
});

test("every settled outcome has its own state, and none of them can be confirmed again", () => {
  const cases = {
    running: "running",
    done: "success",
    done_unverified: "warning",
    not_done: "danger",
    interrupted: "warning",
    outdated: "muted",
    expired: "muted",
    cancelled: "muted",
    replaced: "muted",
  } as const;
  for (const [outcome, tone] of Object.entries(cases)) {
    const view = proposalView({ outcome: outcome as keyof typeof cases, expiresAt: new Date(NOW + 60_000).toISOString() }, NOW);
    assert.equal(view.tone, tone, outcome);
    assert.equal(view.canDecide, false, outcome);
  }
  assert.match(proposalView({ outcome: "interrupted", expiresAt: "" }, NOW).label, /result unknown/);
});

test("the server's status + result map to one outcome — interrupted and unverified are told apart", () => {
  assert.equal(proposalOutcome("proposed", null), "awaiting");
  assert.equal(proposalOutcome("executing", null), "running");
  assert.equal(proposalOutcome("executed", { ok: true, verified: true }), "done");
  assert.equal(proposalOutcome("executed", { ok: true, verified: false }), "done_unverified");
  assert.equal(proposalOutcome("failed", { ok: false, code: "account_mismatch" }), "not_done");
  assert.equal(proposalOutcome("failed", { ok: false, code: "interrupted" }), "interrupted");
  assert.equal(proposalOutcome("stale", null), "outdated");
  assert.equal(proposalOutcome("superseded", null), "replaced");
});

test("action messages are classified by the SAME wording the server writes — informational vs requested actions stay distinct", () => {
  assert.equal(classifyActionMessage("Pause the Meta campaign “A”.", true), "proposal");
  assert.equal(classifyActionMessage(`${DONE_PREFIX}Paused on Meta.`, false), "result_success");
  assert.equal(classifyActionMessage(`${NOT_DONE_PREFIX}Meta refused.`, false), "result_failure");
  assert.equal(classifyActionMessage(`${NOT_DONE_PREFIX}${INTERRUPTED_MESSAGE}`, false), "result_unknown");
  assert.equal(classifyActionMessage(CANCELLED_MESSAGE, false), "result_closed");
  assert.equal(classifyActionMessage(EXPIRED_MESSAGE, false), "result_closed");
  assert.equal(classifyActionMessage(`${STALE_PREFIX} The campaign changed.`, false), "result_closed");
  assert.equal(classifyActionMessage("The assistant can't change Google Ads campaigns… Nothing was changed.", false), "refusal");
});

// ── Phase A: suggestions, pinning, headings ────────────────────────────────

const META_CTX: AssistantContext = { ...EMPTY_CONTEXT, platform: "meta", campaign: { id: "m-1", name: "Autumn", status: "enabled" } };
const GOOGLE_CTX: AssistantContext = { ...EMPTY_CONTEXT, platform: "google", campaign: { id: "g-1", name: "Search", status: "enabled" } };

test("starter suggestions follow the context: actions ONLY on a whole Meta campaign, and they fill rather than send", () => {
  const meta = starterSuggestions(META_CTX);
  const actions = meta.filter((s) => s.kind === "action");
  assert.deepEqual(actions.map((s) => s.label), ["Pause campaign", "Resume campaign", "Change daily budget", "Apply budget recommendation"]);
  assert.ok(actions.every((s) => s.mode === "fill"), "a change request is reviewed before it is sent");
  assert.equal(starterSuggestions(GOOGLE_CTX).some((s) => s.kind === "action"), false, "no Google action exists");
  assert.equal(starterSuggestions(null).some((s) => s.kind === "action"), false, "no action at business level");
  assert.equal(starterSuggestions({ ...META_CTX, adSet: { id: "s", name: "S" } }).some((s) => s.kind === "action"), false);
});

test("follow-ups appear only under an answer, never beside a pending proposal, and never repeat a question", () => {
  const answered = [
    { role: "user", kind: "text", content: "How is this campaign performing?" },
    { role: "assistant", kind: "text", content: "It spent 500.00 INR." },
  ];
  const f = followUps(META_CTX, answered, false);
  assert.ok(f.length > 0 && f.length <= 3);
  assert.ok(f.every((s) => s.kind === "ask" && s.prompt !== "How is this campaign performing?"));
  assert.deepEqual(followUps(META_CTX, answered, true), []);
  assert.deepEqual(followUps(META_CTX, [...answered, { role: "assistant", kind: "notice", content: "x" }], false), []);
  assert.deepEqual(followUps(META_CTX, [], false), []);
});

test("the pinned proposal is the newest one still decidable; an expired or settled one is not pinned", () => {
  const future = new Date(NOW + 60_000).toISOString();
  const past = new Date(NOW - 1).toISOString();
  const proposals = {
    m1: { messageId: "m1", outcome: "awaiting" as const, expiresAt: future },
    m2: { messageId: "m2", outcome: "done" as const, expiresAt: future },
    m3: { messageId: "m3", outcome: "awaiting" as const, expiresAt: past },
  };
  assert.equal(pinnedProposal(proposals, ["m1", "m2", "m3"], NOW)?.messageId, "m1");
  assert.equal(pinnedProposal({ m2: proposals.m2 }, ["m2"], NOW), null);
});

test("a proposal summary splits into a title and detail, and the server's footer is dropped", () => {
  const split = splitProposalSummary(`Pause the Meta campaign “A”.\nMeta will be asked to stop delivering it.\n\n${PROPOSAL_FOOTER}`);
  assert.equal(split.title, "Pause the Meta campaign “A”.");
  assert.deepEqual(split.details, ["Meta will be asked to stop delivering it."]);
});

test("a short line ending in a colon becomes a heading; a sentence containing a colon does not", () => {
  const blocks = parseAnswer("What to check:\n- CTR 1.2%\n\nSpend so far: 500.00 INR, from saved data.");
  assert.deepEqual(blocks.map((b) => b.kind), ["heading", "bullets", "paragraph"]);
});

// ── Phase B: professional answer blocks ────────────────────────────────────

test("a markdown table becomes a table block — figure columns right-aligned, text columns not, no raw pipes", () => {
  const blocks = parseAnswer(
    "“running shoes” leads with 120 clicks.\n\n| # | Keyword | Clicks | CTR | Cost |\n| --- | --- | --- | --- | --- |\n| 1 | running shoes | 120 | 4.00% | 2400.00 INR |\n| 2 | trail shoes | 50 | — | 900.00 INR |",
  );
  assert.deepEqual(blocks.map((b) => b.kind), ["paragraph", "table"]);
  const t = blocks[1];
  assert.ok(t.kind === "table");
  assert.equal(t.rows.length, 2);
  assert.deepEqual(t.numeric, [true, false, true, true, true]);
  assert.doesNotMatch(JSON.stringify(blocks), /\| ---/);
});

test("'Label: value' lines become a metrics grid; a lone one stays a paragraph; a Source line is its own footnote", () => {
  const blocks = parseAnswer("It is doing steadily.\n\nClicks: 340\nCTR: 2.83%\nCost: 12345.67 INR\n\nNote: tracking is set up.\n\nSource: AutoAds AI's saved Stats, Last 30 days.");
  assert.deepEqual(blocks.map((b) => b.kind), ["paragraph", "metrics", "paragraph", "source"]);
  const m = blocks[1];
  assert.ok(m.kind === "metrics");
  assert.deepEqual(m.rows.map((r) => r.label), ["Clicks", "CTR", "Cost"]);
  const s = blocks[3];
  assert.ok(s.kind === "source");
  assert.equal(s.text, "AutoAds AI's saved Stats, Last 30 days.");
});
