import { test } from "node:test";
import assert from "node:assert/strict";

import {
  selectLaunchSet,
  compareByLaunchRank,
  verdictForInclusion,
  excludeReasonForInclusion,
  describeLaunchSet,
  LAUNCH_SET_MAX,
  LAUNCH_SET_TARGET_MIN,
  RESERVE_REASON,
  type LaunchCandidate,
} from "./launch-set";
import {
  analyzableScope,
  launchableScope,
  replaceScope,
  seedScope,
  unclassifiedScope,
  staleClaimScope,
  ANALYZABLE_SOURCES,
  describeSource,
} from "./keyword-source";
import { KEYWORD_SOURCE_VALUES } from "../domain/vocabulary";

function candidate(overrides: Partial<LaunchCandidate> & { _id: string }): LaunchCandidate {
  return {
    text: `keyword ${overrides._id}`,
    verdict: "include",
    priorityScore: 50,
    priorityLabel: "high",
    avgMonthlySearches: 100,
    ...overrides,
  };
}

// ── the launch set ──────────────────────────────────────────────────────────

test("THE CAP IS ENFORCED, and nothing past it is discarded", () => {
  // 201 INCLUDE keywords on a real run. Launching them all splits the budget two
  // hundred ways and starves every one of the volume Smart Bidding needs.
  const rows = Array.from({ length: 60 }, (_, i) =>
    candidate({ _id: String(i), priorityScore: 100 - i, priorityLabel: "critical" }),
  );
  const selection = selectLaunchSet(rows);
  assert.equal(selection.include.length, LAUNCH_SET_MAX);
  assert.equal(selection.reserve.length, 60 - LAUNCH_SET_MAX);
  // NOTHING IS LOST — the reserve holds every one of them, with its score.
  assert.equal(selection.include.length + selection.reserve.length, 60);
});

test("tier 1 fills first, then MEDIUM tops up to the minimum, and LOW never enters", () => {
  const rows = [
    ...Array.from({ length: 5 }, (_, i) =>
      candidate({ _id: `c${i}`, priorityLabel: "critical", priorityScore: 90 }),
    ),
    ...Array.from({ length: 30 }, (_, i) =>
      candidate({ _id: `m${i}`, priorityLabel: "medium", priorityScore: 40 }),
    ),
    ...Array.from({ length: 30 }, (_, i) =>
      candidate({ _id: `l${i}`, priorityLabel: "low", priorityScore: 10 }),
    ),
  ];
  const selection = selectLaunchSet(rows);
  assert.equal(selection.include.length, LAUNCH_SET_TARGET_MIN);
  assert.equal(selection.include.filter((r) => r.priorityLabel === "critical").length, 5);
  assert.equal(selection.include.filter((r) => r.priorityLabel === "medium").length, 15);
  // A campaign padded to twenty with bottom-band keywords is worse than a
  // campaign of twelve good ones.
  assert.equal(selection.include.some((r) => r.priorityLabel === "low"), false);
});

test("only INCLUDE rows are candidates — review and exclude are left as classified", () => {
  const selection = selectLaunchSet([
    candidate({ _id: "a", verdict: "include" }),
    candidate({ _id: "b", verdict: "review" }),
    candidate({ _id: "c", verdict: "exclude" }),
    candidate({ _id: "d", verdict: null }),
  ]);
  assert.deepEqual(selection.include.map((r) => r._id), ["a"]);
  assert.equal(selection.reserve.length, 0);
});

test("THE RANKING IS DETERMINISTIC — the text tiebreak is load-bearing", () => {
  // A classifier gives near-identical phrases the same score. Without the final
  // tiebreak the launch set would differ between two runs over identical data.
  const a = candidate({ _id: "1", text: "abstract wall art for living room", priorityScore: 82 });
  const b = candidate({ _id: "2", text: "abstract wall art living room", priorityScore: 82 });
  assert.equal(compareByLaunchRank(a, b) < 0, true);
  assert.equal(compareByLaunchRank(b, a) > 0, true);
  // Score wins over volume, volume wins over text.
  assert.equal(
    compareByLaunchRank(
      candidate({ _id: "1", priorityScore: 90, avgMonthlySearches: 1 }),
      candidate({ _id: "2", priorityScore: 10, avgMonthlySearches: 9_999 }),
    ) < 0,
    true,
  );
});

test("A MISSING SCORE SORTS LAST rather than throwing or sorting first", () => {
  const selection = selectLaunchSet([
    candidate({ _id: "scored", priorityScore: 80 }),
    candidate({ _id: "unscored", priorityScore: null }),
  ]);
  assert.equal(selection.include[0]._id, "scored");
});

// ── the tick, which is the decision ─────────────────────────────────────────

test("`enabled` AND `verdict` MOVE TOGETHER — the contradiction bug, pinned", () => {
  // The reference set the launch flag and left the verdict, so an ad group went
  // on reporting "0 included" for a keyword that WAS in the campaign, with
  // "Held in reserve" printed underneath it.
  assert.equal(verdictForInclusion(true), "include");
  assert.equal(verdictForInclusion(false), "review");
  // And the stale reason is CLEARED, not left contradicting the row.
  assert.equal(excludeReasonForInclusion(true), null);
  assert.equal(excludeReasonForInclusion(false), RESERVE_REASON);
});

test("the reserve is described as a positive fact, not a warning", () => {
  const message = describeLaunchSet({
    include: [candidate({ _id: "a" })],
    reserve: [candidate({ _id: "b" })],
  });
  assert.match(message, /held in reserve with their scores intact/);
  assert.equal(/error|problem|warning/i.test(message), false);

  // Candidates EXISTED and none ranked — a threshold outcome, so the threshold
  // wording is the right one.
  assert.match(
    describeLaunchSet({ include: [], reserve: [candidate({ _id: "b" })] }),
    /No keyword scored highly enough/,
  );
});

// ── nothing selected: two different facts, two different sentences ──────────

test("NO CANDIDATES AT ALL is not reported as a scoring threshold", () => {
  // Both lists are drawn from the `include` verdict only, so an empty reserve
  // beside an empty launch set means the classifier included nothing. Observed
  // live: 278 keywords, all excluded, and the merchant was told nothing "scored
  // highly enough" — which sends them hunting for a bar to lower when the real
  // cause is a keyword set that describes a different business.
  const message = describeLaunchSet({ include: [], reserve: [] });

  assert.doesNotMatch(message, /scored highly enough/);
  assert.match(message, /judged worth bidding on/i);
  assert.match(message, /excluded or held for review/i);
  // And it names the check that actually resolves it.
  assert.match(message, /reason given/i);
  assert.match(message, /different business/i);
});

test("the two zero-enabled cases produce DIFFERENT sentences", () => {
  const noCandidates = describeLaunchSet({ include: [], reserve: [] });
  const noneRanked = describeLaunchSet({ include: [], reserve: [candidate({ _id: "b" })] });

  assert.notEqual(noCandidates, noneRanked);
});

test("neither zero-enabled sentence blames the merchant or reads as an error", () => {
  for (const message of [
    describeLaunchSet({ include: [], reserve: [] }),
    describeLaunchSet({ include: [], reserve: [candidate({ _id: "b" })] }),
  ]) {
    assert.equal(/error|failed|problem/i.test(message), false);
  }
});

test("the selection logic itself is unchanged by the wording fix", () => {
  // The thresholds are the reference's and stay the reference's: an `include`
  // verdict at `low` priority is still never selected, and that is what produces
  // the "none ranked" case above.
  const rows = [
    candidate({ _id: "a", verdict: "include", priorityLabel: "low", priorityScore: 99 }),
    candidate({ _id: "b", verdict: "include", priorityLabel: "low", priorityScore: 98 }),
  ];
  const selection = selectLaunchSet(rows);

  assert.equal(selection.include.length, 0);
  assert.equal(selection.reserve.length, 2);
  assert.match(describeLaunchSet(selection), /No keyword scored highly enough/);
});

test("an all-excluded set yields no candidates, so neither list has anything", () => {
  const rows = [
    candidate({ _id: "a", verdict: "exclude", priorityLabel: "low", priorityScore: 0 }),
    candidate({ _id: "b", verdict: "exclude", priorityLabel: "low", priorityScore: 0 }),
  ];
  const selection = selectLaunchSet(rows);

  assert.equal(selection.include.length, 0);
  assert.equal(selection.reserve.length, 0);
  assert.match(describeLaunchSet(selection), /judged worth bidding on/i);
});

// ── provenance scopes ───────────────────────────────────────────────────────

test("EVERY SCOPE CARRIES THE TENANT, and it is not optional", () => {
  // These fragments are spread into `deleteMany`. A delete scope missing its
  // tenant clause is the most destructive shape a query in this codebase has.
  const scopes = [
    analyzableScope("w1", "p1"),
    unclassifiedScope("w1", "p1"),
    launchableScope("w1", "p1"),
    replaceScope("w1", "p1", "planner"),
    seedScope("w1", "p1", "generated"),
    staleClaimScope("w1", "p1", new Date()),
  ];
  for (const scope of scopes) {
    assert.equal(scope.workspaceId, "w1", JSON.stringify(scope));
    assert.equal(scope.pipelineId, "p1", JSON.stringify(scope));
  }
});

test("THE FOUR REPLACE SCOPES ARE MUTUALLY DISJOINT — the data-loss bug, pinned", () => {
  // The reference's CSV import ran `deleteMany({ pipelineId, isImported: true })`
  // and silently wiped an AI research run. Each scope names exactly one source.
  const sources = ["planner", "manual", "store", "generated"] as const;
  const seen = new Set<string>();
  for (const source of sources) {
    const scope = replaceScope("w1", "p1", source);
    assert.equal(scope.source, source);
    assert.equal(scope.isSeed, false);
    seen.add(String(scope.source));
  }
  assert.equal(seen.size, sources.length);
});

test("SEEDS ARE NEVER ANALYZABLE AND NEVER LAUNCHABLE", () => {
  // Ten onboarding seed terms reached a live campaign in the reference and
  // founded an unwanted "General" ad group.
  assert.equal(analyzableScope("w", "p").isSeed, false);
  assert.deepEqual(launchableScope("w", "p").isSeed, { $ne: true });
  assert.equal(ANALYZABLE_SOURCES.includes("seed"), false);
});

test("replacing keywords does NOT replace the seeds they came from", () => {
  assert.equal(replaceScope("w", "p", "generated").isSeed, false);
  assert.equal(seedScope("w", "p", "generated").isSeed, true);
});

test("every source has a merchant-facing label, so the UI cannot invent one", () => {
  for (const source of KEYWORD_SOURCE_VALUES) {
    const label = describeSource(source);
    assert.ok(label.length > 0, source);
    assert.notEqual(label, source);
  }
});
