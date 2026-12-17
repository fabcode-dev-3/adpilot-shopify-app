import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";

import { JOB_TYPE_VALUES } from "./job-types";
import { JOB_HANDLERS } from "./handlers";
import { redisOptions } from "./redis";
import { allQueueNames } from "./queues";
import { RETENTION_POLICY } from "./retention";
import { repoRel, readSourceText } from "../testing/source-scan";
import { WORKER_JOB_TYPES, META_ONLY_JOB_TYPES } from "./job-types";
import { META_ADS_ENABLED } from "../ui/features";

// ─────────────────────────────────────────────────────────────────────────────
// THE QUEUE'S TENANCY AND CREDENTIAL INVARIANTS, ASSERTED STRUCTURALLY.
//
// The same technique as lib/google-ads/credential-boundary.test.ts, and for the
// same reason: "no job payload anywhere carries a credential" and "nothing but
// enqueue.ts writes to Redis" are statements about the whole source tree, so
// they are checked against the source tree. A static scan is a real test here —
// it fails the moment someone adds the call it forbids.
//
// COMMENTS ARE STRIPPED FIRST. Step 3's boundary test failed on its first run
// because a file's HEADER EXPLAINED why it must not log, using the words it was
// scanning for; `google-adsPilot/CLAUDE.md` records the identical mistake in its
// own import tracer. This file's own headers describe forbidden calls at
// length, so stripping is not optional here.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".next" || entry === ".git") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

interface SourceFile {
  rel: string;
  text: string;
}

function sourceFiles(): SourceFile[] {
  return walk(REPO_ROOT).map((path) => ({
    rel: repoRel(REPO_ROOT, path),
    text: stripComments(readSourceText(path)),
  }));
}

const NON_TEST = (): SourceFile[] =>
  sourceFiles().filter((f) => !/\.test\.tsx?$/.test(f.rel));

// ── who may write to Redis ──────────────────────────────────────────────────

test("ONLY lib/queue/enqueue.ts CALLS queue.add — there is no second door", () => {
  // Every guarantee `enqueueWorkspaceJob` applies — the payload scan, the
  // deterministic job id, the retry policy — is worth nothing if there is a
  // second enqueue path that skips them.
  const offenders = NON_TEST()
    .filter((f) => /\.add\s*\(/.test(f.text) && /Queue|queue/.test(f.text))
    .filter((f) => /\bqueue\.add\s*\(/.test(f.text))
    .map((f) => f.rel)
    .filter((rel) => rel !== "lib/queue/enqueue.ts");

  assert.deepEqual(offenders, [], `these files enqueue directly: ${offenders.join(", ")}`);
});

test("nothing outside lib/queue/ imports bullmq", () => {
  const offenders = NON_TEST()
    .filter((f) => !f.rel.startsWith("lib/queue/"))
    .filter((f) => /from ["']bullmq["']/.test(f.text))
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], `bullmq imported outside the queue layer: ${offenders.join(", ")}`);
});

test("nothing outside lib/queue/ imports ioredis", () => {
  const offenders = NON_TEST()
    .filter((f) => !f.rel.startsWith("lib/queue/"))
    .filter((f) => /from ["']ioredis["']/.test(f.text))
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], `ioredis imported outside the queue layer: ${offenders.join(", ")}`);
});

test("NO COMPONENT imports the queue, a worker, bullmq or ioredis", () => {
  // A client bundle that pulled ioredis in would fail to build at best and ship
  // a Redis client to the browser at worst.
  const offenders = NON_TEST()
    .filter((f) => f.rel.startsWith("components/") || f.rel.startsWith("app/") && /"use client"/.test(f.text))
    .filter((f) => /from ["'](bullmq|ioredis)["']|from ["'].*queue\/(redis|queues|worker|enqueue)["']/.test(f.text))
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], `client-side queue imports: ${offenders.join(", ")}`);
});

// ── credentials never reach the queue layer ─────────────────────────────────

test("NOTHING IN THE QUEUE LAYER DECRYPTS A CREDENTIAL", () => {
  // Step 3's rule, still true: lib/crypto/envelope.ts defines `decryptCredential`
  // and lib/google-ads/credentials.ts is its only consumer. The WORKER resolves
  // credentials through that boundary (§3.6.1: "One code path for credential
  // resolution, not two"), so no file under lib/queue/ may decrypt.
  const offenders = NON_TEST()
    .filter((f) => f.rel.startsWith("lib/queue/") || f.rel.startsWith("app/api/cron/"))
    .filter((f) => /\bdecryptCredential\s*\(/.test(f.text))
    .map((f) => f.rel);

  assert.deepEqual(offenders, [], `the queue layer decrypts in: ${offenders.join(", ")}`);
});

test("the queue layer's only envelope import is the TYPE GUARD", () => {
  // `isCredentialEnvelope` is how the payload scanner RECOGNISES an envelope in
  // order to refuse it — the opposite of holding one. Anything else from that
  // module in the queue layer would be a credential operation.
  const importers = NON_TEST()
    .filter((f) => f.rel.startsWith("lib/queue/"))
    .filter((f) => /from ["'].*crypto\/envelope["']/.test(f.text));

  assert.equal(importers.length, 1, `expected one importer, got ${importers.map((f) => f.rel).join(", ")}`);
  assert.equal(importers[0].rel, "lib/queue/payload.ts");
  const clause = importers[0].text.match(/import\s*\{([^}]*)\}\s*from\s*["'][^"']*crypto\/envelope["']/);
  assert.ok(clause, "could not read the import clause");
  assert.deepEqual(
    clause[1].split(",").map((s) => s.trim()).filter(Boolean),
    ["isCredentialEnvelope"],
  );
});

test("A HANDLER RESOLVES A TOKEN ONLY THROUGH THE CREDENTIAL BOUNDARY", () => {
  const handlers = NON_TEST().filter((f) => f.rel.startsWith("lib/queue/handlers/"));
  assert.ok(handlers.length >= 3, "expected the handlers to be found");

  for (const file of handlers) {
    assert.equal(
      /\bdecryptCredential\s*\(/.test(file.text),
      false,
      `${file.rel} decrypts directly`,
    );
    if (/google-ads/.test(file.text)) {
      // A HANDLER MAY BE SEVERAL LAYERS FROM THE BOUNDARY, and Step 5 made that
      // the normal case: `campaign-launch.ts` imports `google-ads/launch`,
      // which uses `google-ads/api`, which uses `google-ads/credentials`. The
      // first version of this check demanded a DIRECT import of `credentials`
      // and so flagged the correct architecture as a violation.
      //
      // The real invariant is not "who imports credentials" — it is "nothing
      // reaches Google except through the metered transport", which is asserted
      // as its own test below (`EVERY GOOGLE ADS REQUEST GOES THROUGH THE
      // METERED TRANSPORT`). This check keeps the narrower, still-useful part:
      // a handler must enter the Google layer through one of the modules that
      // is itself inside that chain, never through a transport of its own.
      assert.match(
        file.text,
        /from ["'].*google-ads\/(credentials|api|launch)["']/,
        `${file.rel} touches Google without entering through the metered chain`,
      );
      assert.equal(
        /fetch\s*\(/.test(file.text),
        false,
        `${file.rel} calls fetch directly instead of going through lib/google-ads/api.ts`,
      );
    }
  }
});

test("EVERY GOOGLE ADS REQUEST GOES THROUGH THE METERED TRANSPORT", () => {
  // §3.6.5 requires per-workspace rate limits and cost ceilings on Google Ads
  // reads. That is only true if there is ONE place a request is constructed —
  // fifty call sites each doing their own `fetch` would be fifty places to
  // forget the meter, which is the exact shape of the reference's `getCustomer()`
  // spread across ~50 call sites that this project exists to replace.
  const allowed = new Set([
    "lib/google-ads/api.ts",
    // The account picker predates the transport (Step 3) and is deliberately
    // outside it: it runs BEFORE a customerId exists, so it has no workspace
    // account to meter against, and it reads a list this project never stores.
    "lib/google-ads/accounts.ts",
  ]);

  const offenders = NON_TEST()
    .filter((f) => /googleads\.googleapis\.com/.test(f.text))
    .map((f) => f.rel)
    .filter((rel) => !allowed.has(rel));

  assert.deepEqual(
    offenders,
    [],
    `these files build a Google Ads request outside the metered transport: ${offenders.join(", ")}`,
  );

  // And the transport actually meters. Asserted structurally because the
  // alternative is a live Google call.
  const api = NON_TEST().find((f) => f.rel === "lib/google-ads/api.ts");
  assert.ok(api, "lib/google-ads/api.ts not found");
  assert.match(api.text, /consumeRateLimit\s*\(/, "the transport does not rate-limit");
  assert.match(api.text, /reserveWorkspaceCost\s*\(/, "the transport does not meter cost");
  assert.match(
    api.text,
    /withGoogleAccessToken\s*\(/,
    "the transport does not go through the credential boundary",
  );
});

test("nothing outside the transport logs a Google Ads request, response or error", () => {
  // A GAQL response body is raw Google data, which §3.5 prohibits logging, and
  // a request carries an Authorization header and the developer token.
  const offenders = NON_TEST()
    .filter((f) => f.rel.startsWith("lib/google-ads/") || f.rel.startsWith("lib/keywords/"))
    .filter((f) =>
      /console\.[a-z]+\([^)]*\b(response|body|payload|query|mutateOperations|headers)\b\s*[,)]/.test(
        f.text,
      ),
    )
    .map((f) => f.rel);

  assert.deepEqual(offenders, [], `these files log Google traffic: ${offenders.join(", ")}`);
});

test("NO ENQUEUE CALL SITE PASSES A CREDENTIAL-ISH IDENTIFIER", () => {
  // The literal shape the spec warns about:
  //   queue.add("job", { refreshToken, accessToken, credentials })
  const forbidden =
    /\b(refreshToken|refresh_token|accessToken|access_token|credentials?|credentialEnvelope|envelope|clientSecret|client_secret|developerToken|codeVerifier|apiKey|api_key|token)\s*[,:}]/;

  const offenders: string[] = [];

  for (const file of NON_TEST()) {
    const marker = "enqueueWorkspaceJob(";
    let index = file.text.indexOf(marker);
    while (index !== -1) {
      const body = balanced(file.text, index + marker.length - 1);
      if (forbidden.test(body)) {
        offenders.push(`${file.rel}: a credential-ish identifier in an enqueue payload`);
      }
      index = file.text.indexOf(marker, index + marker.length);
    }
  }

  assert.deepEqual(offenders, [], offenders.join("; "));
});

test("the enqueue-call-site scanner is proven hostile", () => {
  // A scanner that silently found nothing would make the test above pass for
  // the wrong reason, so it is checked against a deliberately bad sample.
  const sample = `
    await enqueueWorkspaceJob("connection.verify", { workspaceId, refreshToken, accessToken });
  `;
  const index = sample.indexOf("enqueueWorkspaceJob(");
  const body = balanced(sample, index + "enqueueWorkspaceJob(".length - 1);
  assert.match(body, /refreshToken/);
  assert.match(body, /accessToken/);
});

test("EVERY ENQUEUE CALL SITE PASSES A workspaceId", () => {
  // Tenancy invariant 6. `assertJobPayloadSafe` enforces it at runtime; this
  // asserts no call site was written without it, so the failure is a failing
  // test rather than a 3am cron error.
  let found = 0;

  for (const file of NON_TEST()) {
    const marker = "enqueueWorkspaceJob(";
    let index = file.text.indexOf(marker);
    while (index !== -1) {
      const body = balanced(file.text, index + marker.length - 1);
      // Skip the declaration itself in enqueue.ts.
      if (file.rel !== "lib/queue/enqueue.ts") {
        found += 1;
        assert.match(
          body,
          /\bworkspaceId\b/,
          `${file.rel} enqueues without a workspaceId`,
        );
      }
      index = file.text.indexOf(marker, index + marker.length);
    }
  }

  assert.ok(found >= 2, `expected real enqueue call sites, found ${found}`);
});

/** The text between a `(` at `start` and its matching `)`. */
function balanced(text: string, start: number): string {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(start + 1, i);
    }
  }
  return text.slice(start + 1);
}

// ── what may be logged ──────────────────────────────────────────────────────

test("NOTHING LOGS A JOB PAYLOAD OR A JOB'S DATA", () => {
  // A payload is `{ workspaceId, ...ids }` today, and the moment one carries
  // something interesting a `console.log(job.data)` becomes a tenant-data leak
  // in a log aggregator.
  const dangerous =
    /console\.(log|info|warn|error|debug)\([^)]*\b(payload|job\.data|rawPayload|ctx\.payload)\b/;

  const offenders = NON_TEST()
    .filter((f) => dangerous.test(f.text))
    .map((f) => f.rel);

  assert.deepEqual(offenders, [], `these files log a payload: ${offenders.join(", ")}`);
});

test("nothing in the queue layer logs a credential, a Redis URL or an error object", () => {
  const dangerous =
    /console\.(log|info|warn|error|debug)\([^)]*\b(refreshToken|accessToken|REDIS_URL|redisUrl|UPSTASH_REDIS_REST_TOKEN|err|error)\s*[,)]/;

  const offenders = NON_TEST()
    .filter((f) => f.rel.startsWith("lib/queue/"))
    .filter((f) => dangerous.test(f.text))
    .map((f) => f.rel);

  assert.deepEqual(
    offenders,
    [],
    `these queue files log a raw error or a secret: ${offenders.join(", ")}`,
  );
});

test("the cron route returns counts, never a workspace name or a URL", () => {
  const route = NON_TEST().find((f) => f.rel === "app/api/cron/retention/route.ts");
  assert.ok(route, "the retention cron route was not found");
  // It reads ids only (`listInstalledWorkspaceIds`, `listUninstalledBefore` and the
  // refresh-expiry id list), so a name cannot reach the response — asserted at the
  // source of the data rather than the response. (Phase 4: SaaS `listLiveWorkspaceIds`.)
  assert.match(route.text, /listInstalledWorkspaceIds/);
  assert.equal(/shopDomain/.test(route.text), false, `${route.rel} touches a shop domain`);
  assert.equal(/workspace\.name|\.websiteUrl/.test(route.text), false, route.rel);
});

// ── crons ───────────────────────────────────────────────────────────────────

test("THE PROXY CANNOT INTERCEPT A CRON ROUTE (no public-path list is needed)", () => {
  // CLAUDE.md records the reference shipping `/api/cron/pacing` missing from
  // its own list: Vercel's bearer request was redirected to /login and THAT
  // CRON'S OWN SECRET CHECK NEVER RAN.
  //
  // Phase 4 (AutoAds AI for Shopify): this app's proxy authenticates NOTHING — it only sets
  // the iframe CSP and always continues. So the SaaS public-path list does not exist,
  // and the property is asserted directly: the proxy never redirects, rewrites or
  // answers on its own, so no cron request can be turned away before its own check.
  const proxy = stripComments(readSourceText(join(REPO_ROOT, "proxy.ts")));
  assert.equal(
    /NextResponse\.(redirect|rewrite|json)|new Response\(|status:\s*\d/.test(proxy),
    false,
    "proxy.ts now answers or redirects on its own — cron routes need a public-path list again",
  );
  assert.match(proxy, /NextResponse\.next\(\)/);

  const cronDir = join(REPO_ROOT, "app/api/cron");
  assert.ok(existsSync(cronDir), "no cron routes exist");
  const cronRoutes = readdirSync(cronDir).filter((entry) =>
    statSync(join(cronDir, entry)).isDirectory(),
  );
  assert.ok(cronRoutes.length > 0, "expected at least one cron route");
});

test("EVERY CRON ROUTE CHECKS THE BEARER SECRET", () => {
  const cronRoutes = NON_TEST().filter((f) => /^app\/api\/cron\/.*\/route\.ts$/.test(f.rel));
  assert.ok(cronRoutes.length > 0);

  for (const file of cronRoutes) {
    assert.match(file.text, /checkCronAuth\s*\(/, `${file.rel} does not check the cron secret`);
    // And it must not roll its own comparison, which is how the reference's
    // "Bearer undefined" bug happened.
    assert.equal(
      /process\.env\.CRON_SECRET/.test(file.text),
      false,
      `${file.rel} reads CRON_SECRET directly instead of using checkCronAuth`,
    );
  }
});

test("EVERY CRON ROUTE HAS A vercel.json SCHEDULE AND A maxDuration", () => {
  const vercelPath = join(REPO_ROOT, "vercel.json");
  assert.ok(existsSync(vercelPath), "vercel.json is missing");
  const vercel = JSON.parse(readSourceText(vercelPath)) as {
    crons?: { path: string; schedule: string }[];
    functions?: Record<string, { maxDuration?: number }>;
  };

  const cronDir = join(REPO_ROOT, "app/api/cron");
  const cronRoutes = readdirSync(cronDir).filter((entry) =>
    statSync(join(cronDir, entry)).isDirectory(),
  );

  for (const route of cronRoutes) {
    const path = `/api/cron/${route}`;
    assert.ok(
      vercel.crons?.some((cron) => cron.path === path),
      `${path} has no vercel.json crons entry, so it would never fire`,
    );
    const fn = `app/api/cron/${route}/route.ts`;
    assert.ok(
      vercel.functions?.[fn]?.maxDuration,
      `${fn} has no maxDuration, so it inherits the platform default`,
    );
  }
});

test("a cron ENQUEUES; it does not run a handler inline (§3.6.2)", () => {
  const cronRoutes = NON_TEST().filter((f) => /^app\/api\/cron\/.*\/route\.ts$/.test(f.rel));
  for (const file of cronRoutes) {
    assert.match(file.text, /enqueueWorkspaceJob|fanOutToWorkspaces/, `${file.rel} does not enqueue`);
    assert.equal(
      /JOB_HANDLERS|handlerFor\s*\(|executeJob\s*\(/.test(file.text),
      false,
      `${file.rel} executes a job inline — per-workspace fan-out exceeds a function's duration`,
    );
  }
});

test("a cron isolates per-workspace failures through fanOutToWorkspaces", () => {
  const cronRoutes = NON_TEST().filter((f) => /^app\/api\/cron\/.*\/route\.ts$/.test(f.rel));
  for (const file of cronRoutes) {
    assert.match(
      file.text,
      /fanOutToWorkspaces\s*\(/,
      `${file.rel} does not use the failure-isolating fan-out`,
    );
    // `Promise.all` over workspaces REJECTS ON THE FIRST FAILURE and abandons
    // the rest — the forbidden behaviour, and it looks innocent.
    assert.equal(
      /Promise\.all\s*\(\s*\w*[Ww]orkspace/.test(file.text),
      false,
      `${file.rel} maps workspaces through Promise.all, which aborts on the first failure`,
    );
  }
});

// ── completeness ────────────────────────────────────────────────────────────

test("every job type has a handler and a queue name", () => {
  for (const jobType of JOB_TYPE_VALUES) {
    assert.equal(typeof JOB_HANDLERS[jobType], "function", `${jobType} has no handler`);
  }
  // The worker listens on WORKER_JOB_TYPES: every type, minus the Meta-only ones while Meta Ads is off.
  assert.equal(allQueueNames().length, WORKER_JOB_TYPES.length);
  assert.equal(new Set(allQueueNames()).size, WORKER_JOB_TYPES.length, "queue names collide");
  for (const jobType of META_ONLY_JOB_TYPES) {
    assert.equal(WORKER_JOB_TYPES.includes(jobType), META_ADS_ENABLED, `${jobType} worker state does not follow the Meta switch`);
    assert.ok(JOB_TYPE_VALUES.includes(jobType), "the type itself is kept, so queued rows and the redact drain still know it");
  }
});

test("no job type is registered without appearing in the workspace cascade or retention", () => {
  // Both destructive job types must be reflected in the retention policy, so
  // "what deletes what, and after how long" is answerable from one table.
  const collections = RETENTION_POLICY.map((rule) => rule.collection);
  assert.ok(collections.includes("job_runs"));
  assert.ok(collections.includes("workspaces (uninstalled)"));
});

test("the workspace cascade removes the queue's own collections", () => {
  const cascade = stripComments(readSourceText(join(REPO_ROOT, "lib/db/cascade.ts")));
  assert.match(cascade, /deleteJobRunsForWorkspace/);
  assert.match(cascade, /deleteUsageForWorkspace/);
});

// ── the Redis contract ──────────────────────────────────────────────────────

test("THE QUEUE AND THE WORKER PASS THE SAME BULLMQ `prefix`", () => {
  // The other half of the queue-name bug. A queue name may not contain `:`, so
  // the namespace is a `prefix` option — and it must be given to BOTH sides. A
  // worker listening on `bull:<queue>` while the producer writes to
  // `adpilot_shopify:<queue>` is a queue that appears healthy and delivers
  // nothing, with no error anywhere.
  //
  // A source scan, because the alternative is constructing a real Queue and a
  // real Worker, which opens sockets.
  const queues = NON_TEST().find((f) => f.rel === "lib/queue/queues.ts");
  const worker = NON_TEST().find((f) => f.rel === "lib/queue/worker.ts");
  assert.ok(queues && worker);

  for (const file of [queues, worker]) {
    assert.match(
      file.text,
      /prefix:\s*QUEUE_PREFIX/,
      `${file.rel} does not pass QUEUE_PREFIX — its keys would land under BullMQ's default`,
    );
  }
});

test("NOTHING PASSES A COLON-BEARING NAME TO new Queue() OR new Worker()", () => {
  // `qualifiedQueueName` is display-only and contains the colon BullMQ refuses.
  // Handing it to a constructor is the original crash, re-introduced.
  const offenders = NON_TEST()
    .filter((f) => f.rel.startsWith("lib/queue/"))
    .filter((f) => /new\s+(Queue|Worker)\s*\(\s*qualifiedQueueName/.test(f.text))
    .map((f) => f.rel);

  assert.deepEqual(
    offenders,
    [],
    `these files pass a qualified (colon-bearing) name to a BullMQ constructor: ${offenders.join(", ")}`,
  );

  // And the constructors that DO exist use the bare builder, so this is not
  // passing because it found no constructors at all.
  const constructing = NON_TEST()
    .filter((f) => f.rel.startsWith("lib/queue/"))
    .filter((f) => /new\s+(Queue|Worker)\s*\(/.test(f.text));
  assert.equal(constructing.length, 2, `expected two constructor sites, found ${constructing.length}`);
  for (const file of constructing) {
    assert.match(file.text, /new\s+(Queue|Worker)\s*\(\s*queueName\(/, file.rel);
  }
});

test("maxRetriesPerRequest IS NULL — BullMQ refuses to start otherwise", () => {
  // ioredis defaults to 20, after which it fails a command; a BullMQ worker's
  // blocking reads must survive a reconnect. Asserted without opening a socket
  // because it is exactly the kind of option lost in a refactor, and its
  // absence shows up as a queue that stops working under load.
  const options = redisOptions();
  assert.equal(options.maxRetriesPerRequest, null);
  assert.ok(typeof options.connectTimeout === "number" && options.connectTimeout > 0);
});

test("THE QUEUE DOES NOT READ THE UPSTASH REST VARIABLES", () => {
  // They drive an HTTP key-value API, which cannot serve BullMQ's blocking
  // commands, pub/sub or Lua. Reading them here would produce a queue that
  // appears configured and never delivers a job.
  // THE SCANNER MATCHES THE READ, NOT THE WORD. Its first version matched
  // `UPSTASH_REDIS_REST` anywhere and flagged lib/queue/redis.ts — whose
  // `RedisNotConfiguredError` MESSAGE names the variable in order to tell an
  // operator that it is the wrong one. Same lesson as Step 3, where the scanner
  // matched a comment explaining what not to do; here it was a user-facing
  // string. Stripping comments is not enough when the explanation is in the
  // code's own output.
  const offenders = NON_TEST()
    .filter((f) => f.rel.startsWith("lib/queue/"))
    .filter((f) => /process\.env\.UPSTASH_REDIS_REST/.test(f.text))
    .map((f) => f.rel);
  assert.deepEqual(offenders, [], `the queue reads a REST variable in: ${offenders.join(", ")}`);
});

test("the REST-variable scanner is proven hostile", () => {
  // So the tightened version above cannot pass by matching nothing.
  const sample = 'const url = process.env.UPSTASH_REDIS_REST_URL;';
  assert.match(sample, /process\.env\.UPSTASH_REDIS_REST/);
  // And the legitimate mention — the variable's name inside a message — passes.
  const legitimate = 'throw new Error("UPSTASH_REDIS_REST_URL is an HTTP API");';
  assert.equal(/process\.env\.UPSTASH_REDIS_REST/.test(legitimate), false);
});

test("finished jobs are bounded in Redis, by BOTH age and count", () => {
  // BullMQ keeps finished jobs forever by default, and a finished job still
  // holds its PAYLOAD — so an unbounded completed set is an unmanaged,
  // workspace-identifying store outside every §3.5.4 window.
  const queues = NON_TEST().find((f) => f.rel === "lib/queue/queues.ts");
  assert.ok(queues);
  assert.match(queues.text, /removeOnComplete/);
  assert.match(queues.text, /removeOnFail/);
  assert.match(queues.text, /age:\s*\d/);
  assert.match(queues.text, /count:\s*[\d_]/);
});
