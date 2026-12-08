import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// THE SAFETY PROPERTIES OF A RELAUNCH.
//
// A relaunch is the one action in this product that creates a campaign on an
// account that ALREADY has a record of one, so the failure it must not have is
// specific and expensive: a second live campaign spending the same budget while
// the interface shows one. Everything below is a source-level assertion about
// the order and the shape of that path, for the same reason `launch-safety.ts`
// uses the technique — the function reaches five repositories and a metered
// transport, and neither a Google credential nor a live account exists here.
//
// The scanners strip comments first. Step 3 and Step 4 both recorded a scanner
// matching a file's own EXPLANATION of the thing it forbids, and this file
// explains a great deal.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

function source(rel: string): string {
  return stripComments(readFileSync(join(REPO_ROOT, rel), "utf8"));
}

const LAUNCH = source("lib/google-ads/launch.ts");
const ROUTE = source("app/api/pipelines/[pipelineId]/relaunch/route.ts"); // Phase 7: re-pointed (S3)
const HANDLER = source("lib/queue/handlers/campaign-launch.ts");
const MODAL = source("components/campaigns/RelaunchReviewModal.tsx");
const CONTROL = source("components/campaigns/RelaunchControl.tsx");
const AD_COPY_PAGE = source("app/app/pipelines/[pipelineId]/ad-copy/page.tsx"); // Phase 7: re-pointed to the ported page

/** The body of `relaunchCampaign`, so the order below is ITS order. */
function relaunchBody(): string {
  const start = LAUNCH.indexOf("export async function relaunchCampaign");
  assert.ok(start >= 0, "relaunchCampaign not found");
  const end = LAUNCH.indexOf("\nasync function sendPlan", start);
  assert.ok(end > start, "could not bound relaunchCampaign");
  return LAUNCH.slice(start, end);
}

// ── the double-spend guard ──────────────────────────────────────────────────

test("THE PRESENCE READ HAPPENS BEFORE ANYTHING IS CREATED", () => {
  // The whole safety argument. Relaunching a campaign that is still live is a
  // second campaign on the same budget, and the only thing standing in the way
  // is asking Google first.
  const body = relaunchBody();
  const presence = body.indexOf("readCampaignPresence");
  const adopt = body.indexOf("adoptExistingCampaign");
  const send = body.indexOf("sendPlan");

  assert.ok(presence >= 0, "the relaunch never asks Google whether the campaign is gone");
  assert.ok(send > presence, "the mutate must not precede the presence read");
  assert.ok(adopt > presence, "the reconcile must not precede the presence read");
});

test("IT PROCEEDS ONLY ON `canRelaunch`, and an unreadable account refuses", () => {
  const body = relaunchBody();
  assert.match(body, /!presence\.verified/, "an unverified read must be refused");
  assert.match(body, /!presence\.canRelaunch/, "only canRelaunch may proceed");
  assert.match(body, /presence_unknown/);
  assert.match(body, /still_live/);
});

test("the route re-reads Google too — the two checks are separated by a queue", () => {
  assert.match(ROUTE, /readCampaignPresence/);
  assert.match(ROUTE, /canRelaunch/);
});

test("A RELAUNCH NEVER INSERTS A SECOND CAMPAIGN ROW", () => {
  // `campaigns {workspaceId, pipelineId}` is unique, so an insert would throw —
  // but the design that respects it is the point: the row MOVES.
  const body = relaunchBody();
  assert.doesNotMatch(body, /recordLaunch\s*\(/);
  assert.match(LAUNCH, /recordRelaunch\s*\(/);
});

test("the recorded id is moved only with the id it EXPECTS to replace", () => {
  assert.match(LAUNCH, /expectedGoogleCampaignId:\s*replacing\.googleCampaignId/);
});

// ── a failure leaves the build exactly where it was ─────────────────────────

test("A FAILED RELAUNCH DOES NOT DRAG THE STAGE BACKWARDS", () => {
  // `markPipelineLaunchFailed` writes `stage: "launch_failed"`, which for a
  // build that HAS launched would make every screen read it as never having
  // launched at all — "never advance a pipeline backwards", broken by the error
  // path. The relaunch records the code and leaves the stage alone.
  const body = relaunchBody();
  assert.doesNotMatch(body, /markPipelineLaunchFailed/);
  assert.match(body, /recordPipelineError/);

  // And the shared send path branches the same way rather than only this one.
  assert.match(LAUNCH, /if \(replacing\) \{\s*await recordPipelineError/);
});

test("nothing on the relaunch path claims a campaign was restored", () => {
  // Google treats REMOVED as terminal. A "resume", "restore" or "undelete" here
  // would be a call that does not exist wearing a word a merchant believes.
  for (const [name, text] of [
    ["launch.ts", relaunchBody()],
    ["the route", ROUTE],
    ["the modal", MODAL],
  ] as const) {
    assert.doesNotMatch(text, /\b(undelete|restoreCampaign|unremove)\b/i, name);
  }
  assert.match(MODAL, /not restored|cannot be undone|cannot be restored/i);
});

// ── today's approved state, not a frozen payload ────────────────────────────

test("THE RELAUNCH ASSEMBLES ITS OWN PLAN — it replays nothing", () => {
  // The requirement that an unapproved sitelink is not sent and a newly
  // approved one is: both fall out of assembling from current state, and
  // neither is a decision this code has to remember to make.
  const body = relaunchBody();
  assert.match(body, /assembleLaunchPlan/);
  // Nothing is read off the stored Campaign row except the id being replaced
  // and how many times this build has been relaunched.
  assert.doesNotMatch(body, /existing\.(headlines|descriptions|assets|budgetDailyMicros)/);
});

test("the route builds no payload and sends nothing to Google on the GET", () => {
  const get = ROUTE.slice(ROUTE.indexOf("export async function GET"), ROUTE.indexOf("export async function POST"));
  assert.doesNotMatch(get, /mutateGoogleAds|searchGoogleAds|readCampaignPresence/);
});

// ── the duplicate-submit guard ──────────────────────────────────────────────

test("THE JOB KEY CARRIES THE ID BEING REPLACED", () => {
  // Two properties at once: a double-clicked Confirm is one job (same key), and
  // a LATER relaunch of a different campaign is a different job rather than
  // colliding with the first one's spent `JobRun` row and silently doing
  // nothing.
  assert.match(ROUTE, /jobKey: `\$\{pipelineId\}\.relaunch\.\$\{campaign\.googleCampaignId\}`/);
});

test("the control refuses to submit twice from the browser as well", () => {
  assert.match(CONTROL, /if \(submitting \|\| replacing\) return;/);
});

test("SUBMITTED IS NOT RELAUNCHED — success needs the recorded id to have CHANGED", () => {
  assert.match(CONTROL, /googleCampaignId !== replacing/);
  // Never from the POST's own 202.
  assert.doesNotMatch(CONTROL, /setCreatedId\(body\?\.replacing/);
});

// ── the worker's translation ────────────────────────────────────────────────

test("a still-live or unreadable campaign is TERMINAL, never retried", () => {
  // A retry cannot make Google change its answer, and if it somehow did, the
  // retry would be the thing creating the second campaign.
  const block = HANDLER.slice(HANDLER.indexOf('case "not_launched"'));
  assert.match(block.slice(0, 400), /"still_live"/);
  assert.match(block.slice(0, 400), /"presence_unknown"/);
  assert.match(block.slice(0, 600), /not_authorized/);
});

test("the relaunch path is chosen by the FLAG, not by a campaign row existing", () => {
  assert.match(HANDLER, /relaunchOfGoogleCampaignId/);
  assert.match(HANDLER, /relaunching \? await relaunchCampaign/);
});

// ── the build stays reachable after a deletion ──────────────────────────────

test("AD COPY IS EDITABLE AGAIN ONCE THE CAMPAIGN IS DELETED", () => {
  // A relaunch sends what is approved at that moment, so a merchant who cannot
  // approve a sitelink here cannot get it onto the new campaign at all.
  assert.match(AD_COPY_PAGE, /localStatus === "removed"/);
  assert.match(AD_COPY_PAGE, /const locked = launched && !deleted/);
  assert.doesNotMatch(AD_COPY_PAGE, /locked=\{launched\}/);
});

// ── the modal decides nothing ───────────────────────────────────────────────

test("the modal renders the server's state and re-derives no gate of its own", () => {
  assert.doesNotMatch(MODAL, /readCampaignPresence|canRelaunch|reviewLaunch/);
  // The one thing it computes is the in-flight guard.
  assert.match(MODAL, /state === "deleted" && !submitting && !loading/);
});

test("it reuses the launch review's finding renderer rather than a second one", () => {
  assert.match(MODAL, /import \{ FindingGroups \} from "\.\/LaunchReviewModal"/);
});

test("it offers a way to the screen that clears an approval, not just a warning", () => {
  assert.match(MODAL, /Review ad copy/);
  assert.match(MODAL, /\/ad-copy/);
});

test("nothing in the relaunch UI names a credential, a host or an API version", () => {
  for (const [name, text] of [
    ["the modal", MODAL],
    ["the control", CONTROL],
  ] as const) {
    assert.doesNotMatch(text, /googleapis\.com|developer[-_ ]?token|refreshToken|client_secret/i, name);
    assert.doesNotMatch(text, /process\.env/, name);
  }
});
