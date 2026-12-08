import { test } from "node:test";
import assert from "node:assert/strict";

import {
  allSelected,
  applySelection,
  inclusionUpdateFor,
  inclusionUpdatesFor,
  launchableIds,
  selectionCounts,
  type SelectableKeyword,
  continueBlockedReason,
  selectedGroupCount,
  processingCount,
  selectedUnanalyzedIds,
} from "./selection";

function row(over: Partial<SelectableKeyword> & { _id: string }): SelectableKeyword {
  return {
    text: over._id,
    enabled: false,
    verdict: null,
    excludeReason: null,
    ...over,
  };
}

// ── what a tick MEANS ────────────────────────────────────────────────────────

test("ticking an ANALYZED keyword sets enabled AND promotes the verdict to include", () => {
  // The reference moved `passedFilter` alone first, and the row ticked while the
  // ad group above it still read "0 included" — because that count reads the
  // STATUS. The two must move together or the screen contradicts itself.
  assert.deepEqual(inclusionUpdateFor("k1", true, "review"), {
    _id: "k1",
    enabled: true,
    verdict: "include",
    excludeReason: null,
  });
});

test("unticking an ANALYZED keyword records REVIEW, never EXCLUDE", () => {
  // `exclude` is the CLASSIFIER'S verdict and carries its reason. A merchant who
  // unticks has said "not this time", not "this is junk", and writing their
  // choice as the model's conclusion would put words in its mouth.
  assert.equal(inclusionUpdateFor("k1", false, "include").verdict, "review");
});

test("REGRESSION: a NEVER-ANALYZED keyword keeps its null verdict when ticked", () => {
  // FOUND IN THE BROWSER, not in a test. `unclassifiedScope` selects rows by
  // `verdict: null`, so writing any verdict onto a never-analyzed row removes it
  // from the analysis queue permanently — Analyze then answers "nothing left to
  // classify" and the row keeps an em dash in every score column forever.
  //
  // The reproduction was ordinary: tick "select all", untick it again, press
  // Analyze. Four freshly-typed keywords had been written `include` then
  // `review`, and not one of them was ever classified.
  assert.equal(inclusionUpdateFor("k1", true, null).verdict, null);
  assert.equal(inclusionUpdateFor("k1", false, null).verdict, null);
  assert.equal(inclusionUpdateFor("k1", true, undefined).verdict, null);
  // `enabled` still moves — the tick governs what LAUNCHES either way.
  assert.equal(inclusionUpdateFor("k1", true, null).enabled, true);
});

test("a row whose claim is IN FLIGHT is not overwritten either", () => {
  // `processing` is a claim another batch holds, not a conclusion. Overwriting
  // it would free a row that is being worked on.
  assert.equal(inclusionUpdateFor("k1", true, "processing").verdict, null);
});

test("a human decision CLEARS the classifier's exclude reason, both ways", () => {
  // Otherwise an included keyword sits beside a sentence explaining why it was
  // dropped, and the merchant cannot tell which one is current.
  assert.equal(inclusionUpdateFor("k1", true, "exclude").excludeReason, null);
  assert.equal(inclusionUpdateFor("k1", false, "include").excludeReason, null);
});

test("rows already holding the target state produce NO update", () => {
  // Not an optimisation: a no-op write still counts as a modification, so
  // "select all" on a complete selection would report hundreds of changes and
  // tell the merchant something happened when nothing did.
  const rows = [
    row({ _id: "a", enabled: true }),
    row({ _id: "b", enabled: false }),
    row({ _id: "c", enabled: false }),
  ];
  const updates = inclusionUpdatesFor(rows, ["a", "b", "c"], true);
  assert.deepEqual(updates.map((u) => u._id), ["b", "c"]);
});

test("an id that is not in the table is ignored rather than fabricated", () => {
  const rows = [row({ _id: "a", enabled: false })];
  assert.deepEqual(inclusionUpdatesFor(rows, ["a", "ghost"], true).map((u) => u._id), ["a"]);
});

test("applySelection mirrors exactly what was persisted, and keeps the row shape", () => {
  const rows = [
    { ...row({ _id: "a", verdict: "exclude" as const, excludeReason: "Too broad" }), extra: 7 },
    { ...row({ _id: "b", enabled: true, verdict: "include" as const }), extra: 8 },
  ];
  const next = applySelection(rows, ["a"], true);
  assert.equal(next[0].enabled, true);
  assert.equal(next[0].verdict, "include");
  assert.equal(next[0].excludeReason, null);
  // The generic preserves fields the selection knows nothing about — the table
  // holds volume, bids and trends on the same object.
  assert.equal(next[0].extra, 7);
  // And the untouched row is untouched.
  assert.deepEqual(next[1], rows[1]);
});

// ── counts ───────────────────────────────────────────────────────────────────

test("selected is counted from `enabled` ONLY, never from the verdict", () => {
  // `enabled` is what the launch reads. Deriving the on-screen number from the
  // verdict instead would let the count and the set that actually launches
  // disagree — which is the whole failure this module exists to prevent.
  const rows = [
    row({ _id: "a", enabled: true, verdict: "review" }),
    row({ _id: "b", enabled: false, verdict: "include" }),
  ];
  assert.equal(selectionCounts(rows).selected, 1);
});

test("every verdict bucket is counted, and an unclassified row is its own bucket", () => {
  const counts = selectionCounts([
    row({ _id: "a", enabled: true, verdict: "include" }),
    row({ _id: "b", verdict: "review" }),
    row({ _id: "c", verdict: "exclude" }),
    row({ _id: "d", verdict: null }),
    row({ _id: "e", verdict: "processing" }),
  ]);
  assert.deepEqual(counts, {
    total: 5,
    selected: 1,
    include: 1,
    review: 1,
    exclude: 1,
    // `processing` and "never analyzed" both count as not-yet-classified for
    // the header, because to a merchant they are the same waiting.
    unclassified: 2,
  });
});

// ── the handoff to ad-group planning ─────────────────────────────────────────

test("launchable keywords are the ENABLED, non-seed rows — mirroring launchableScope", () => {
  // This is the handoff the batch exists to make honest: what the merchant
  // ticked is what gets grouped, and what gets grouped is what launches. The
  // filter here must stay identical to `launchableScope` in keyword-source.ts.
  const rows = [
    row({ _id: "a", enabled: true }),
    row({ _id: "b", enabled: false }),
    row({ _id: "c", enabled: true, isSeed: true }),
    row({ _id: "d", enabled: true }),
  ];
  assert.deepEqual(launchableIds(rows), ["a", "d"]);
});

test("a seed row is never selectable by the select-all checkbox either", () => {
  assert.equal(allSelected([row({ _id: "a", enabled: true }), row({ _id: "s", isSeed: true })]), true);
  assert.equal(allSelected([row({ _id: "a", enabled: false })]), false);
  // An empty table is not "all selected" — the header checkbox must not read as
  // ticked when there is nothing to tick.
  assert.equal(allSelected([]), false);
});

test("REGRESSION: applySelection leaves an unclassified row's verdict null too", () => {
  // The local table must mirror exactly what the server stored, or the row shows
  // a status it does not have and the next reload contradicts the screen.
  const rows = [row({ _id: "a", verdict: null })];
  assert.equal(applySelection(rows, ["a"], true)[0].verdict, null);
  assert.equal(applySelection(rows, ["a"], true)[0].enabled, true);
});

// ── may the merchant leave the Keywords step ───────────────────────────────

test("Continue is READY only when the step is genuinely finished", () => {
  assert.equal(
    continueBlockedReason({
      analyzing: false,
      failed: false,
      total: 10,
      unclassified: 0,
      launchable: 3,
    }),
    null,
  );
});

test("Continue is disabled WHILE analysis runs", () => {
  const reason = continueBlockedReason({
    analyzing: true,
    failed: false,
    total: 10,
    unclassified: 0,
    launchable: 3,
  });
  assert.ok(reason);
  assert.match(reason, /still running/i);
});

test("Continue is disabled when the analysis did not complete successfully", () => {
  const reason = continueBlockedReason({
    analyzing: false,
    failed: true,
    total: 10,
    unclassified: 0,
    launchable: 3,
  });
  assert.ok(reason);
  assert.match(reason, /did not finish/i);
});

test("Continue is disabled while any keyword is still unanalyzed", () => {
  const reason = continueBlockedReason({
    analyzing: false,
    failed: false,
    total: 10,
    unclassified: 4,
    launchable: 3,
  });
  assert.ok(reason);
  assert.match(reason, /4 keywords are not analyzed/);
});

test("Continue is disabled with no launchable keyword, however complete the run", () => {
  // The requirement's own bar: a campaign would otherwise launch with nothing.
  const reason = continueBlockedReason({
    analyzing: false,
    failed: false,
    total: 10,
    unclassified: 0,
    launchable: 0,
  });
  assert.ok(reason);
  assert.match(reason, /No keyword is selected/i);
});

test("Continue is disabled on an empty table", () => {
  const reason = continueBlockedReason({
    analyzing: false,
    failed: false,
    total: 0,
    unclassified: 0,
    launchable: 0,
  });
  assert.ok(reason);
  assert.match(reason, /Add keywords first/i);
});

test("the unanalyzed sentence is singular for one keyword", () => {
  const reason = continueBlockedReason({
    analyzing: false,
    failed: false,
    total: 2,
    unclassified: 1,
    launchable: 1,
  });
  assert.match(String(reason), /1 keyword is not analyzed/);
});

test("EVERY blocked state states a reason — no silent dead control", () => {
  const blocked = [
    { analyzing: true, failed: false, total: 5, unclassified: 0, launchable: 1 },
    { analyzing: false, failed: true, total: 5, unclassified: 0, launchable: 1 },
    { analyzing: false, failed: false, total: 5, unclassified: 2, launchable: 1 },
    { analyzing: false, failed: false, total: 5, unclassified: 0, launchable: 0 },
    { analyzing: false, failed: false, total: 0, unclassified: 0, launchable: 0 },
  ];
  for (const state of blocked) {
    const reason = continueBlockedReason(state);
    assert.ok(reason && reason.length > 0, JSON.stringify(state));
  }
});

test("the launchable count and the gate agree about what counts", () => {
  // `launchableIds` is what the launch reads, and it is what feeds the gate —
  // so a ticked seed row cannot open the button.
  const rows = [
    { _id: "a", text: "seed", enabled: true, isSeed: true, verdict: "include" as const, excludeReason: null },
    { _id: "b", text: "kw", enabled: false, isSeed: false, verdict: "include" as const, excludeReason: null },
  ];
  const launchable = launchableIds(rows).length;
  assert.equal(launchable, 0);
  assert.ok(
    continueBlockedReason({
      analyzing: false,
      failed: false,
      total: rows.length,
      unclassified: 0,
      launchable,
    }),
  );
});

test("a SELECTED ad group enables Continue even with unanalyzed keywords or a failed run", () => {
  const base = { analyzing: false, total: 10, launchable: 3, selectedGroups: 1 };
  assert.equal(continueBlockedReason({ ...base, failed: false, unclassified: 4 }), null);
  assert.equal(continueBlockedReason({ ...base, failed: true, unclassified: 0 }), null);
  // Still blocked while analysis runs, with nothing added, or with no selected group.
  assert.ok(continueBlockedReason({ ...base, analyzing: true, failed: false, unclassified: 0 }));
  assert.ok(continueBlockedReason({ ...base, total: 0, launchable: 0, failed: false, unclassified: 0 }));
  assert.ok(continueBlockedReason({ ...base, selectedGroups: 0, failed: false, unclassified: 4 }));
});

test("selectedGroupCount counts only groups holding a selected keyword", () => {
  const rows = [
    { ...row({ _id: "a", enabled: true, verdict: "include" }), adGroupName: "Mugs" },
    { ...row({ _id: "b", enabled: true, verdict: "include" }), adGroupName: "Mugs" },
    { ...row({ _id: "c", enabled: false, verdict: "include" }), adGroupName: "Plates" },
    { ...row({ _id: "d", enabled: true, verdict: "include" }), adGroupName: null },
  ];
  assert.equal(selectedGroupCount(rows), 1);
});

test("selectedUnanalyzedIds: only ticked rows with no verdict yet", () => {
  const rows = [
    row({ _id: "a", enabled: true, verdict: "include" }),
    row({ _id: "b", enabled: true, verdict: null }),
    row({ _id: "c", enabled: false, verdict: null }),
    row({ _id: "d", enabled: true, verdict: "review" }),
  ];
  assert.deepEqual(selectedUnanalyzedIds(rows), ["b"]);
});

test("processingCount counts only rows claimed by a running batch", () => {
  assert.equal(
    processingCount([{ verdict: "processing" }, { verdict: null }, { verdict: "include" }, { verdict: "processing" }]),
    2,
  );
  assert.equal(processingCount([]), 0);
});
