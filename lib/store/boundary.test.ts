import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// THE STORE-KNOWLEDGE BOUNDARIES, ASSERTED WHERE ONLY A SOURCE SCAN CAN.
//
// The behavioural suites cover what the crawl, the niche ladder and the
// knowledge block DO. This covers the shape of the code around them — the claims
// that stay true only as long as nobody adds a second door:
//
//   · every Firecrawl call goes through ONE metered module, and that module
//     provably rate-limits, reserves cost and releases an unsent reservation;
//   · `store_profiles.activeCrawlId` is written in EXACTLY ONE function, which
//     is the whole "a failed recrawl keeps the previous data" guarantee;
//   · there is NO single-crawl delete anywhere — history is append-only;
//   · every store query is workspace-scoped, and only the repository reaches a
//     model;
//   · the crawled URL comes from the WORKSPACE, never from a request body;
//   · every route authorizes first, through the one helper;
//   · nothing logs a provider's response body.
//
// COMMENTS AND STRINGS ARE STRIPPED, and each scan matches a CALL rather than a
// mention — the two lessons Steps 3 and 4 recorded when a scanner matched a
// file's own explanation of what it must not do, once in a comment and once in a
// message string.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

function source(rel: string): string {
  return stripComments(readFileSync(join(REPO_ROOT, rel), "utf8"));
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(REPO_ROOT, dir))) {
    const rel = `${dir}/${entry}`;
    if (statSync(join(REPO_ROOT, rel)).isDirectory()) out.push(...walk(rel));
    else if (/\.tsx?$/.test(entry)) out.push(rel);
  }
  return out;
}

const STORE_MODULES = [...walk("lib/store"), ...walk("lib/crawl")].filter(
  (rel) => !rel.endsWith(".test.ts"),
);

/** Every route under the store surface. */
// Phase 5: ported to /api/store (S3: no workspace segment).
const STORE_ROUTES = walk("app/api/store");

const FIRECRAWL = source("lib/crawl/firecrawl.ts");
const REPO = source("lib/db/repo/store.ts");

// ── one door, and it is metered ─────────────────────────────────────────────

test("ONLY lib/crawl/firecrawl.ts CALLS FIRECRAWL", () => {
  for (const rel of [...walk("lib"), ...walk("app")].filter((r) => !r.endsWith(".test.ts"))) {
    if (rel === "lib/crawl/firecrawl.ts") continue;
    const text = source(rel);
    assert.doesNotMatch(text, /api\.firecrawl\.dev/, `${rel} must not name the Firecrawl host`);
    assert.doesNotMatch(
      text,
      /process\.env\.FIRECRAWL_API_KEY/,
      `${rel} must not read the Firecrawl key`,
    );
  }
});

test("the crawl transport RATE-LIMITS, RESERVES and RELEASES — in that order", () => {
  // The order is the point, not the presence. A rate limit checked after the
  // request has already gone out meters nothing, and a reservation made after
  // the spend is not a ceiling. The API key is app-level and SHARED, so an
  // unmetered crawl is every other Workspace's outage.
  const limitAt = FIRECRAWL.indexOf("consumeRateLimit(");
  const reserveAt = FIRECRAWL.indexOf("reserveWorkspaceCost(");
  const releaseAt = FIRECRAWL.indexOf("releaseWorkspaceCost(");
  const fetchAt = FIRECRAWL.indexOf("await fetch(");

  assert.ok(limitAt > 0, "the transport must consume a rate limit");
  assert.ok(reserveAt > 0, "the transport must reserve cost");
  assert.ok(releaseAt > 0, "the transport must release an unsent reservation");
  assert.ok(fetchAt > 0);
  assert.ok(limitAt < reserveAt, "the rate limit comes before the reservation");
  assert.ok(reserveAt < releaseAt, "the release is the finally clause, last in the file");
});

test("the crawl is metered as `firecrawl_crawl` against the `firecrawl` provider", () => {
  assert.match(FIRECRAWL, /resource:\s*"firecrawl_crawl"/);
  assert.match(FIRECRAWL, /provider:\s*"firecrawl"/);
  // Every meter and every reservation carries the workspace id — tenancy
  // invariant 6, and the reason one tenant's burst cannot spend another's share.
  assert.match(FIRECRAWL, /workspaceId,/);
});

test("NO FIRECRAWL SDK is a dependency, and none is imported", () => {
  // D21/D54's reasoning, fourth application: a module that instantiates an SDK
  // at module scope is unimportable from pure code and from a client bundle.
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const declared = { ...pkg.dependencies, ...pkg.devDependencies };
  assert.equal(declared["@mendable/firecrawl-js"], undefined);

  for (const rel of [...walk("lib"), ...walk("app")]) {
    assert.doesNotMatch(
      source(rel),
      /from\s+["']@mendable\/firecrawl-js["']/,
      `${rel} must not import a Firecrawl SDK`,
    );
  }
});

test("the transport exposes no generic escape hatch and no caller-chosen host", () => {
  // The one exported call takes a URL and a page budget. A generic
  // `firecrawlRequest(path, body)` export would make "is this metered as a
  // crawl?" the caller's judgement, and the first caller to get it wrong meters
  // a site crawl as nothing at all.
  assert.doesNotMatch(FIRECRAWL, /export\s+(async\s+)?function\s+request\b/);
  assert.doesNotMatch(FIRECRAWL, /export\s+const\s+FIRECRAWL_HOST/);
});

// ── logging ─────────────────────────────────────────────────────────────────

test("NOTHING IN THE STORE OR CRAWL LAYER LOGS A PROVIDER BODY", () => {
  // A crawl error can echo the requested URL and fragments of a merchant's own
  // site; §3.5.2's NEVER list covers a raw provider payload. The transport logs
  // NOTHING AT ALL, and the layer around it logs only our own classified
  // sentences.
  assert.doesNotMatch(FIRECRAWL, /console\./, "the transport must not log at all");

  for (const rel of STORE_MODULES) {
    assert.doesNotMatch(source(rel), /console\.log\(/, `${rel} must not console.log`);
  }
  for (const rel of STORE_ROUTES) {
    const text = source(rel);
    assert.doesNotMatch(text, /console\.log\(/, `${rel} must not console.log`);
    // A route may log a REFUSAL's own message; it may never log the error object
    // whole, because a provider error carries its payload.
    assert.doesNotMatch(
      text,
      /console\.(error|warn)\([^)]*,\s*err\s*\)/,
      `${rel} must log err.message, never the error object`,
    );
  }
});

// ── the activation pointer ──────────────────────────────────────────────────

test("`activeCrawlId` IS WRITTEN IN EXACTLY ONE PLACE", () => {
  // THE load-bearing property of the whole architecture. Every other path —
  // retry, recrawl, a failed step — leaves it alone, which is what makes "the
  // previous active crawl survives a failed replacement" true by construction.
  const writes = REPO.match(/activeCrawlId:\s*crawlId/g) ?? [];
  assert.equal(writes.length, 1, "exactly one write of the pointer");

  // …and it happens inside the one activation function.
  const activateAt = REPO.indexOf("export async function activateStoreCrawl");
  assert.ok(activateAt > 0);
  assert.ok(
    REPO.indexOf("activeCrawlId: crawlId") > activateAt,
    "the pointer write must be inside activateStoreCrawl",
  );

  // Nothing outside the repository may set it at all.
  for (const rel of [...walk("lib"), ...walk("app")].filter((r) => !r.endsWith(".test.ts"))) {
    if (rel === "lib/db/repo/store.ts") continue;
    assert.doesNotMatch(
      source(rel),
      /activeCrawlId:\s*(crawlId|crawl\._id|saved\._id)/,
      `${rel} must not write the activation pointer`,
    );
  }
});

test("activation is GUARDED on the status we read, and re-checks canActivate", () => {
  // Two concurrent activations must not both proceed. The conditional
  // `findOneAndUpdate` is this codebase's substitute for a transaction, and
  // `canActivate` reads the DATA rather than trusting the caller.
  assert.match(REPO, /canActivate\(crawl as ActivationCandidate\)/);
  assert.match(REPO, /status:\s*"seeded"\s*\},/, "the claim is conditional on the status");
});

test("NO SINGLE-CRAWL DELETE EXISTS ANYWHERE — history is append-only", () => {
  // The only removals are the workspace cascade and the retention prune. If a
  // `deleteStoreCrawl(id)` ever appears, "no previous successful crawl is
  // removed during a recrawl" stops being true because no such delete exists.
  assert.doesNotMatch(REPO, /export\s+async\s+function\s+deleteStoreCrawl\b/);
  assert.doesNotMatch(REPO, /StoreCrawl\.deleteOne\(/);
  assert.doesNotMatch(REPO, /StoreProfile\.deleteOne\(/);

  // The two permitted removals, both named and both plural-by-workspace.
  assert.match(REPO, /export async function deleteStoreDataForWorkspace/);
  assert.match(REPO, /export async function pruneStoreCrawlsForWorkspace/);
});

test("the retention prune PROTECTS the active row explicitly", () => {
  // Ordinarily the active crawl IS the newest, so the keep-window spares it
  // anyway — but not always: a run of failed recrawls leaves newer rows in front
  // of it. Deleting it would leave a dangling pointer, which
  // `isCompleteActiveCrawl` correctly reads as "no knowledge" — silently
  // un-configuring a working business.
  const pruneAt = REPO.indexOf("export async function pruneStoreCrawlsForWorkspace");
  const body = REPO.slice(pruneAt);
  assert.match(body, /activeCrawlId/, "the prune must resolve the pointer");
  assert.match(body, /protectedIds\.add\(profile\.activeCrawlId\)/);
  assert.match(body, /\$nin/, "and exclude it from the delete");
});

// ── tenancy ─────────────────────────────────────────────────────────────────

test("ONLY the repository reaches a store model", () => {
  // The lint rule already forbids importing `lib/db/models` outside `lib/db/`;
  // this asserts the store models specifically, including from a component.
  for (const rel of [...walk("lib"), ...walk("app"), ...walk("components")].filter(
    (r) => !r.endsWith(".test.ts") && !r.startsWith("lib/db/"),
  )) {
    const text = source(rel);
    assert.doesNotMatch(
      text,
      /\b(StoreCrawl|StoreProfile)\.(find|findOne|findOneAndUpdate|create|updateOne|updateMany|deleteOne|deleteMany|countDocuments)\(/,
      `${rel} must not query a store model directly`,
    );
  }
});

test("EVERY repository function takes `workspaceId` FIRST", () => {
  // The signature is what makes the tenancy filter impossible to forget (D9).
  const signatures = REPO.match(/export async function \w+\([\s\S]*?\)[\s]*:/g) ?? [];
  assert.ok(signatures.length >= 10, `expected the repo's functions, found ${signatures.length}`);
  for (const signature of signatures) {
    assert.match(
      signature,
      /\(\s*workspaceId:\s*string/,
      `workspaceId must be the first parameter: ${signature.slice(0, 80)}`,
    );
  }
});

test("EVERY store query filters on `workspaceId`", () => {
  // Including the by-id reads: "a document id is never an authorization check"
  // (tenancy invariant 3), so every one is `{ _id, workspaceId }`.
  const queries =
    REPO.match(
      /(StoreCrawl|StoreProfile)\.(find|findOne|findOneAndUpdate|updateOne|deleteMany)\(\s*\{[^}]*\}/g,
    ) ?? [];
  assert.ok(queries.length >= 8, `expected several queries, found ${queries.length}`);
  for (const query of queries) {
    assert.match(query, /workspaceId/, `unscoped query: ${query.slice(0, 90)}`);
  }
});

// ── the crawled URL ─────────────────────────────────────────────────────────

test("THE CRAWLED URL COMES FROM THE WORKSPACE, NEVER FROM THE REQUEST", () => {
  // A caller-supplied URL would let anyone with a session ask this deployment's
  // Firecrawl key to fetch an arbitrary address — a request-forgery primitive
  // wearing a crawl button.
  for (const rel of ["app/api/store/crawl/route.ts",
                     "app/api/store/recrawl/route.ts"]) {
    const text = source(rel);
    // Phase 5 (S8): the shop's primary domain, through the one store-identity helper.
    assert.match(text, /storeWebsiteUrl\(workspace\)/, `${rel} must read the workspace's own URL`);
    assert.doesNotMatch(
      text,
      /storeUrl:\s*z\.|websiteUrl:\s*z\.|url:\s*z\.string/,
      `${rel} must not accept a URL in its body schema`,
    );
    // …and it is re-validated before the fetch, per CLAUDE.md's "before every
    // fetch AND before every persist" rule: a hostname's DNS answer can change
    // after it was stored.
    assert.match(text, /checkPublicHttpUrl\(/, `${rel} must re-validate the URL`);
  }
});

// ── routes ──────────────────────────────────────────────────────────────────

test("EVERY store route AUTHORIZES FIRST, through the one helper", () => {
  assert.ok(STORE_ROUTES.length >= 6, `expected the store routes, found ${STORE_ROUTES.length}`);
  for (const rel of STORE_ROUTES) {
    const text = source(rel);
    // Phase 5: the one helper is `requireWorkspace(request)` (verified session token →
    // installed workspace), which calls `assertWorkspaceAccess` itself.
    assert.match(text, /requireWorkspace\(request\)/, `${rel} must authorize`);
    // Nobody writes an inline owner predicate — tenancy invariant 2, and what
    // makes the deferred `members[]` a field addition rather than an audit.
    assert.doesNotMatch(text, /ownerId:/, `${rel} must not inline an owner check`);

    const authAt = text.indexOf("requireWorkspace(request)");
    // The session is read before anything else: nothing between the handler's opening
    // line and the auth call but the call itself.
    const handlerAt = text.search(/export async function (GET|POST)\(request: Request\) \{/);
    assert.ok(handlerAt >= 0 && authAt > handlerAt, `${rel} must read the session first`);
    assert.equal(
      text.slice(text.indexOf("{", handlerAt) + 1, authAt).replace(/\s|const auth = await/g, ""),
      "",
      `${rel} must authorize before anything else`,
    );

    // The store reads and writes come AFTER authorization, always.
    for (const call of ["loadWorkingCrawl(", "loadPublicStoreKnowledge(", "crawlStore("]) {
      const at = text.indexOf(call);
      if (at >= 0) assert.ok(at > authAt, `${rel}: ${call} must follow authorization`);
    }
  }
});

test("the READ route spends nothing — no provider call on a page load", () => {
  // §3.6.5's rule. A settings screen must never be able to spend the allowance a
  // recrawl depends on.
  const text = source("app/api/store/route.ts");
  assert.doesNotMatch(text, /crawlStore\(/);
  assert.doesNotMatch(text, /generateNiche\(|generateSeedKeywords\(/);
  assert.doesNotMatch(text, /updateStoreCrawl\(|createStoreCrawl\(|activateStoreCrawl\(/);
  // It reports provider PRESENCE only — never a key, a length or a prefix.
  assert.match(text, /isFirecrawlConfigured\(\)/);
  assert.match(text, /isAnthropicConfigured\(\)/);
});

test("the RECRAWL route creates a row and calls no provider", () => {
  // It runs no crawl and spends nothing, which is what makes pressing it safe
  // and what keeps the live knowledge untouched until a later step succeeds.
  const text = source("app/api/store/recrawl/route.ts");
  assert.doesNotMatch(text, /crawlStore\(/);
  assert.doesNotMatch(text, /generateSeedKeywords\(|generateNiche\(/);
  assert.doesNotMatch(text, /activateStoreCrawl\(/, "a recrawl never activates anything");
  assert.match(text, /createStoreCrawl\(/);
});

test("no step route activates anything except the ACTIVATE route", () => {
  for (const rel of STORE_ROUTES) {
    if (rel.endsWith("/store/activate/route.ts")) continue;
    assert.doesNotMatch(
      source(rel),
      /activateStoreCrawl\(/,
      `${rel} must not move the activation pointer`,
    );
  }
  assert.match(source("app/api/store/activate/route.ts"), /activateStoreCrawl\(/);
});

test("no store route can set a crawl's STATUS directly", () => {
  // `status` is derived from what the row holds. A caller that could set it
  // could mark an incomplete row "seeded" and make it activatable.
  for (const rel of STORE_ROUTES) {
    assert.doesNotMatch(
      source(rel),
      /status:\s*"(seeded|active|crawled)"/,
      `${rel} must not write a status`,
    );
  }
  // The patch type is what enforces it at compile time — asserted so the
  // omission is deliberate rather than accidental.
  const patchAt = REPO.indexOf("export type StoreCrawlPatch");
  const patch = REPO.slice(patchAt, REPO.indexOf(">;", patchAt));
  assert.doesNotMatch(patch, /"status"/, "`status` must not be a writable field");
});

// ── the read path ───────────────────────────────────────────────────────────

test("the pointer is never trusted — every reader resolves and VERIFIES it", () => {
  const knowledge = source("lib/store/knowledge.ts");
  assert.match(knowledge, /isCompleteActiveCrawl\(/);
  // A stale pointer (its row pruned) and an unfinished one are DIFFERENT from
  // "never set", and flattening them into one null loses the only one that is a
  // fault.
  assert.match(knowledge, /"none_set"/);
  assert.match(knowledge, /"unresolved"/);
  assert.match(knowledge, /"incomplete"/);
  // The read module writes nothing.
  assert.doesNotMatch(knowledge, /updateStoreCrawl\(|createStoreCrawl\(|activateStoreCrawl\(/);
});

test("the store vocabulary is defined in exactly ONE file", () => {
  // Stored discriminators. A second definition is a second answer to "what does
  // this status mean", and the weaker one decides.
  for (const rel of [...walk("lib"), ...walk("app"), ...walk("components")].filter(
    (r) => !r.endsWith(".test.ts") && r !== "lib/domain/vocabulary.ts",
  )) {
    const text = source(rel);
    for (const name of [
      "STORE_CRAWL_STATUS_VALUES",
      "STORE_CRAWL_TRIGGER_VALUES",
      "NICHE_SOURCE_VALUES",
      "NICHE_DERIVATION_VALUES",
      "BRAND_TONE_VALUES",
    ]) {
      assert.doesNotMatch(
        text,
        new RegExp(`export const ${name}`),
        `${rel} must not redefine ${name}`,
      );
    }
  }
});

// ── the store collections are registered in all three places ───────────────

test("both store collections are in the CASCADE, the RETENTION table and the INDEX script", () => {
  // Step 5's own standing instruction: register each new collection in three
  // places. An un-cascaded collection outlives the business it describes.
  const cascade = source("lib/db/cascade.ts");
  assert.match(cascade, /deleteStoreDataForWorkspace\(/);
  assert.match(cascade, /removed\.store_crawls/);
  assert.match(cascade, /removed\.store_profiles/);

  const retention = source("lib/queue/retention.ts");
  assert.match(retention, /collection:\s*"store_crawls"/);

  const indexes = source("scripts/sync-indexes.ts");
  assert.match(indexes, /models\.StoreProfile/);
  assert.match(indexes, /models\.StoreCrawl/);
});

// ── the UI ──────────────────────────────────────────────────────────────────

const PANEL = source("components/store/StoreKnowledgePanel.tsx");

test("THE PANEL DECIDES NOTHING — it renders the server's answer", () => {
  // The sentence a merchant reads and the sentence the server enforces have to
  // be one sentence. A panel that re-derived "is this ready" from a status
  // string would drift from the route that refuses on the same question — the
  // failure the Meta panel has its own test for.
  assert.doesNotMatch(
    PANEL,
    /activationReadiness\(|canActivate\(|isCompleteActiveCrawl\(/,
    "the panel must not re-decide readiness",
  );
  assert.doesNotMatch(
    PANEL,
    /status\s*===\s*"(seeded|crawled|crawling)"/,
    "the panel must not branch on a crawl's raw status to decide what is possible",
  );
  // The one status comparison it IS allowed: distinguishing a FAILED attempt
  // from an unfinished one, which is a description of history rather than a
  // decision about what may happen next.
  assert.match(PANEL, /status\s*===\s*"failed"/);
});

test("the panel fetches NOTHING on mount (D24)", () => {
  // Enforced by lint too (`react-hooks/set-state-in-effect`), which is what
  // refused the first version of this component. Asserted here as well so the
  // reason survives a lint-rule change.
  assert.doesNotMatch(PANEL, /useEffect\(/, "no effect at all in this panel");
  assert.match(PANEL, /initial:\s*StoreKnowledgeResponse/, "the first render's data is a prop");
});

test("the panel calls ONLY this workspace's own store routes", () => {
  const urls = PANEL.match(/`\/api\/[^`]*`/g) ?? [];
  assert.ok(urls.length > 0, "the panel must address the API");
  for (const url of urls) {
    assert.match(
      url,
      // Phase 5: /api/store — the workspace comes from the session, never the URL (S3).
      /^`\/api\/store/,
      `every request must be workspace-scoped: ${url}`,
    );
  }
  // …and it reaches every step of the flow.
  for (const step of ["/recrawl", "/crawl", "/niche", "/seeds", "/activate"]) {
    assert.match(PANEL, new RegExp(`\\$\\{base\\}${step}`), `the panel must reach ${step}`);
  }
});

test("the panel names no provider, no key and no host", () => {
  for (const forbidden of [
    /process\.env\./,
    /api\.firecrawl\.dev/,
    /api\.anthropic\.com/,
    /FIRECRAWL/,
    /ANTHROPIC_API_KEY/,
  ]) {
    assert.doesNotMatch(PANEL, forbidden, `the client bundle must not carry ${forbidden}`);
  }
});

test("the panel renders FIXED UTC, never toLocaleString", () => {
  // `toLocaleString` renders differently on the server and in the browser, and
  // that mismatch is a HYDRATION ERROR — which in a panel whose buttons only
  // work once hydrated can leave the controls dead. The Meta panel hit exactly
  // this.
  assert.doesNotMatch(PANEL, /toLocaleString\(\)/, "an unlocalised toLocaleString is the bug");
  assert.match(PANEL, /getUTCFullYear\(\)/);
  assert.match(PANEL, /UTC`/);
});

test("the panel states that the live data SURVIVES a failed read", () => {
  // The single most useful sentence on this surface, and the one a merchant
  // needs before pressing Recrawl on a working business.
  assert.match(PANEL, /stays live and in use until a new read finishes successfully/);
  assert.match(PANEL, /is unchanged/, "a failure must say the existing data is unaffected");
});

test("a NOT-SOURCED value is said out loud, and a null count is never a confident 0", () => {
  // "Unset is never zero" — `CPA ₹0` for a campaign that sold nothing is the
  // shape of a perfect result; an em dash is the truth.
  assert.match(PANEL, /not found on this website/);
  assert.match(PANEL, /value == null \? "—"/);
});

test("the panel shows WHO said what the business sells", () => {
  // Rendered visibly rather than in a tooltip: a reason you must hover to find
  // is one most people never read, and an unexplained value they trust anyway.
  assert.match(PANEL, /nicheSource === "derived"/);
  assert.match(PANEL, /nicheSource === "user_confirmed"/);
  assert.match(PANEL, /derived from your pages/);
});

test("no component imports a store model, the transport, or the repository", () => {
  for (const rel of walk("components")) {
    const text = source(rel);
    assert.doesNotMatch(text, /@\/lib\/db\/repo\//, `${rel} must not reach the repository`);
    assert.doesNotMatch(text, /@\/lib\/crawl\/firecrawl/, `${rel} must not reach the transport`);
    assert.doesNotMatch(text, /@\/lib\/db\/models/, `${rel} must not reach a model`);
  }
});

// ── businessKind: derived in one place, and it GATES NOTHING ────────────────

const BUSINESS_KIND = source("lib/store/business-kind.ts");
const ACTIVATE = source("app/api/store/activate/route.ts");

test("`businessKind` IS DERIVED IN EXACTLY ONE PLACE — the activate route", () => {
  // That placement is the whole "a failed recrawl keeps the previous value"
  // guarantee: a failed or abandoned attempt never reaches the line, exactly as
  // it never reaches the activation pointer.
  assert.match(ACTIVATE, /classifyBusinessKind\(/);

  for (const rel of [...walk("lib"), ...walk("app"), ...walk("components")].filter(
    (r) => !r.endsWith(".test.ts") && r !== "lib/store/business-kind.ts",
  )) {
    if (rel === "app/api/store/activate/route.ts") continue;
    assert.doesNotMatch(
      source(rel),
      /classifyBusinessKind\(/,
      `${rel} must not derive the business type — it is derived on activation only`,
    );
  }
});

test("no other store route writes `businessKind`", () => {
  // The crawl, niche, seeds and recrawl steps must leave it alone: only the
  // activation has new, complete evidence to re-derive it from.
  for (const rel of STORE_ROUTES) {
    if (rel.endsWith("/store/activate/route.ts")) continue;
    assert.doesNotMatch(
      source(rel),
      /businessKind:/,
      `${rel} must not write the business type`,
    );
  }
});

test("the ad copy layer's `businessKind` use is VOCABULARY, never control flow", () => {
  // The three copy modules are exempted above because §1 names ad-copy
  // vocabulary as a legitimate use. This is what keeps that exemption from
  // widening into the thing §1 forbids.
  //
  // THE GENERATION LOOP CANNOT SEE THE FIELD. `generate.ts` runs the draft →
  // check → review → retry → repair sequence, `generate-assets.ts` writes the
  // extensions, and neither may branch on the business type: a services
  // workspace and an e-commerce one must get the SAME number of attempts, the
  // same checks, the same asset kinds and the same refusals. Only the prompt
  // text and the fact sheet differ, and those are built in the exempted files.
  for (const rel of [
    "lib/copy/generate.ts",
    "lib/copy/generate-assets.ts",
    "lib/copy/policy-review.ts",
    "lib/copy/outcome.ts",
    "lib/copy/draft.ts",
    "lib/copy/ad-assets.ts",
  ]) {
    assert.doesNotMatch(
      source(rel),
      /businessKind/,
      `${rel} must not see the business type — it decides wording, not behaviour`,
    );
  }

  // NO AD COPY ROUTE MAY READ IT EITHER. A route that branched on it would be
  // gating a feature by business type, which is the bug §1 describes. (The store
  // routes are excluded because deriving and echoing the field is their job —
  // they are on the allowlist above for exactly that.)
  // Phase 7: the SaaS `app/api/workspaces/[id]/pipelines` tree is `app/api/pipelines` (S3) — the
  // same set of routes (list/create, one build, and every per-build route under it).
  for (const rel of walk("app/api/pipelines").filter(
    (r) => !r.endsWith(".test.ts"),
  )) {
    assert.doesNotMatch(source(rel), /businessKind/, `${rel} must not gate on the business type`);
  }

  // And the one place it IS read decides only what the prompt SAYS and whether a
  // price may be quoted — asserted positively so removing the rule fails here.
  const facts = source("lib/copy/facts.ts");
  assert.match(facts, /pricingAllowed/, "facts.ts must still derive the pricing rule from it");
});

test("THE CLASSIFIER IS PURE — no I/O, no clock, no provider, no second crawl", () => {
  // It is a reading of the snapshot the activation just made live. A classifier
  // that fetched anything would be a second crawling system.
  for (const forbidden of [
    /\bfetch\(/,
    /process\.env/,
    /new Date\(/,
    /Date\.now\(/,
    /console\./,
    /from\s+["'][^"']*\/db\//,
    /crawlStore\(/,
    /callAnthropicJson\(/,
  ]) {
    assert.doesNotMatch(BUSINESS_KIND, forbidden, `the classifier must not use ${forbidden}`);
  }
});

test("`businessKind` STILL GATES NOTHING (spec §1)", () => {
  // The rule the Workspace model states outright: "a `businessKind`-based branch
  // in business logic is a bug". `availability.ts` and `objectives.ts` already
  // have their own tests asserting they cannot see the field; this asserts the
  // store layer did not introduce the first branch on it.
  //
  // The store layer's own uses are all legitimately non-gating: deriving it,
  // echoing it for display, and rendering it. Everything else is scanned.
  //
  // THE AD COPY LAYER IS THE ONE ADDITION, and it is the use §1 names outright:
  // "a hint for onboarding copy and AD-COPY VOCABULARY". It decides the WORDS —
  // whether the prompt says "the searcher can buy a product" or "the searcher is
  // looking to hire", and whether a catalogue price may be quoted at all (a
  // services campaign must not print a figure nobody has scoped). It gates
  // nothing: both kinds of workspace get generation, every asset type, the
  // review and the launch.
  //
  // The exemption is kept HONEST by the test below it, which asserts the
  // generation loop, the asset writer and every route still cannot see the
  // field — so a branch on it can only ever change wording, never control flow.
  const allowed = new Set([
    "lib/copy/facts.ts",
    "lib/copy/context.ts",
    "lib/copy/load-context.ts",
    "lib/store/business-kind.ts",
    "lib/store/knowledge.ts",
    "app/api/store/activate/route.ts",
    "app/api/store/route.ts",
    // Phase 5: the settings page moved to /app/settings (S3).
    "app/app/settings/page.tsx",
    "components/store/StoreKnowledgePanel.tsx",
    "lib/workspace/serialize.ts",
    // THE OBJECTIVE HINT, and it is the §1 use rather than an exception to it:
    // it decides which row a dropdown opens on and whether the word
    // "Recommended" is printed. Every objective stays listed, selectable and
    // launchable, and what an objective may actually DO is decided by
    // `objectives.ts` and the account's own conversion tracking — both of which
    // are re-asserted below as unable to see this field.
    //
    // The exemption is kept narrow on purpose: the WIZARD is not on this list.
    // It is handed an objective and a sentence, so a component that cannot read
    // the field cannot branch on it however much it grows.
    "lib/workspace/objective-hint.ts",
    "app/app/campaigns/new/page.tsx", // Phase 7: re-pointed (S3)
    "lib/db/models/Workspace.ts",
    "lib/db/repo/workspaces.ts",
    "lib/domain/vocabulary.ts",
    // THE META AD-COPY LAYER (Step 6g), and it is the SAME §1 use as
    // `lib/copy/*` above rather than a second exception. `store-grounding.ts`
    // decides the WORDS and the EVIDENCE: whether a fact reads "sells" or
    // "provides", and whether a crawled figure may be quoted at all — a service
    // must not print a price nobody has scoped, because a crawled number beside
    // a service is as often a starting-from as a price. It gates nothing: both
    // kinds of workspace get generation, every field, the grounding check and
    // the launch, and the route passes the hint as one input among several.
    //
    // Kept honest by `META AD COPY: the hint decides WORDS, never control flow`
    // below, which asserts the generator, the grounding checker, the launch and
    // the ad routes still cannot see the field at all.
    "lib/creative/store-grounding.ts",
    "app/api/meta-pipelines/[metaPipelineId]/creative/generate/route.ts",
    // THE POLICY REVIEW (Step 6h) reads it for ONE reason: it builds the same
    // grounded fact pools the generator writes from, so an ad is reviewed
    // against the evidence it was written against rather than a second,
    // differently-built set. It passes the hint straight to
    // `buildStoreGrounding` and branches on it nowhere — asserted below.
    "app/api/meta-pipelines/[metaPipelineId]/ad/policy-review/route.ts",
  ]);

  for (const rel of [...walk("lib"), ...walk("app"), ...walk("components")].filter(
    (r) => !r.endsWith(".test.ts") && !allowed.has(r),
  )) {
    assert.doesNotMatch(
      source(rel),
      /businessKind/,
      `${rel} must not read the business type — capability comes from connections`,
    );
  }

  // And the two modules that decide what a Workspace may BUILD still cannot see
  // it at all — restated here so this step is covered by the same check.
  for (const rel of ["lib/google-ads/availability.ts", "lib/google-ads/objectives.ts"]) {
    assert.doesNotMatch(source(rel), /businessKind/, `${rel} must not branch on the hint`);
  }
});

test("META AD COPY: the hint decides WORDS, never control flow (Step 6g)", () => {
  // What keeps `store-grounding.ts`'s exemption above honest. The modules that
  // decide whether copy may be GENERATED, whether a claim is ALLOWED and
  // whether an ad may LAUNCH must all be unable to read the field — so a branch
  // on it can only ever change a sentence.
  for (const rel of [
    "lib/creative/copy-generation.ts",
    "lib/creative/grounding.ts",
    "lib/creative/brief.ts",
    "lib/meta-ads/ad-plan.ts",
    "lib/meta-ads/ad-media.ts",
    "lib/meta-ads/ad-creative.ts",
    "lib/meta-ads/campaign-plan.ts",
    "lib/meta-ads/launch.ts",
    "app/api/meta-pipelines/[metaPipelineId]/ad/route.ts",
    // Step 6h: the two modules that decide whether an ad PASSES.
    "lib/creative/meta-policy.ts",
    "lib/creative/meta-policy-review.ts",
    // The offering gate REFUSES copy, so it may read only the facts — a
    // services workspace and a shop get the same check. The brief carries the
    // offering as a SENTENCE, so the job and the per-card route never see it.
    "lib/creative/offering-fit.ts",
    "lib/queue/handlers/creative-generate.ts",
    "lib/queue/payload.ts",
    "app/api/meta-pipelines/[metaPipelineId]/ad/card-description/route.ts",
  ]) {
    assert.doesNotMatch(
      source(rel),
      /businessKind/,
      `${rel} must not read the business type — it may change words, never what runs`,
    );
  }

  // And within the one module that DOES read it, the field reaches no refusal:
  // it picks between two sentence shapes and whether a figure is included.
  //
  // MATCHED ON CODE SHAPES, NOT ON WORDS. The first version of this scan looked
  // for /refuse|blocked/ and fired on the module's OWN OUTPUT — the sentence it
  // returns says "anything specific will be blocked as unsupported", which is
  // the module explaining itself to a merchant. Comments are stripped and a
  // returned string cannot be; this project has recorded that trap five times
  // (an import tracer, an error message, two crawl scans, an objective hint),
  // and the fix each time was to match what the code DOES.
  const grounding = source("lib/creative/store-grounding.ts");
  // Read ONCE into a local; `services` and the offering sentence both derive
  // from that local and nothing else.
  assert.match(grounding, /const kind = input\.businessKind;/);
  assert.match(grounding, /const services = kind === "services"/);
  // THE OFFERING SENTENCE IS A TABLE LOOKUP, never a branch that returns: the
  // hint picks which sentence the prompt carries and cannot end the function.
  assert.match(grounding, /offering: OFFERING_SENTENCE\[/);
  assert.doesNotMatch(grounding, /if \(\s*kind\b|if \([^)]*businessKind/);
  // It returns facts and a subject — no verdict shape, nothing to gate on.
  //
  // `return null` is deliberately NOT forbidden: `buildSubject` returns null for
  // a business with no niche, which is this project's "derive from real data or
  // return null" rule rather than a gate. What would be a gate is a VERDICT —
  // an availability, a problem list or a throw — and none of those is here.
  assert.doesNotMatch(grounding, /\bavailable:\s|\bproblems:\s|\bthrow\b/);
  // The hint is read ONCE, into a local boolean, and that boolean never guards
  // an early return — so every use of it is inside an expression that picks a
  // sentence or decides whether a figure is included.
  //
  // Counting occurrences was the first version of this and it was a bad
  // assertion: the number drifts with ordinary editing and says nothing about
  // control flow. What matters is that the hint cannot end the function.
  assert.equal((grounding.match(/input\.businessKind/g) ?? []).length, 1);

  // And in the review route it is passed THROUGH to the fact builder, never
  // read into a condition of its own.
  const reviewRoute = source(
    "app/api/meta-pipelines/[metaPipelineId]/ad/policy-review/route.ts",
  );
  assert.match(reviewRoute, /businessKind: workspace\.businessKind \?\? null/);
  assert.equal((reviewRoute.match(/businessKind/g) ?? []).length, 2);
  assert.doesNotMatch(reviewRoute, /if \([^)]*businessKind/);
  assert.doesNotMatch(grounding, /if \(services\)[\s\S]{0,80}return\b/);
  assert.doesNotMatch(grounding, /if \(!services\)[\s\S]{0,80}return\b/);
});

test("the classifier reads checkout paths from URLs ONLY, never from names", () => {
  // The fixture that pinned this is a real services site whose own offering is
  // called "Custom apps, checkout & Liquid" — a checkout service SOLD TO shops.
  // Scoring an offering NAME would have called a web agency a storefront.
  const namesAt = BUSINESS_KIND.indexOf("const nameHits");
  const checkoutAt = BUSINESS_KIND.indexOf("CHECKOUT_PATH.test(");
  assert.ok(checkoutAt > 0 && namesAt > 0);
  // The checkout test is applied to `paths`, and `paths` is built from URLs.
  assert.match(BUSINESS_KIND, /paths\.some\(\(p\) => CHECKOUT_PATH\.test\(p\)\)/);
  assert.match(BUSINESS_KIND, /function pathsOf\(/);
  assert.doesNotMatch(
    BUSINESS_KIND,
    /CHECKOUT_PATH\.test\([^)]*name/,
    "a checkout signal must never be read off an offering name",
  );
});

test("`unknown` never overwrites a stored answer, and the route honours that", () => {
  assert.match(ACTIVATE, /shouldReplaceBusinessKind\(/);
  // The write is guarded by it rather than unconditional.
  const guardAt = ACTIVATE.indexOf("shouldReplaceBusinessKind(");
  const writeAt = ACTIVATE.indexOf("updateWorkspaceBusinessKind(") // Phase 5: replaces updateWorkspaceForOwner (S3);
  assert.ok(guardAt > 0 && writeAt > guardAt, "the write must sit inside the guard");
});

test("recording the hint CANNOT fail an activation that already succeeded", () => {
  // It gates nothing, so a failure to store a copy hint must not turn a
  // successful, already-serving activation into an error.
  const writeAt = ACTIVATE.indexOf("updateWorkspaceBusinessKind(") // Phase 5: replaces updateWorkspaceForOwner (S3);
  const after = ACTIVATE.slice(writeAt);
  assert.match(after.slice(0, 600), /catch/, "the write must be wrapped");
  // …and the activation is already recorded before it runs.
  assert.ok(
    ACTIVATE.indexOf("activateStoreCrawl(") < writeAt,
    "the pointer moves before the hint is recorded",
  );
});
