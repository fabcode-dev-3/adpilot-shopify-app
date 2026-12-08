import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// THE SAFETY PROPERTIES OF A META LAUNCH THAT ONLY A SOURCE SCAN CAN ASSERT.
//
// `launch.test.ts` drives the whole four-step flow through injectable ports and
// covers behaviour. What it CANNOT cover is the shape of the code itself:
// whether the launch path builds a Graph request of its own, whether it logs,
// whether the real (non-injected) wiring still points at the metered transport,
// and whether the routes that reach it authorize. Those are structural claims,
// and a static scan is the honest tool for them — the same technique, and the
// same reason, as `lib/google-ads/launch-safety.test.ts` and the credential
// boundary tests.
//
// COMMENTS ARE STRIPPED FIRST. Step 3 shipped a scanner that matched a file's
// own explanation of what it must not do, and Step 4 hit the same thing in a
// string. Both lessons are applied here.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

function source(rel: string): string {
  return stripComments(readFileSync(join(REPO_ROOT, rel), "utf8"));
}

const LAUNCH = source("lib/meta-ads/launch.ts");
const PLAN = source("lib/meta-ads/campaign-plan.ts");
const HANDLER = source("lib/queue/handlers/meta-campaign-launch.ts");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(REPO_ROOT, dir))) {
    const rel = `${dir}/${entry}`;
    if (statSync(join(REPO_ROOT, rel)).isDirectory()) out.push(...walk(rel));
    else if (/\.tsx?$/.test(entry)) out.push(rel);
  }
  return out;
}

/** Every Meta pipeline / campaign route, excluding the connection routes. */
// Phase 8: the SaaS `app/api/workspaces/[id]` tree is `app/api` (S3); the filter is unchanged.
const META_CAMPAIGN_ROUTES = walk("app/api").filter(
  (rel) => rel.includes("meta-pipelines") || rel.includes("meta-campaigns"),
);

// ── the order of operations IS the safety model ─────────────────────────────

test("THE RECONCILE HAPPENS BEFORE THE CREATE, INSIDE THE PER-STEP LOOP", () => {
  // Meta has no atomic multi-object create, so a launch can stop between any
  // two steps and partial success is the NORMAL failure mode. The reconcile is
  // the only thing standing between that and a duplicate campaign spending the
  // same merchant's budget — and unlike the Google side it has to run at every
  // step, not once at the start. If it ever moved after the create it would be
  // decoration.
  const reconcile = LAUNCH.indexOf("ports.findObjectByName(");
  const create = LAUNCH.indexOf("const createResult = await ports.createObject(");
  assert.ok(reconcile > 0, "the launch does not reconcile against Meta");
  assert.ok(create > 0, "the launch does not create anything");
  assert.ok(reconcile < create, "the create is issued before the reconcile read");

  // …and both are inside the loop over the plan's steps, which is what makes
  // it per-step rather than once.
  const loop = LAUNCH.indexOf("for (const step of plan.steps)");
  assert.ok(loop > 0 && loop < reconcile, "the reconcile is not inside the step loop");
});

test("A VALIDATE-ONLY CALL PRECEDES EVERY REAL CREATE", () => {
  const validation = LAUNCH.indexOf("const validation = await ports.createObject(");
  const create = LAUNCH.indexOf("const createResult = await ports.createObject(");
  assert.ok(validation > 0, "no validate-only pass");
  assert.ok(validation < create, "the real create is sent before the validation");
  assert.match(LAUNCH.slice(validation, create), /validateOnly: true/);
});

test("THE CHECKPOINT IS WRITTEN BEFORE THE NEXT STEP STARTS", () => {
  // The whole point of a checkpoint: a crash between two Graph calls must not
  // lose the id of what already exists on the merchant's account.
  const checkpoint = LAUNCH.indexOf("campaignRow = await checkpoint({");
  const loopEnd = LAUNCH.indexOf("await ports.advanceStage(");
  assert.ok(checkpoint > 0 && loopEnd > checkpoint);
  // It is the last thing in the loop body, after the id is known.
  assert.ok(LAUNCH.indexOf("ids[step.kind] = metaId") < checkpoint);
});

test("the pipeline is marked `launched` only AFTER the loop completes", () => {
  // A campaign with no ad spends nothing and serves nothing, so calling it
  // launched would be a lie a merchant would act on.
  const loop = LAUNCH.indexOf("for (const step of plan.steps)");
  const advance = LAUNCH.indexOf(
    'ports.advanceStage(request.workspaceId, request.metaPipelineId, "launched")',
  );
  assert.ok(loop > 0 && advance > loop, "the stage advances inside or before the loop");
});

// ── the launch path is not a transport, and it is not a logger ──────────────

test("THE LAUNCH PATH BUILDS NO GRAPH REQUEST OF ITS OWN", () => {
  // Every Graph call goes through `lib/meta-ads/api.ts`, which rate-limits,
  // meters and resolves the credential in that order. A `fetch` here would be
  // an unmetered call on a merchant's token.
  for (const [name, text] of [
    ["launch.ts", LAUNCH],
    ["campaign-plan.ts", PLAN],
    ["meta-campaign-launch.ts", HANDLER],
  ] as const) {
    assert.doesNotMatch(text, /\bfetch\s*\(/, `${name} must not call fetch`);
    assert.doesNotMatch(text, /graph\.facebook\.com/, `${name} must not name the Graph host`);
    assert.doesNotMatch(text, /appsecret_proof/, `${name} must not build an auth proof`);
    assert.doesNotMatch(text, /callMetaGraph/, `${name} must not call the raw transport`);
  }
});

test("THE LAUNCH PATH DECRYPTS NOTHING AND NAMES NO TOKEN FIELD", () => {
  for (const [name, text] of [
    ["launch.ts", LAUNCH],
    ["campaign-plan.ts", PLAN],
    ["meta-campaign-launch.ts", HANDLER],
  ] as const) {
    assert.doesNotMatch(text, /decryptCredential|unwrapCredential/, `${name} must not decrypt`);
    assert.doesNotMatch(text, /withMetaAccessToken/, `${name} must not hold a token`);
  }
  // The one place the launch touches the credential at all is a PRESENCE check
  // on the envelope field, which is not the same as reading it.
  assert.match(LAUNCH, /connection\.accessTokenEnc/);
  assert.doesNotMatch(LAUNCH, /accessTokenEnc\.(ct|iv|tag|keyVersion)/);
});

test("the launch path logs NOTHING — not a plan, not a payload, not an error", () => {
  for (const [name, text] of [
    ["launch.ts", LAUNCH],
    ["campaign-plan.ts", PLAN],
    ["meta-campaign-launch.ts", HANDLER],
  ] as const) {
    assert.doesNotMatch(text, /console\.(log|info|warn|error|debug)/, `${name} must not log`);
  }
});

test("a failed step records the CLASSIFIED code, never a provider message", () => {
  // `failure.classified.code` is a closed set; `failure.message` is OUR
  // sentence. Neither is Meta's payload, and no payload survives the transport.
  assert.match(LAUNCH, /errorCode: failure\.classified\.code/);
  assert.match(LAUNCH, /markLaunchFailed\([\s\S]{0,120}failure\.classified\.code/);
  assert.doesNotMatch(LAUNCH, /error_user_msg|failure\.payload|JSON\.stringify\(failure/);
});

test("EVERY EXIT PATH RECORDS SOMETHING — a confirmed id or a stated failure", () => {
  // A launch that returned without writing anything would leave a merchant's
  // account changed with no record of it here.
  const failStep = LAUNCH.slice(LAUNCH.indexOf("async function failStep"));
  assert.match(failStep, /ports\.recordChange\(/, "a failed step must be change-logged");
  assert.match(failStep, /ports\.markLaunchFailed\(/, "a failed step must mark the pipeline");
  assert.match(failStep, /outcome: "failed"/, "a failed attempt must be distinguishable");
});

// ── D1, at the source level ────────────────────────────────────────────────

test("D1: NOTHING IN THE LAUNCH PATH CAN ACTIVATE OR PAUSE A LIVE OBJECT", () => {
  // No auto-pause and no auto-activate, either platform. The status-setting
  // transport function exists for an explicit user-initiated action and must
  // not be reachable from a launch, a handler or a plan.
  for (const [name, text] of [
    ["launch.ts", LAUNCH],
    ["campaign-plan.ts", PLAN],
    ["meta-campaign-launch.ts", HANDLER],
  ] as const) {
    assert.doesNotMatch(text, /setMetaObjectStatus/, `${name} must not change a status at Meta`);
    assert.doesNotMatch(
      text,
      /setMetaCampaignLocalStatus/,
      `${name} must not write a local status`,
    );
    assert.doesNotMatch(text, /"ACTIVE"/, `${name} must not name ACTIVE`);
  }
});

test("THE PLAN CREATES EVERY OBJECT PAUSED — asserted at the source too", () => {
  // The behavioural test asserts the built plan; this asserts nobody can make
  // the literal configurable without noticing.
  const statuses = PLAN.match(/status: "[A-Z_]+"/g) ?? [];
  assert.ok(statuses.length >= 3, "the plan should set a status on campaign, ad set and ad");
  for (const status of statuses) {
    assert.equal(status, 'status: "PAUSED"');
  }
});

test("no automatic caller anywhere enqueues a Meta launch", () => {
  // A cron or an optimizer enqueueing a launch would spend a merchant's money
  // without them asking. The only enqueue site is the launch ROUTE.
  const enqueuers = [...walk("lib/queue"), ...walk("app/api/cron")]
    .filter((rel) => !rel.endsWith(".test.ts"))
    .filter((rel) => source(rel).includes('"meta_campaign.launch"'));

  for (const rel of enqueuers) {
    assert.doesNotMatch(
      source(rel),
      /enqueueWorkspaceJob\(\s*"meta_campaign\.launch"/,
      `${rel} must not enqueue a Meta launch`,
    );
  }
});

// ── the routes ─────────────────────────────────────────────────────────────

test("EVERY Meta pipeline/campaign route resolves through assertWorkspaceAccess", () => {
  assert.ok(META_CAMPAIGN_ROUTES.length >= 4, "the Step-6c routes were not found");
  for (const rel of META_CAMPAIGN_ROUTES) {
    const text = source(rel);
    // Phase 8: `assertWorkspaceAccess(userId, id)` is reached through `requireWorkspace(request)` (S3).
    assert.match(text, /requireWorkspace\(request\)/, `${rel} does not authorize`);
    // And it never trusts an id from the request body for the tenant.
    assert.doesNotMatch(text, /ownerId:\s*session/, `${rel} writes an inline owner predicate`);
  }
});

test("every Meta campaign route AUTH-CHECKS FIRST, before reading anything", () => {
  for (const rel of META_CAMPAIGN_ROUTES) {
    const text = source(rel);
    // Phase 8: the session + access check is `await requireWorkspace(request)` (S3), and its
    // refusal (`if (auth instanceof Response) return`) must come before any read.
    const auth = text.indexOf("await requireWorkspace(request)");
    const access = text.indexOf("if (auth instanceof Response) return");
    const repoRead = text.search(/await (list|find)Meta/);
    assert.ok(auth > 0, `${rel} does not resolve a session`);
    assert.ok(auth < access, `${rel} authorizes before it knows who is asking`);
    if (repoRead > 0) {
      assert.ok(access < repoRead, `${rel} reads workspace data before authorizing`);
    }
  }
});

test("THE LAUNCH ROUTE ENQUEUES AND NEVER LAUNCHES INLINE", () => {
  // Running it inline would lose the atomic claim that stops a double-clicked
  // Launch from creating two campaigns.
  const rel = "app/api/meta-pipelines/[metaPipelineId]/launch/route.ts"; // Phase 8: re-pointed (S3)
  const text = source(rel);
  assert.match(text, /enqueueWorkspaceJob\(\s*"meta_campaign\.launch"/);
  assert.doesNotMatch(text, /launchMetaCampaign\(/, "the route must not launch inline");
  // The idempotency key is the pipeline id, not a timestamp.
  assert.match(text, /jobKey: metaPipelineId/);
  assert.doesNotMatch(text, /jobKey: [^,]*Date/);
  // A queue that is not configured is a stated 503, not a silent inline run.
  assert.match(text, /isQueueConfigured\(\)/);
});

test("the launch route's GET check creates nothing", () => {
  const rel = "app/api/meta-pipelines/[metaPipelineId]/launch/route.ts"; // Phase 8: re-pointed (S3)
  const text = source(rel);
  const get = text.slice(text.indexOf("export async function GET"), text.indexOf("export async function POST"));
  assert.match(get, /checkMetaLaunch\(/);
  assert.doesNotMatch(get, /enqueueWorkspaceJob|advanceMetaPipelineStage/);
});

test("the launch route refuses a COMPLETE launch but allows a PARTIAL one to resume", () => {
  // `MetaCampaign` existing does NOT mean the ad does. Treating a partial
  // launch as complete would strand a merchant with a campaign that can never
  // serve — so the refusal is gated on the AD, at both handlers.
  const rel = "app/api/meta-pipelines/[metaPipelineId]/launch/route.ts"; // Phase 8: re-pointed (S3)
  const text = source(rel);
  const refusals = text.match(/findMetaAdForCampaign\(/g) ?? [];
  assert.equal(refusals.length, 2, "both GET and POST must ask the two-part question");
});

test("the Meta campaign list route makes NO Graph call and says status is not live", () => {
  const text = source("app/api/meta-campaigns/route.ts"); // Phase 8: re-pointed (S3)
  assert.doesNotMatch(text, /callMetaGraph|listAdAccounts|readAdAccount|createMetaObject/);
  assert.match(text, /statusNote/);
  assert.match(text, /not a live read/);
});

test("the pipeline-create route enforces the SAME gates the picker renders", () => {
  // The UI renders whatever the pure availability function returned; a route
  // that re-decided the rule could disagree with the sentence a merchant read.
  const text = source("app/api/meta-pipelines/route.ts"); // Phase 8: re-pointed (S3)
  assert.match(text, /describeMetaConnection\(/);
  // SELECTION gate: the same function the picker's options are built from.
  assert.match(text, /metaObjectiveSelectable\(/);
  assert.match(text, /view\.campaigns\.reason/, "the refusal must reuse the rendered sentence");
  // LAUNCH gate: Sales being selectable must never make it launchable without
  // a Pixel — the launch plan keeps the promoted-object gate (D47).
  const plan = source("lib/meta-ads/campaign-plan.ts");
  assert.match(plan, /metaObjectiveAvailability\(input\.objective, \{ pixelId: input\.pixelId \?\? null \}\)/);
});

test("the status scanner is proven hostile — it catches a deliberately bad sample", () => {
  // A negative assertion that can never fail is a test that means nothing. The
  // same technique the Step-3 boundary test adopted after two of its scanners
  // turned out to be wrong in opposite directions.
  const bad = stripComments(`
    // status: "PAUSED" — a comment must not save it
    const step = { params: { name: "x", status: "ACTIVE" } };
  `);
  const statuses = bad.match(/status: "[A-Z_]+"/g) ?? [];
  assert.deepEqual(statuses, ['status: "ACTIVE"'], "the scanner must see through comments");
  assert.notEqual(statuses[0], 'status: "PAUSED"');
});
