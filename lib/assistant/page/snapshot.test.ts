// Ported from ../adpilot-saas/lib/assistant/page/snapshot.test.ts (Phase 9). The pure
// tests are unchanged. The static tests at the end follow the Phase 9 design (marked
// "Phase 9:"): the page is read by `capture-page.ts` inside `s-page`, captured when the
// merchant presses "Ask the assistant", handed to the assistant PAGE, and sent only while
// "use the page I came from" stays on. Source text is read through `readSourceText` (CRLF).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readSourceText } from "../../testing/source-scan";
import { join } from "node:path";

import {
  MAX_FIELD_VALUE_CHARS,
  MAX_PAGE_FIELDS,
  MAX_PAGE_TEXT_CHARS,
  REDACTED,
  SECRET_FIELD_NAME,
  isEmptySnapshot,
  pageShowsLiveFigures,
  pageSnapshotSchema,
  redactSecrets,
  renderPageSection,
  sanitizePageSnapshot,
  type PageSnapshot,
} from "./snapshot";

const ROOT = process.cwd();
const read = (rel: string) => readSourceText(join(ROOT, rel));
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");

const base = (over: Partial<PageSnapshot> = {}): PageSnapshot => ({ headings: [], alerts: [], fields: [], text: "", ...over });

test("the schema is strict: an unknown key is refused, not ignored", () => {
  assert.equal(pageSnapshotSchema.safeParse({ ...base(), cookies: "x" }).success, false);
  assert.equal(pageSnapshotSchema.safeParse({ ...base(), fields: [{ label: "a", kind: "text", value: "b", extra: 1 }] }).success, false);
  assert.ok(pageSnapshotSchema.safeParse(base()).success);
});

test("the schema caps every dimension, so a huge page cannot be sent", () => {
  assert.equal(pageSnapshotSchema.safeParse(base({ text: "x".repeat(MAX_PAGE_TEXT_CHARS * 2 + 1) })).success, false);
  const many = Array.from({ length: MAX_PAGE_FIELDS + 1 }, (_, i) => ({ label: `f${i}`, kind: "text" as const, value: "v" }));
  assert.equal(pageSnapshotSchema.safeParse(base({ fields: many })).success, false);
  assert.equal(pageSnapshotSchema.safeParse(base({ fields: [{ label: "a", kind: "text", value: "x".repeat(MAX_FIELD_VALUE_CHARS + 1) }] })).success, false);
});

test("credential-shaped text is removed, whatever it sits in", () => {
  const secrets = [
    "ya29.a0AfH6SMBxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "1//0gAbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
    "EAABsbCS1iHgBOxxxxxxxxxxxxxxxxxxxxxxxxx",
    // A DUMMY Shopify-token-shaped value, assembled at runtime so GitHub push protection does not
    // mistake this fixture for a real secret (it is not one).
    ["shp", "at_0123456789abcdef0123456789abcdef"].join(""),
    "sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    "0123456789abcdef0123456789abcdef01234567",
  ];
  for (const secret of secrets) {
    assert.equal(redactSecrets(`token is ${secret} ok`).includes(secret), false, secret);
    const clean = sanitizePageSnapshot(
      base({ title: secret, headings: [secret], alerts: [secret], text: `a ${secret} b`, fields: [{ label: "Note", kind: "text", value: secret }] }),
    );
    assert.equal(JSON.stringify(clean).includes(secret), false, `survived: ${secret}`);
  }
  assert.ok(redactSecrets("a ya29.abcdefghijklmnopqrstuvwxyz b").includes(REDACTED));
  // An ordinary sentence and ordinary numbers are untouched.
  assert.equal(redactSecrets("Daily budget 500 for 14 days, 3 ad groups"), "Daily budget 500 for 14 days, 3 ad groups");
});

test("a field named or labelled like a credential is dropped outright, even if the client sent it", () => {
  const sneaky = ["Password", "New password", "API key", "Client secret", "Access token", "Authorization", "Card number", "One-time code", "Private key"];
  for (const label of sneaky) {
    assert.ok(SECRET_FIELD_NAME.test(label), label);
    const clean = sanitizePageSnapshot(base({ fields: [{ label, kind: "text", value: "hunter2-value" }] }));
    assert.equal(clean.fields.length, 0, label);
  }
  // Ordinary business fields survive — including words that merely contain letters of the patterns.
  for (const label of ["Campaign name", "Daily budget", "Landing page URL", "Keywords", "Compass tours", "Passenger seats"]) {
    const clean = sanitizePageSnapshot(base({ fields: [{ label, kind: "text", value: "x" }] }));
    assert.equal(clean.fields.length, 1, `wrongly dropped: ${label}`);
  }
});

test("the sanitiser clips, dedupes and removes control characters without throwing", () => {
  const clean = sanitizePageSnapshot(
    base({ text: ["Menu", "Menu", "Menu", "Budget", "a\u0000b"].join("\n") + "\n" + "y".repeat(MAX_PAGE_TEXT_CHARS * 2 - 40) }),
  );
  assert.ok(clean.text.length <= MAX_PAGE_TEXT_CHARS);
  assert.equal(clean.text.split("\n").filter((l) => l === "Menu").length, 1);
  assert.equal(clean.text.includes("\u0000"), false);
  assert.ok(sanitizePageSnapshot(base({ fields: [{ label: "A", kind: "textarea", value: "line one\n\nline two" }] })).fields[0]!.value.includes("line two"));
});

test("an empty page is empty, and a page with only a title is not", () => {
  assert.equal(isEmptySnapshot(sanitizePageSnapshot(base())), true);
  assert.equal(isEmptySnapshot(sanitizePageSnapshot(base({ title: "Keywords" }))), false);
});

test("the section says what it is, shows empty fields as empty and carries the page's own validation messages", () => {
  const section = renderPageSection(
    sanitizePageSnapshot(
      base({
        title: "Keywords · AutoAds AI",
        headings: ["Keyword research"],
        alerts: ["Add at least one keyword"],
        fields: [
          { label: "Daily Budget", kind: "number", value: "", required: true, problem: "Enter a budget" },
          { label: "Target Market", kind: "select", value: "India" },
        ],
        text: "Keyword research\nDaily Budget",
      }),
    ),
  );
  assert.match(section, /WHAT THE USER SEES ON THIS PAGE/);
  assert.match(section, /UNVERIFIED/);
  assert.match(section, /Daily Budget: \(empty\) \[required; page says: Enter a budget\]/);
  assert.match(section, /Target Market: "India"/);
  assert.match(section, /Add at least one keyword/);
});

// Phase 9: pages live under `/app` (S3); there is no workspace segment.
test("only the pages that show live platform figures withhold an answer that read the screen", () => {
  assert.equal(pageShowsLiveFigures("/app/campaigns"), true);
  assert.equal(pageShowsLiveFigures("/app/campaigns/existing/google/123"), true);
  for (const p of ["/app/campaigns/new", "/app/pipelines/p1/keywords", "/app/meta-pipelines/m/ad", "/app/settings", null]) {
    assert.equal(pageShowsLiveFigures(p), false, String(p));
  }
});

// ── the browser half and the wiring (static) ─────────────────────────────────

// Phase 9: the page's root is its `s-page` (there is no `<main>` in a Polaris page).
test("the capture reads only <main>, never the secret-like inputs, and never throws", () => {
  const src = strip(read("components/assistant/capture-page.ts"));
  assert.match(src, /querySelector\("s-page"\)/);
  for (const type of ["password", "hidden", "file"]) assert.ok(src.includes(`"${type}"`), type);
  assert.match(src, /SECRET_FIELD_NAME\.test\(identity\)/);
  assert.match(src, /autocomplete/);
  assert.match(src, /catch \{\s*return null;/);
  // It never reads storage, cookies or the query string.
  for (const forbidden of ["document.cookie", "localStorage", "sessionStorage", "location.search", "location.href"]) {
    assert.equal(src.includes(forbidden), false, forbidden);
  }
});

// Phase 9: a page cannot read another page, so the snapshot is CAPTURED AT THE PRESS of
// "Ask the assistant" (the button) and handed over; the assistant page never reads a page
// itself, offers the toggle only when it holds a snapshot, and SENDS it only while the
// toggle is on. The hand-off is taken once, on mount, behind a ref.
test("the drawer sends the page only when the user allows it, read at the moment of sending", () => {
  const button = strip(read("components/ui/AskAssistantButton.tsx"));
  assert.match(button, /saveHandoff\(\{ from, question: questionAboutMessage\(message\), page: capturePageSnapshot\(\) \}\)/);

  const src = strip(read("components/assistant/AssistantWorkspace.tsx"));
  assert.equal(src.includes("capturePageSnapshot"), false, "the assistant page never reads a page itself");
  assert.match(src, /const page = options\.page !== undefined \? options\.page : usePage \? pageSnapshot : null;/);
  assert.match(src, /\.\.\.\(page \? \{ page \} : \{\}\)/);
  // The hand-off's own question carries the page only if the toggle starts on.
  assert.match(src, /const allowPage = snapshot !== null && rememberedPageChoice\(\);/);
  assert.match(src, /send\(question, \{ page: allowPage \? snapshot : null \}\)/);
  // The toggle exists only when there is a captured page, and the merchant can turn it off.
  assert.match(src, /\{pageSnapshot \? \(\s*<s-checkbox/);
  assert.match(src, /changeUsePage\(event\.currentTarget\.checked\)/);
  assert.match(src, /never saved/);
  // Taken ONCE (StrictMode's second effect run takes and sends nothing).
  assert.match(src, /if \(started\.current\) return;\s*started\.current = true;\s*const taken = takeHandoff\(\);/);
  assert.equal(src.match(/takeHandoff\(/g)?.length, 1);
});

test("the server treats the page as untrusted: scrubbed again, never stored, never offered to an action request", () => {
  const src = strip(read("lib/assistant/conversations.ts"));
  assert.match(src, /page && !intent\.requested \? sanitizePageSnapshot\(page\) : null/);
  assert.match(src, /withPageRule\(baseSystem\)/);
  // Nothing about the page is written to a message or to storage.
  assert.equal(/storableContext\([^)]*pageSection|content:\s*pageSection|pageClean[^;]*appendAssistantMessages/.test(src), false);
  // Phase 9: re-pointed — `app/api/assistant/...` (S3). Both routes take the page through the strict schema.
  const route = strip(read("app/api/assistant/conversations/[conversationId]/messages/route.ts"));
  assert.match(route, /messageBodySchema/);
  assert.match(strip(read("app/api/assistant/conversations/route.ts")), /startBodySchema/);
});
