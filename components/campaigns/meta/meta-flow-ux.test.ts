import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { metaFlowSteps, nextMetaStep } from "./meta-flow";

// ─────────────────────────────────────────────────────────────────────────────
// Ported (Phase 8) from the SaaS `components/campaigns/meta/meta-flow-ux.test.ts`: the
// assertions about THIS slice's files (the flow helper, the campaign page, the ad set page,
// `MetaBuildWorkspace` and the rail). Re-pointed to `app/app/meta-pipelines/...` (S3);
// JSX-attribute scans follow the Polaris markup (`title=` → `heading=` on `s-page` /
// `s-banner` / `s-section`), each marked `// Phase 8:`. The SaaS assertions about the ad
// page, the ad editor, the media and policy panels, the review page, the launch modal, the
// app shell and the Studio redirect belong to the screens other Phase 8 slices port and are
// not repeated here. The rail's Tailwind-class scans are replaced by the Polaris facts that
// protect the same layout rules.
//
// THE META FLOW, AS A MERCHANT SEES IT.
//
// Source scans, because what is being asserted is which screen renders what and
// what the strings say. The step helper is pure and is tested directly.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

const CAMPAIGN_PAGE = source("app/app/meta-pipelines/[metaPipelineId]/page.tsx"); // Phase 8: re-pointed (S3)
const AD_SET_PAGE = source("app/app/meta-pipelines/[metaPipelineId]/ad-set/page.tsx"); // Phase 8: re-pointed (S3)
const BUILD_WORKSPACE = source("components/campaigns/MetaBuildWorkspace.tsx");
const RAIL = source("components/campaigns/meta/MetaFlowSteps.tsx");

// ── the creative fields are on ONE screen ───────────────────────────────────

test("THE AD'S FIELDS ARE NOT EDITABLE ON THE CAMPAIGN SCREEN", () => {
  assert.doesNotMatch(BUILD_WORKSPACE, /setPrimaryText|setHeadline|setDescription/);
  assert.doesNotMatch(BUILD_WORKSPACE, /creative\/?"?\s*,\s*\{\s*method: "PUT"/);
});

// ── the step is named, and the next one is too ──────────────────────────────

test("EACH SCREEN SAYS WHICH STEP IT IS", () => {
  assert.match(CAMPAIGN_PAGE, /Step 1 of the Meta flow/);
  // Phase 8: PageHeader `title=` → `s-page heading=`.
  assert.match(AD_SET_PAGE, /heading="Step 2 — Who sees it, and where"/);
});

test("EVERY SCREEN IN THE FLOW RENDERS THE SAME RAIL", () => {
  assert.match(CAMPAIGN_PAGE, /<MetaFlowSteps steps=\{steps\} current="campaign"/);
  assert.match(AD_SET_PAGE, /<MetaFlowSteps steps=\{steps\} current="ad_set"/);
});

test("the campaign and the ad set each point at what comes next", () => {
  // Phase 8: Alert `title=` → `s-banner heading=`.
  assert.match(CAMPAIGN_PAGE, /heading=\{`Next: \$\{next\.label\}`\}/);
  assert.match(AD_SET_PAGE, /heading="Next: write the ad"/);
});

// ── the flow helper ─────────────────────────────────────────────────────────

// Phase 8: no `workspaceId` — it existed only to build URLs (S3).
const FLOW_INPUT = {
  metaPipelineId: "pipe-1",
  adSetSaved: false,
  adSetReady: false,
  adWritten: false,
  adImagesReady: false,
  adImagesCount: { ready: 0, total: 0 },
  reviewCurrent: false,
  reviewClean: false,
  launched: false,
};

test("the flow is SIX steps, in the order a merchant does them", () => {
  const steps = metaFlowSteps(FLOW_INPUT);
  assert.deepEqual(
    steps.map((step) => step.id),
    ["campaign", "ad_set", "ad", "ad_images", "review", "preview"],
  );
});

test("every step links inside the embedded app", () => {
  // Phase 8: the SaaS hrefs were `/workspaces/{id}/meta-pipelines/...`.
  for (const step of metaFlowSteps(FLOW_INPUT)) {
    assert.match(step.href ?? "", /^\/app\/meta-pipelines\/pipe-1(\/|$)/, step.id);
  }
});

test("DONE MEANS COMPLETED, NEVER VISITED", () => {
  const empty = metaFlowSteps(FLOW_INPUT);
  assert.deepEqual(
    empty.filter((step) => step.done).map((step) => step.id),
    ["campaign"],
  );

  const finished = metaFlowSteps({
    ...FLOW_INPUT,
    adImagesReady: true,
    adImagesCount: { ready: 2, total: 2 },
    adSetSaved: true,
    adSetReady: true,
    adWritten: true,
    reviewCurrent: true,
    reviewClean: true,
  });
  assert.deepEqual(
    finished.filter((step) => step.done).map((step) => step.id),
    ["campaign", "ad_set", "ad", "ad_images", "review"],
  );
});

test("A SAVED BUT UNFINISHED AD SET IS NOT TICKED", () => {
  const steps = metaFlowSteps({ ...FLOW_INPUT, adSetSaved: true, adSetReady: false });
  assert.equal(steps.find((step) => step.id === "ad_set")?.done, false);
});

test("A STALE REVIEW IS NOT A TICKED REVIEW", () => {
  const steps = metaFlowSteps({ ...FLOW_INPUT, reviewCurrent: false, reviewClean: true });
  assert.equal(steps.find((step) => step.id === "review")?.done, false);
});

test("EVERY STEP IS SOMEWHERE TO GO, and the last one is Preview & launch", () => {
  const steps = metaFlowSteps(FLOW_INPUT);
  for (const step of steps) {
    assert.ok(step.href, `${step.id} should link`);
  }
  assert.equal(steps.at(-1)?.id, "preview");
  assert.equal(steps.at(-1)?.label, "Preview & launch");
  assert.equal(
    steps.some((step) => (step.id as string) === "launch"),
    false,
    "launch is an action, not a step",
  );
});

test("`nextMetaStep` names the first unfinished step that HAS a screen", () => {
  assert.equal(nextMetaStep(metaFlowSteps(FLOW_INPUT))?.id, "ad_set");
  assert.equal(
    nextMetaStep(metaFlowSteps({ ...FLOW_INPUT, adSetSaved: true, adSetReady: true }))?.id,
    "ad",
  );
  assert.equal(
    nextMetaStep(
      metaFlowSteps({
        ...FLOW_INPUT,
        adSetSaved: true,
        adSetReady: true,
        adWritten: true,
      }),
    )?.id,
    "ad_images",
  );
  const reviewed = {
    ...FLOW_INPUT,
    adSetSaved: true,
    adSetReady: true,
    adWritten: true,
    adImagesReady: true,
    adImagesCount: { ready: 1, total: 1 },
    reviewCurrent: true,
    reviewClean: true,
  };
  assert.equal(nextMetaStep(metaFlowSteps(reviewed))?.id, "preview");
  assert.equal(
    nextMetaStep(metaFlowSteps({ ...reviewed, launched: true })),
    null,
  );
});

// ── nothing claims Meta has approved the ad ─────────────────────────────────

test("NOTHING SAYS META HAS ACCEPTED OR VALIDATED THE AD", () => {
  assert.doesNotMatch(BUILD_WORKSPACE, /Meta accepted this/);
  assert.doesNotMatch(BUILD_WORKSPACE, /Meta has validated/);
});

test("AND THE TWO REVIEWS ARE TOLD APART, in the merchant's words", () => {
  assert.match(BUILD_WORKSPACE, /not an ad review/i);
  assert.match(BUILD_WORKSPACE, /Meta reviews the ad/i);
  assert.match(BUILD_WORKSPACE, /after/i);
});

test("the check panel is named in an advertiser's words, and says what it checks", () => {
  // Phase 8: CardHeader `title=` → `s-section heading=`; `&` is written `&amp;` in the JSX text.
  assert.match(BUILD_WORKSPACE, /heading="Check and launch"/);
  assert.match(BUILD_WORKSPACE, /Launching happens on Preview &amp; launch, after one review/);
});

test("THE META UI SAYS CAMPAIGN, NOT `build`", () => {
  for (const [rel, text] of [
    ["campaign page", CAMPAIGN_PAGE],
    ["ad set page", AD_SET_PAGE],
    ["check panel", BUILD_WORKSPACE],
  ] as const) {
    const prose = text
      .replace(/MetaBuildWorkspace|BuildRowActions|buildCopy|build=\{/g, "")
      .replace(/\bbuild\.[A-Za-z]+/g, "");
    assert.doesNotMatch(prose, /\bthis build\b|\bthe build\b|\bad build\b|\bbuilds\b/i, rel);
  }
});

test("the launch button is an ACTION, and the not-ready state is a STATUS", () => {
  assert.doesNotMatch(BUILD_WORKSPACE, />\s*Launch paused\s*</);
  // ONE LAUNCH DOOR. The campaign screen links to the review on Preview & launch.
  assert.doesNotMatch(BUILD_WORKSPACE, /method: "POST"|fetch\(/);
  assert.match(BUILD_WORKSPACE, /meta-pipelines\/\$\{metaPipelineId\}\/preview`/);
  assert.match(BUILD_WORKSPACE, /Review and launch/);
});

test("a step badge names ITS STEP, never the whole campaign", () => {
  assert.match(AD_SET_PAGE, /"Ad set ready"/);
  assert.doesNotMatch(AD_SET_PAGE, /"Ready to launch"/);
});

// ── the rail's own layout ───────────────────────────────────────────────────

test("THE STEP TITLE IS NEVER SQUEEZED BY THE BADGE", () => {
  // Phase 8: the SaaS pinned Tailwind classes. In Polaris the number/check and the title
  // are ONE inline stack, and "You are here" is a separate item of the wrapping row
  // around it, so it drops beneath rather than coming between them.
  const unit = RAIL.indexOf("{step.label}");
  const badge = RAIL.indexOf("You are here");
  assert.ok(unit > 0 && badge > unit, "the badge follows the number + title unit");
  const between = RAIL.slice(unit, badge);
  assert.match(between, /<\/s-stack>/, "the title's unit is closed before the badge");
});

test("A TITLE THAT MUST WRAP WRAPS EVENLY, and the rail never overflows", () => {
  // Phase 8: the cards are an `s-grid` that wraps (auto-fit, with the SaaS's 10.5rem
  // minimum), never a sideways-scrolling row.
  assert.match(RAIL, /gridTemplateColumns="repeat\(auto-fit, minmax\(10\.5rem, 1fr\)\)"/);
  assert.doesNotMatch(RAIL, /overflow|nowrap/);
});

test("a step with no screen is not a link", () => {
  assert.match(RAIL, /step\.href \? \(\s*<s-clickable href=\{step\.href\}/);
});

test("the rail still renders the same six steps, unchanged", () => {
  const steps = metaFlowSteps(FLOW_INPUT);
  assert.equal(steps.length, 6);
  assert.deepEqual(
    steps.map((step) => step.label),
    ["Campaign", "Ad set", "Ad + creative", "Ad images", "Review", "Preview & launch"],
  );
});
