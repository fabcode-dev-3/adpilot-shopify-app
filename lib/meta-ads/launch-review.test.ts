import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { ReadinessFinding } from "./launch-readiness";
import {
  AREA_LABEL,
  buildLaunchReview,
  launchFixTarget,
  launchReadiness,
  withMetaCheck,
  withServerRefusal,
  type LaunchReview,
} from "./launch-review";

// ─────────────────────────────────────────────────────────────────────────────
// THE SCREEN'S LAUNCH REVIEW.
//
// Its blockers are the SERVER'S (`checkMetaLaunchReadiness`, tested in
// `launch-readiness.test.ts`) and it may add no blocker of its own — only
// warnings it knows about. The modal is scanned for rendering what it is handed.
// ─────────────────────────────────────────────────────────────────────────────

const WS = "ws-1";
const MP = "mp-1";
const BASE = `/app/meta-pipelines/${MP}`;

function finding(area: ReadinessFinding["area"], problem = `${area} problem`): ReadinessFinding {
  return { area, field: `${area} field`, problem, why: `why ${area}`, step: area === "meta" ? null : area };
}

function review(overrides: Partial<Parameters<typeof buildLaunchReview>[0]> = {}): LaunchReview {
  return buildLaunchReview({
    readiness: { blockers: [], warnings: [] },
    adSetWarnings: [],
    adSetConfigured: true,
    review: { freshness: "current", status: "passed", warnings: 0 },
    imageWarnings: [],
    substituted: [],
    ...overrides,
  });
}

const CLEAN = () => review();

// ── blockers: the server's, passed through ─────────────────────────────────

test("every readiness blocker is shown, with its field, problem and WHY", () => {
  const { blockers } = review({
    readiness: { blockers: [finding("ad_images", "“Tall jug” shows the product's own photo…")], warnings: [] },
  });
  assert.equal(blockers.length, 1);
  assert.equal(blockers[0].title, "ad_images field");
  assert.match(blockers[0].detail, /Tall jug/);
  assert.equal(blockers[0].why, "why ad_images");
});

test("EVERY BLOCKER HAS A FIX that goes to the step that owns it", () => {
  const expected: Record<string, string> = {
    connection: `/app/connections/meta`,
    campaign: BASE,
    ad_set: `${BASE}/ad-set`,
    ad: `${BASE}/ad`,
    ad_images: `${BASE}/ad-images`,
    review: `${BASE}/review`,
  };
  const all = review({
    readiness: { blockers: Object.keys(expected).map((area) => finding(area as never)), warnings: [] },
  });
  for (const blocker of all.blockers) {
    const fix = launchFixTarget(blocker.area, WS, MP);
    assert.ok(fix, `${blocker.title} has no Fix`);
    assert.equal(fix.href, expected[blocker.area], blocker.title);
    assert.ok(fix.label.length > 0);
  }
});

test("THE SCREEN ADDS NO BLOCKER OF ITS OWN — whatever it knows, it only warns", () => {
  const r = review({
    adSetConfigured: false,
    adSetWarnings: [{ message: "Narrow." }],
    review: { freshness: "current", status: "manual_review", warnings: 0 },
    imageWarnings: [{ product: "Mug", message: "No 9:16 version." }],
    substituted: ["Stories"],
  });
  assert.deepEqual(r.blockers, []);
  assert.ok(r.warnings.length >= 4);
});

// ── warnings are separate, and never block ──────────────────────────────────

test("WARNINGS ARE SEPARATE FROM BLOCKERS and never block", () => {
  const r = review({
    readiness: { blockers: [], warnings: [finding("ad", "Headline may be clipped.")] },
    adSetConfigured: false,
    adSetWarnings: [{ message: "This audience may be too narrow to deliver." }],
    review: { freshness: "current", status: "passed", warnings: 2 },
    imageWarnings: [{ product: "Ridged mug", message: "No 9:16 version — this ad would not run in Stories." }],
    substituted: ["Stories"],
  });
  assert.equal(r.blockers.length, 0);
  const areas = r.warnings.map((w) => w.area);
  for (const area of ["ad", "review", "ad_set", "ad_images"]) assert.ok(areas.includes(area as never), area);
  assert.match(r.warnings.find((w) => w.area === "review")?.title ?? "", /2 wording warnings/);
  assert.match(r.warnings.find((w) => w.title === "Ridged mug")?.detail ?? "", /9:16/);
  // Warnings alone never stop a launch.
  assert.equal(launchReadiness({ review: r, check: null, launch: "not_launched" }).state, "ready");
});

// ── Meta's own check ────────────────────────────────────────────────────────

test("Meta's refusal is a blocker with its own sentence, and no invented step", () => {
  const merged = withMetaCheck(CLEAN(), {
    ready: false,
    message: "Meta would not create this.",
    problems: ["The ad set's targeting is invalid."],
    warnings: ["Consider a 9:16 image."],
  });
  assert.equal(merged.blockers.length, 1);
  assert.equal(merged.blockers[0].area, "meta");
  assert.equal(merged.blockers[0].detail, "The ad set's targeting is invalid.");
  assert.equal(launchFixTarget("meta", WS, MP), null);
  assert.equal(merged.warnings[0].area, "meta");
  // A null check changes nothing.
  assert.deepEqual(withMetaCheck(CLEAN(), null), CLEAN());
});

// ── the one readiness answer the button reads ───────────────────────────────

test("LAUNCH IS DISABLED while ANY blocker exists — whatever Meta said", () => {
  const blocked = review({ readiness: { blockers: [finding("ad_images")], warnings: [] } });
  for (const check of [null, { ready: true }, { ready: false, problems: ["x"] }]) {
    const readiness = launchReadiness({ review: withMetaCheck(blocked, check), check, launch: "not_launched" });
    assert.equal(readiness.state, "not_ready");
    assert.equal(readiness.canLaunch, false);
    assert.equal(readiness.label, "Not ready to launch");
    assert.match(readiness.explanation, /must be fixed/);
  }
});

test("ONE GATE: Launch enables exactly when the server's readiness has no blocker", () => {
  const clean = CLEAN();
  for (const check of [null, { ready: true }]) {
    const ready = launchReadiness({ review: withMetaCheck(clean, check), check, launch: "not_launched" });
    assert.equal(ready.state, "ready");
    assert.equal(ready.label, "Ready to launch");
    assert.equal(ready.canLaunch, true);
    assert.equal(ready.disabledReason, null);
  }
  // Only two top states before a launch — never a third "validate first".
  const blocked = launchReadiness({ review: review({ readiness: { blockers: [finding("ad")], warnings: [] } }), check: null, launch: "not_launched" });
  assert.equal(blocked.label, "Not ready to launch");
});

test("THE OPTIONAL META CHECK still blocks when it refuses", () => {
  const refused = withMetaCheck(CLEAN(), { ready: false, problems: ["Meta would not create this."] });
  const readiness = launchReadiness({ review: refused, check: { ready: false }, launch: "not_launched" });
  assert.equal(readiness.canLaunch, false);
  assert.equal(refused.blockers[0].area, "meta");
});

test("A SERVER 409 REPLACES the page-load blockers — the screen never keeps saying Ready", () => {
  const stale = CLEAN();
  assert.equal(launchReadiness({ review: stale, check: null, launch: "not_launched" }).canLaunch, true);
  const refused = withServerRefusal(stale, [finding("review", "This ad has been edited since it was last reviewed.")]);
  assert.equal(refused.blockers.length, 1);
  assert.equal(refused.blockers[0].area, "review");
  assert.equal(refused.blockers[0].why, "why review");
  const after = launchReadiness({ review: refused, check: null, launch: "not_launched" });
  assert.equal(after.canLaunch, false);
  assert.equal(after.label, "Not ready to launch");
  // No refusal, no change.
  assert.deepEqual(withServerRefusal(stale, null), stale);
});

test("a LAUNCHED or LAUNCHING campaign can never be launched again", () => {
  for (const input of [
    { launch: "launched" as const, check: { ready: true } },
    { launch: "launching" as const, check: { ready: true } },
    { launch: "not_launched" as const, check: { ready: false, alreadyLaunched: true } },
  ]) {
    const readiness = launchReadiness({ review: CLEAN(), ...input });
    assert.equal(readiness.canLaunch, false);
    assert.ok(readiness.state === "launched" || readiness.state === "launching");
  }
});

test("ACCEPTED IS NOT LAUNCHED — 'launching' is neutral, never success, and says it is not a result", () => {
  const r = launchReadiness({ review: CLEAN(), check: null, launch: "launching" });
  assert.equal(r.label, "Launching…");
  assert.equal(r.tone, "neutral");
  assert.match(r.explanation, /not a result yet/);
  assert.equal(r.canLaunch, false);
});

test("A FAILED launch can be retried when nothing blocks — and is not 'launched'", () => {
  const r = launchReadiness({ review: CLEAN(), check: null, launch: "failed" });
  assert.equal(r.state, "ready");
  assert.equal(r.canLaunch, true, "the retry resumes; what exists is reused");
  assert.notEqual(r.label, "Launched");
});

test("every area has a label a merchant reads", () => {
  for (const label of Object.values(AREA_LABEL)) assert.ok(label.length > 0);
});

// ── the modal renders; it does not decide ───────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");
function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}
const MODAL = source("components/campaigns/preview/MetaLaunchReviewModal.tsx");
const SCREEN = source("components/campaigns/preview/AdPreviewWorkspace.tsx");
const PAGE = source("app/app/meta-pipelines/[metaPipelineId]/preview/page.tsx"); // Phase 8: re-pointed (S3)

test("THE MODAL: pinned verdict and counts, blockers apart from warnings, then what is created", () => {
  assert.match(MODAL, /heading="Review and launch"/); // Phase 8: Modal title → s-modal heading
  assert.match(MODAL, /\{readiness\.label\}/);
  assert.match(MODAL, /\{readiness\.explanation\}/);
  assert.match(MODAL, /\{review\.blockers\.length\} blocking/);
  const blockers = MODAL.indexOf('title="Blocking — fix before launch"');
  const warnings = MODAL.indexOf('title="Warnings — these do not stop the launch"');
  const created = MODAL.indexOf("What will be created");
  assert.ok(blockers > 0 && warnings > blockers && created > warnings);
  // Every section a merchant must see before launch.
  for (const section of ["adState.sections.map", "Ad images", "Policy & review", "Shapes"]) {
    assert.ok(MODAL.includes(section), section);
  }
});

test("EVERY FINDING OFFERS ITS FIX, and following it closes the dialog", () => {
  // Phase 8: no workspace id in URLs (S3), so the lib's unused workspace argument is "";
  // the Fix link is an `s-button href` whose own onClick closes the dialog.
  assert.match(MODAL, /launchFixTarget\(finding\.area, "", metaPipelineId\)/);
  assert.match(MODAL, /<s-button href=\{fix\.href\} onClick=\{onNavigate\}>/);
  assert.match(MODAL, /onNavigate=\{onClose\}/);
});

test("THE LAUNCH BUTTON reads the one readiness answer, and validation needs a clean slate", () => {
  assert.match(MODAL, /Launch campaign/);
  assert.match(MODAL, /disabled=\{!readiness\.canLaunch \|\| launching\}/);
  // No point asking Meta to validate what AutoAds AI already knows it would refuse —
  // except a blocker Meta itself raised, which is re-checked by validating again.
  assert.match(MODAL, /review\.blockers\.some\(\(finding\) => finding\.area !== "meta" && !finding\.fromMeta\)/);
  // The modal holds no rule of its own.
  assert.doesNotMatch(MODAL, /launchReviewGate|launchRequirements|validateAdSetPlan|useState/);
});

test("NO GENERIC FILLER — every value is the pipeline's own", () => {
  for (const text of [MODAL, SCREEN]) {
    assert.doesNotMatch(text, /not ready to send|Not ready yet/);
  }
  // The page builds the sections from stored rows, the same model Review renders.
  assert.match(PAGE, /buildAdState\(\{/);
  assert.match(PAGE, /campaignName: pipeline\.name/);
  assert.match(PAGE, /budget: formatMicros\(pipeline\.budgetDailyMicros/);
  assert.match(PAGE, /imageWarnings: images\.scopes\.flatMap/);
  assert.match(PAGE, /summariseReview\(\{/);
});

test("PREVIEW STAYS INTEGRATED — the mockup is on the page, the review is its last step", () => {
  assert.ok(SCREEN.indexOf("VerticalMockup preview=") < SCREEN.indexOf("<MetaLaunchReviewModal"));
  // The page's final button is "Launch campaign" — and it OPENS THE REVIEW.
  assert.match(SCREEN, /\{launched \? "View what was launched" : "Launch campaign"\}/);
  assert.match(SCREEN, /<s-button variant="primary" icon="rocket" onClick=\{\(\) => setReviewing\(true\)\}>/); // Phase 8: Button → s-button
  // And the preview is in the final modal, not only on the page.
  assert.match(SCREEN, /preview=\{\s*active\.vertical \?/);
  assert.match(MODAL, /\{preview\}/);
  // The transport is unchanged: the same GET check and the same POST.
  assert.match(SCREEN, /\/meta-pipelines\/\$\{metaPipelineId\}\/launch/);
  assert.match(SCREEN, /method: "POST"/);
});

test("THE MODAL SHOWS THE META ACCOUNT, in the connection's own words", () => {
  assert.match(MODAL, /<Section title="Meta account">/);
  assert.match(MODAL, /\{connection\.headline\}/);
  assert.match(MODAL, /\{connection\.detail\}/);
  assert.match(MODAL, /connection\.usable \? "Connected" : "Needs attention"/);
  // Built on the server from the SAME state view the readiness gate reads,
  // through the allow-list projection — so no credential field reaches the client.
  assert.match(PAGE, /describeMetaConnection\(publicConnection\)/);
  assert.match(PAGE, /toPublicMetaConnection\(connection\)/);
  assert.match(PAGE, /usable: view\.campaigns\.available/);
  assert.doesNotMatch(PAGE, /accessTokenEnc|appSecret/);
});

test("THE MODAL'S ORDER: verdict → blockers → warnings → preview → what is created → account", () => {
  const order = [
    "{readiness.label}",
    'title="Blocking — fix before launch"',
    'title="Warnings — these do not stop the launch"',
    "{preview}",
    "What will be created",
    "adState.sections.map",
    "Policy & review",
    '<Section title="Meta account">',
  ].map((marker) => MODAL.indexOf(marker));
  order.forEach((at, i) => assert.ok(at > 0, `marker ${i} missing`));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test("the campaign screen has NO launch of its own — one door, one gate", () => {
  const build = source("components/campaigns/MetaBuildWorkspace.tsx");
  assert.doesNotMatch(build, /fetch\(|method: "POST"|<Modal/);
  assert.match(build, /\/preview`/);
});
