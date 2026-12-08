import { test } from "node:test";
import assert from "node:assert/strict";

import { META_POLICY_FIELDS, type MetaPolicyCode } from "./meta-policy";
import {
  FIELD_EDIT_ANCHOR,
  FIELD_ORDER,
  fieldEditAnchor,
  fieldEditTarget,
  fieldLabel,
  findingLanguage,
  severityLabel,
  summariseReview,
} from "./meta-policy-language";

// ─────────────────────────────────────────────────────────────────────────────
// THE REVIEW, AS A MERCHANT READS IT.
//
// The screen this fixes reported every finding as "Worth a look" followed by a
// paragraph, so severity, the problem, the reason and the fix were all one
// undifferentiated sentence. None of that is a logic bug — the engine was right
// every time — which is exactly why it needs tests of its own.
//
// The engine is NOT retested here. What is asserted is that the presentation
// layer cannot change a verdict, cannot invent a fix, and cannot claim Meta
// said something.
// ─────────────────────────────────────────────────────────────────────────────

const CODES: MetaPolicyCode[] = [
  "prohibited_claim",
  "unsupported_specific",
  "unsupported_policy_claim",
  "before_after",
  "claimed_affiliation",
  "excessive_caps",
  "excessive_punctuation",
  "cta_mismatch",
  "destination_mismatch",
  "not_sendable",
  "reviewer_note",
  "media_check",
];

/**
 * The one code whose finding carries no rule a per-code sentence could restate.
 * `reviewer_note` USED to be here: its fallback is now the rule every model
 * note restates (describe only what the business offers and the page shows),
 * and the grounded per-finding suggestion from `meta-policy-fix.ts` comes first.
 */
const NO_DERIVED_FIX: MetaPolicyCode[] = ["not_sendable"];

function review(over: Partial<Parameters<typeof summariseReview>[0]> = {}) {
  return summariseReview({
    freshness: "current",
    findings: [],
    attempts: 1,
    checkedAt: "2026-09-22T11:30:00.000Z",
    ...over,
  });
}

// ── the four statuses ────────────────────────────────────────────────────────

test("a clean, current review is PASSED", () => {
  const summary = review();
  assert.equal(summary.status, "passed");
  assert.equal(summary.label, "Passed");
  assert.equal(summary.blocking, 0);
  assert.equal(summary.warnings, 0);
  assert.equal(summary.clear, META_POLICY_FIELDS.length);
  assert.equal(summary.readyForPreview, true);
});

test("warnings alone are WARNING, never Needs attention", () => {
  const summary = review({
    findings: [{ field: "headline", severity: "warn" }],
  });
  assert.equal(summary.status, "warning");
  assert.equal(summary.label, "Warning");
  assert.equal(summary.warnings, 1);
  assert.equal(summary.blocking, 0);
  // A warning holds nothing up, so preview is still reachable.
  assert.equal(summary.readyForPreview, true);
});

test("one blocking finding is NEEDS ATTENTION, whatever else is there", () => {
  const summary = review({
    findings: [
      { field: "primaryText", severity: "block" },
      { field: "headline", severity: "warn" },
      { field: "description", severity: "warn" },
    ],
  });
  assert.equal(summary.status, "needs_attention");
  assert.equal(summary.blocking, 1);
  assert.equal(summary.warnings, 2);
  assert.equal(summary.readyForPreview, false);
});

test("an unreviewed ad is NOT CHECKED, and that is not a failure", () => {
  const summary = review({ freshness: "unreviewed", checkedAt: null, attempts: 0 });
  assert.equal(summary.status, "not_checked");
  assert.equal(summary.label, "Not checked");
  assert.equal(summary.readyForPreview, false);
  assert.match(summary.headline, /not a problem with it/i);
  assert.equal(summary.lastRun, "");
});

test("A STALE VERDICT REPORTS `Not checked`, and reports NO counts from it", () => {
  // The stored findings describe text that is gone. Reporting `passed` — or
  // even the old counts — would put a verdict over copy nothing has read.
  const summary = review({
    freshness: "stale",
    findings: [
      { field: "primaryText", severity: "block" },
      { field: "headline", severity: "warn" },
    ],
  });
  assert.equal(summary.status, "not_checked");
  assert.equal(summary.blocking, 0);
  assert.equal(summary.warnings, 0);
  assert.equal(summary.clear, 0);
  assert.equal(summary.readyForPreview, false);
  assert.match(summary.headline, /edited the ad since/i);
});

// ── the counts behind the status ─────────────────────────────────────────────

test("the clear count is FIELDS WITH NOTHING, not a number nobody measured", () => {
  const summary = review({
    findings: [
      { field: "primaryText", severity: "block" },
      // Two findings on ONE field is still one field that is not clear.
      { field: "primaryText", severity: "warn" },
      { field: "media", severity: "warn" },
    ],
  });
  assert.equal(summary.checked, META_POLICY_FIELDS.length);
  assert.equal(summary.clear, META_POLICY_FIELDS.length - 2);
});

test("the last-run line is FIXED UTC and reports repeat checks", () => {
  // `toLocaleString()` is what produced this project's one recorded hydration
  // mismatch, and this panel's buttons only work once hydrated.
  assert.equal(review({ attempts: 1 }).lastRun, "Last checked 2026-09-22 11:30 UTC");
  assert.equal(review({ attempts: 4 }).lastRun, "Last checked 2026-09-22 11:30 UTC · 4 checks run");
  assert.doesNotMatch(review().lastRun, /AM|PM|\//);
});

test("the headline counts agree with the badges, singular and plural", () => {
  assert.match(review({ findings: [{ field: "headline", severity: "warn" }] }).headline, /1 warning is/);
  assert.match(
    review({
      findings: [
        { field: "headline", severity: "warn" },
        { field: "description", severity: "warn" },
      ],
    }).headline,
    /2 warnings are/,
  );
  assert.match(
    review({ findings: [{ field: "primaryText", severity: "block" }] }).headline,
    /1 thing needs/,
  );
});

// ── one finding: severity, title, why, fix ───────────────────────────────────

test("EVERY code has a title and a reason — none falls through to raw jargon", () => {
  for (const code of CODES) {
    const language = findingLanguage(code);
    assert.ok(language.title.length > 0, code);
    assert.ok(language.why.length > 0, code);
    // The title is a few words a person reads, never the code itself.
    assert.doesNotMatch(language.title, /_/, code);
  }
});

test("a code with a RULE behind it gets a suggested fix", () => {
  for (const code of CODES) {
    if (NO_DERIVED_FIX.includes(code)) continue;
    const { fix } = findingLanguage(code);
    assert.ok(fix && fix.length > 0, `${code} should carry a fix derived from its own rule`);
  }
});

test("NO FIX IS INVENTED where the finding carries no rule to restate", () => {
  // `not_sendable`'s message already names the exact field problem; a
  // confident extra sentence would be a fabrication wearing the same badge.
  for (const code of NO_DERIVED_FIX) {
    assert.equal(findingLanguage(code).fix, null, code);
  }
});

test("an UNRECOGNISED code is named, never diagnosed", () => {
  const language = findingLanguage("something_a_later_build_wrote");
  assert.equal(language.fix, null);
  assert.match(language.why, /something_a_later_build_wrote/);
  assert.match(language.why, /does not recognise/i);
});

test("blocking and warning findings get DIFFERENT badges", () => {
  assert.equal(severityLabel("block"), "Needs attention");
  assert.equal(severityLabel("warn"), "Warning");
  assert.notEqual(severityLabel("block"), severityLabel("warn"));
});

// ── nothing here predicts what Meta will do ──────────────────────────────────

test("NO WORDING CLAIMS META REJECTED, REFUSED OR VIOLATED ANYTHING", () => {
  // Meta reviews an ad AFTER submission and this project has never made a live
  // Meta ad call (V8), so a sentence in this app's own voice saying Meta said
  // something would be a claim it is in no position to make.
  const prose = [
    ...CODES.flatMap((code) => {
      const l = findingLanguage(code);
      return [l.title, l.why, l.fix ?? ""];
    }),
    review().headline,
    review({ findings: [{ field: "headline", severity: "warn" }] }).headline,
    review({ findings: [{ field: "headline", severity: "block" }] }).headline,
    review({ freshness: "unreviewed", checkedAt: null }).headline,
    review({ freshness: "stale" }).headline,
  ].join(" ");

  for (const claim of [
    /meta (has )?(rejected|refused|declined|disapproved)/i,
    /meta violation/i,
    /violates meta/i,
    /meta (has )?approved/i,
    /rejected by meta/i,
  ]) {
    assert.doesNotMatch(prose, claim, `wording must not assert ${claim}`);
  }
});

// ── the field labels and the edit targets ────────────────────────────────────

test("every field a finding can carry has a label and an edit anchor", () => {
  for (const field of META_POLICY_FIELDS) {
    assert.ok(fieldLabel(field).length > 0, field);
    assert.doesNotMatch(fieldLabel(field), /[A-Z]{2}|[a-z][A-Z]/, `${field} label reads as prose`);
    assert.equal(typeof fieldEditAnchor(field), "string");
  }
  assert.deepEqual([...FIELD_ORDER], [...META_POLICY_FIELDS]);
});

test("the edit anchors are UNIQUE, so two fields cannot jump to one control", () => {
  const anchors = Object.values(FIELD_EDIT_ANCHOR);
  assert.equal(new Set(anchors).size, anchors.length);
});

test("an unknown field degrades rather than throwing", () => {
  // A row written by a later build could name a field this release has no
  // control for. Showing the raw name beats crashing the panel.
  assert.equal(fieldLabel("somethingElse"), "somethingElse");
  assert.equal(fieldEditAnchor("somethingElse"), null);
});

test("EACH FIELD'S EDIT OPENS THE META SCREEN THAT OWNS IT", () => {
  const base = "/app/meta-pipelines/m";
  // Copy and the button → Ad + creative, deep-linked to the control.
  for (const field of ["primaryText", "headline", "description", "callToAction"]) {
    const target = fieldEditTarget(base, field);
    assert.equal(target?.step, "ad", field);
    assert.equal(target?.href, `${base}/ad#${fieldEditAnchor(field)}`, field);
  }
  // The image → Ad images, which renders no creative anchor.
  assert.deepEqual(fieldEditTarget(base, "media"), {
    step: "ad_images",
    href: `${base}/ad-images`,
    stepLabel: "Ad images",
  });
  for (const field of ["audience", "placements", "schedule"]) {
    assert.equal(fieldEditTarget(base, field)?.href, `${base}/ad-set`, field);
  }
  for (const field of ["campaign", "objective", "budget", "destination"]) {
    assert.equal(fieldEditTarget(base, field)?.href, base, field);
  }
  // Every field the engine can emit has a target; an unknown one gets none.
  for (const field of META_POLICY_FIELDS) assert.ok(fieldEditTarget(base, field), field);
  assert.equal(fieldEditTarget(base, "somethingElse"), null);
});
