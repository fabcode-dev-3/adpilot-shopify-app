import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { changesFromInput, nextFreeName, proposeFixes, validateChanges, type FixState } from "./fix-suggestions";
import { adviceProblem, adviseOnRefusal, buildAdvicePrompt, parseAdvice } from "./fix-advice";
import { resolveRefusalIssues, type RefusalIssue } from "./refusal-location";

const state: FixState = {
  campaignType: "shopping",
  campaignName: "Sale Black Friday",
  feedLabel: null,
  bidCapMicros: 10_000_000,
  marketCountryCode: "IN",
  adGroups: [
    { id: "g1", name: "Wall Art", cpcBidMicros: null },
    { id: "g2", name: "General", cpcBidMicros: null },
    { id: "g3", name: "Decor", cpcBidMicros: 3_000_000 },
  ],
};
const issue = (over: Partial<RefusalIssue>): RefusalIssue => ({ code: null, field: null, part: "other", adGroupName: null, ...over });

// ── the rules ───────────────────────────────────────────────────────────────

test("a duplicate campaign name becomes a rename that is ready to apply", () => {
  const [p] = proposeFixes([issue({ code: "DUPLICATE_CAMPAIGN_NAME", part: "campaign" })], state);
  assert.equal(p.id, "rename_campaign");
  assert.deepEqual(p.changes, [{ kind: "rename_campaign", name: "Sale Black Friday 2" }]);
  assert.equal(p.input, null);
  assert.match(p.summary[0], /“Sale Black Friday” to “Sale Black Friday 2”/);
});

test("repeated ad group names are renamed so every one ends up different", () => {
  const dup: FixState = { ...state, adGroups: [{ id: "g1", name: "Wall", cpcBidMicros: null }, { id: "g2", name: "Wall", cpcBidMicros: null }] };
  const [p] = proposeFixes([issue({ code: "DUPLICATE_ADGROUP_NAME", part: "ad_group", adGroupName: "Wall" })], dup);
  const names = p.changes.map((c) => (c.kind === "rename_ad_group" ? c.name : ""));
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.every((n) => n !== "Wall"));
  assert.equal(validateChanges(p.changes, dup), null);
});

test("a missing bid per click asks the person for the amount, and never invents one", () => {
  const issues = [issue({ code: "REQUIRED", field: "cpc_bid_micros", part: "listing_group", adGroupName: "Wall Art" }), issue({ code: "REQUIRED", field: "cpc_bid_micros", part: "listing_group", adGroupName: "General" })];
  const [p] = proposeFixes(issues, state);
  assert.equal(p.id, "set_ad_group_bid");
  assert.deepEqual(p.adGroupIds, ["g1", "g2"]);
  assert.deepEqual(p.changes, [], "nothing is ready until an amount is entered");
  assert.equal(p.input?.field, "bid");
  // The merchant's OWN Bid Cap is only a starting point; with none set there is no suggestion.
  const suggestionOf = (st: FixState) => {
    const input = proposeFixes(issues, st)[0].input;
    return input && input.field === "bid" ? input.suggestionMicros : "no bid input";
  };
  assert.equal(suggestionOf(state), 10_000_000);
  assert.equal(suggestionOf({ ...state, bidCapMicros: null }), null);
});

test("the typed bid becomes one change per ad group, in micros, and bad amounts are refused", () => {
  const [p] = proposeFixes([issue({ code: "REQUIRED", field: "cpc_bid_micros", part: "listing_group", adGroupName: "Wall Art" })], state);
  const ok = changesFromInput(p, "7.5");
  assert.ok(ok.ok);
  if (ok.ok) assert.deepEqual(ok.changes, [{ kind: "set_ad_group_bid", adGroupId: "g1", bidMicros: 7_500_000 }]);
  for (const bad of ["", "0", "-3", "abc", "99999999"]) assert.equal(changesFromInput(p, bad).ok, false, bad);
});

test("a missing feed label on a Shopping campaign asks for it; Search never does", () => {
  const issues = [issue({ code: "REQUIRED", field: "feed_label", part: "campaign" })];
  const [p] = proposeFixes(issues, state);
  assert.equal(p.id, "set_feed_label");
  assert.equal(p.input?.field === "feed_label" ? p.input.suggestion : null, "IN");
  assert.equal(proposeFixes(issues, { ...state, campaignType: "rsa" }).length, 0);
  assert.equal(proposeFixes(issues, { ...state, feedLabel: "IN" }).length, 0, "already set: nothing to fix");
  assert.equal(changesFromInput(p, "bad label!").ok, false);
});

test("a reason no rule covers produces no proposal, which is what hands it to the AI advice", () => {
  assert.deepEqual(proposeFixes([issue({ code: "SOMETHING_ODD", field: "name", part: "ad" })], state), []);
});

test("nextFreeName never collides and respects the length limit", () => {
  assert.equal(nextFreeName("A", ["A"]), "A 2");
  assert.equal(nextFreeName("A 2", ["A 2", "A 3"]), "A 4");
  const long = "x".repeat(120);
  assert.ok(nextFreeName(long, [long]).length <= 120);
});

// ── applying is re-checked against the real saved state ─────────────────────

test("validateChanges refuses an ad group that is not this campaign's, a bad label, a runaway bid and empty input", () => {
  assert.match(validateChanges([{ kind: "set_ad_group_bid", adGroupId: "other-tenant", bidMicros: 1_000_000 }], state) ?? "", /not part of this campaign/);
  assert.match(validateChanges([{ kind: "set_feed_label", label: "no spaces allowed" }], state) ?? "", /feed label/);
  assert.match(validateChanges([{ kind: "set_ad_group_bid", adGroupId: "g1", bidMicros: 999_999_999_999 }], state) ?? "", /bid per click/);
  assert.match(validateChanges([{ kind: "set_feed_label", label: "IN" }], { ...state, campaignType: "rsa" }) ?? "", /Only a Shopping/);
  assert.match(validateChanges([], state) ?? "", /nothing to apply/);
  assert.match(validateChanges([{ kind: "rename_ad_group", adGroupId: "g1", name: "General" }], state) ?? "", /same name/);
  assert.equal(validateChanges([{ kind: "set_ad_group_bid", adGroupId: "g1", bidMicros: 5_000_000 }], state), null);
});

// ── the issues come from OUR plan, not from Google's words ──────────────────

test("a refusal location resolves to a typed issue naming our own ad group", () => {
  const ops = [
    { campaignBudgetOperation: { create: {} } },
    { campaignOperation: { create: { name: "Sale" } } },
    { adGroupOperation: { create: { resourceName: "customers/1/adGroups/-3", name: "Wall Art" } } },
    { adGroupCriterionOperation: { create: { adGroup: "customers/1/adGroups/-3", listingGroup: { type: "UNIT" } } } },
  ];
  const issues = resolveRefusalIssues(
    [{ index: 3, path: ["ad_group_criterion_operation", "create", "cpc_bid_micros"], code: "REQUIRED" }],
    ops,
  );
  assert.deepEqual(issues, [{ code: "REQUIRED", field: "cpc_bid_micros", part: "listing_group", adGroupName: "Wall Art" }]);
  assert.deepEqual(resolveRefusalIssues(undefined, ops), []);
});

test("a Shopping ad group's own bid per click reaches its product listing group", () => {
  assert.match(readFileSync("lib/google-ads/launch.ts", "utf8"), /otherBidMicros: settings\?\.cpcBidMicros \?\? null/);
});

// ── the AI only advises, under rules the code checks ────────────────────────

test("AI advice is dropped if it contains a figure, a link, a claimed change, or is the wrong size", () => {
  assert.equal(adviceProblem("Check the product feed label and the target market on the campaign."), null);
  assert.match(adviceProblem("Set your bid to 5 and try again please.") ?? "", /figure/);
  assert.match(adviceProblem("Raise the budget to ₹ plenty for this campaign please") ?? "", /figure/);
  assert.match(adviceProblem("See https://example.com for what to do about this.") ?? "", /link/);
  assert.match(adviceProblem("I changed the feed label for you so it should work now.") ?? "", /change/);
  assert.match(adviceProblem("Too short") ?? "", /short/);
  assert.match(adviceProblem("a".repeat(700)) ?? "", /long/);
});

test("the advice prompt carries only enum names and field names, and forbids numbers", () => {
  const prompt = buildAdvicePrompt({ campaignType: "shopping", issues: [{ code: "SOME_CODE", field: "cpc_bid_micros", part: "listing_group", adGroupName: "Secret Ad Group Name" }] });
  assert.match(prompt, /SOME_CODE/);
  assert.match(prompt, /cpc bid micros/);
  assert.doesNotMatch(prompt, /Secret Ad Group Name/, "no merchant text goes to the model");
  assert.match(prompt, /do not give any number/i);
  assert.equal(parseAdvice('{"advice":"  Look at the feed label.  "}'), "Look at the feed label.");
});

test("advice from the model is returned only when it passes, and a provider refusal is passed on", async () => {
  const good = await adviseOnRefusal({ workspaceId: "w", campaignType: "rsa", issues: [issue({ code: "X_Y_Z", part: "ad" })] }, { callAi: (async () => ({ ok: true, value: "Check the headlines on the ad copy step for unusual symbols." })) as never });
  assert.equal(good.ok, true);
  const bad = await adviseOnRefusal({ workspaceId: "w", campaignType: "rsa", issues: [issue({ code: "X_Y_Z", part: "ad" })] }, { callAi: (async () => ({ ok: true, value: "Set the bid to 12 and it will work." })) as never });
  assert.deepEqual(bad, { ok: false, kind: "none" });
  const refused = await adviseOnRefusal({ workspaceId: "w", campaignType: "rsa", issues: [issue({ code: "X_Y_Z", part: "ad" })] }, { callAi: (async () => ({ ok: false, code: "cost_ceiling", message: "ceiling" })) as never });
  assert.equal(refused.ok === false && refused.kind, "provider");
  assert.deepEqual(await adviseOnRefusal({ workspaceId: "w", campaignType: "rsa", issues: [] }), { ok: false, kind: "none" });
});

// ── the route and the screen ────────────────────────────────────────────────

const ROUTE = readFileSync("app/api/pipelines/[pipelineId]/launch/fix/route.ts", "utf8"); // Phase 7: re-pointed (S3)

test("the fix route authorizes first, never talks to Google, and rebuilds changes from saved state", () => {
  const code = ROUTE.replace(/\/\/.*$/gm, "");
  // Phase 7: the route authorizes with `requireWorkspace(request)` (session → assertWorkspaceAccess), still before any
  // read. Checked inside the handler: its reads go through `loadState(` (→ findPipeline), defined above it.
  const handler = code.slice(code.indexOf("export async function POST"));
  assert.ok(handler.indexOf("requireWorkspace(request)") >= 0, "the route must authorize");
  assert.ok(handler.indexOf("requireWorkspace(request)") < handler.indexOf("loadState("), "authorization comes before any read");
  assert.ok(handler.indexOf("requireWorkspace(request)") < handler.indexOf("request.json("), "authorization comes before the body is parsed");
  assert.doesNotMatch(code, /mutateGoogleAds|searchGoogleAds|checkLaunch|launchCampaign/);
  // The changes are produced by `changesFromInput(proposal, …)`, never read from the request body.
  assert.match(code, /changesFromInput\(proposal, data\.answer/);
  assert.doesNotMatch(code, /data\.changes|body\.changes/);
  assert.match(code, /validateChanges\(changes, state\)/);
  assert.match(code, /const known = new Set\(state\.adGroups\.map/, "ad group names are matched to real ones");
});

test("a launched or launching campaign is never changed by a fix", () => {
  assert.match(ROUTE, /findCampaignForPipeline\(workspaceId, pipelineId\)/);
  assert.match(ROUTE, /pipeline\.stage === "launch_pending"/);
});

test("AI advice has no way into an applied change", () => {
  const code = ROUTE.replace(/\/\/.*$/gm, "");
  const applyPart = code.slice(code.indexOf("// ── apply ONE proposal") === -1 ? code.indexOf("const proposal = proposals.find") : code.indexOf("// ── apply ONE proposal"));
  assert.doesNotMatch(applyPart, /advice|adviseOnRefusal/);
});

test("the screen applies on a press, then checks with Google again", () => {
  const panel = readFileSync("components/campaigns/GoogleFixPanel.tsx", "utf8");
  assert.match(panel, /Apply this fix and check again/);
  assert.match(panel, /await onApplied\(\)/);
  assert.doesNotMatch(panel, /useEffect/, "nothing is suggested or applied on its own");
  assert.match(panel, /AI advice, not a change/);
  const control = readFileSync("components/campaigns/LaunchControl.tsx", "utf8");
  assert.match(control, /async function afterFix\(\)[\s\S]*validateWithGoogle\(\)/);
  assert.match(readFileSync("components/campaigns/LaunchReviewModal.tsx", "utf8"), /<GoogleFixPanel/);
});
