import { test, before } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";

// Lints sample code against THE REAL eslint.config.mjs and proves that every ban fires.
// All probes go to one ESLint run in a plain node child process (see lint-probes.mjs).

type Msg = { ruleId: string; severity: number; message: string };
type Probe = { id: string; file: string; code: string };

const ROOT = path.resolve(import.meta.dirname, "..");
const UI = "components/__probe__.tsx";
const probes: Probe[] = [];
const add = (id: string, file: string, code: string) => probes.push({ id, file, code });

add("ok", UI, `export function Ok() {
  return (
    <s-section heading="Ok">
      <s-stack gap="base"><s-button variant="primary">Save</s-button></s-stack>
    </s-section>
  );
}\n`);

const BANNED_PKGS = ["lucide-react", "framer-motion", "clsx", "tailwind-merge", "@shopify/polaris", "@shopify/polaris-icons", "recharts"];
for (const pkg of BANNED_PKGS) add(`pkg:${pkg}`, UI, `import x from "${pkg}";\nexport const y = x;\n`);
add("css", "app/__probe__/page.tsx", `import "./globals.css";\nexport default function P() { return <s-page />; }\n`);
add("lib-ui-clsx", "lib/ui/__probe__.ts", `import { clsx } from "clsx";\nexport const c = clsx;\n`);
add("lib-db-clsx", "lib/db/__probe__.ts", `import { clsx } from "clsx";\nexport const c = clsx;\n`);

const JSX_CASES: Array<[string, string]> = [
  ["className", `<s-box className="x" />`],
  ["style", `<s-box style={{ padding: 4 }} />`],
  ["dangerouslySetInnerHTML", `<s-box dangerouslySetInnerHTML={{ __html: "x" }} />`],
  ["<svg>", `<svg viewBox="0 0 1 1" />`],
  ["<canvas>", `<canvas />`],
  ["<img>", `<img src="/a.png" alt="" />`],
  ["<button>", `<button>Go</button>`],
  ["<input>", `<input />`],
  ["<select>", `<select />`],
  ["<textarea>", `<textarea />`],
  ["<table>", `<table />`],
  ["<style>", `<style>{"a{}"}</style>`],
];
for (const [what, jsx] of JSX_CASES) add(`jsx:${what}`, UI, `export function Bad() { return (${jsx}); }\n`);
add("jsx-in-app", "app/__probe__/page.tsx", `export default function P() { return <s-page><s-box style={{}} /></s-page>; }\n`);
add(
  "disable-comment",
  UI,
  `/* eslint-disable */\n// eslint-disable-next-line no-restricted-syntax\nexport function Bad() { return <s-box className="x" />; }\n`,
);
add("tenancy-mongoose", "lib/workspace/__probe__.ts", `import mongoose from "mongoose";\nexport const m = mongoose;\n`);
add("tenancy-model", "app/api/__probe__/route.ts", `import { Workspace } from "@/lib/db/models/Workspace";\nexport const w = Workspace;\n`);
add("tenancy-type-only", "lib/workspace/__probe__.ts", `import type { Model } from "mongoose";\nexport type M = Model<unknown>;\n`);
add("tenancy-lib-db", "lib/db/__probe__.ts", `import mongoose from "mongoose";\nexport const m = mongoose;\n`);

// ── the ONE exception: the public landing page folder (user decision, 2026-12-10) ──────────
const LANDING = "components/landing/__probe__.tsx";
add(
  "landing-ok",
  LANDING,
  `import styles from "./landing.module.css";
export function Ok() {
  return (
    <main className={styles.page}>
      <svg viewBox="0 0 1 1" className={styles.icon} />
      <img src="/a.png" alt="" />
      <input className={styles.field} />
      <button type="submit" className={styles.cta}>Go</button>
    </main>
  );
}\n`,
);
const LANDING_STILL_BANNED: Array<[string, string]> = [
  ["style", `<div style={{ padding: 4 }} />`],
  ["dangerouslySetInnerHTML", `<div dangerouslySetInnerHTML={{ __html: "x" }} />`],
  ["<style>", `<style>{"a{}"}</style>`],
  ["<iframe>", `<iframe src="/a" />`],
  ["<canvas>", `<canvas />`],
  ["<video>", `<video />`],
];
for (const [what, jsx] of LANDING_STILL_BANNED) {
  add(`landing-jsx:${what}`, LANDING, `export function Bad() { return (${jsx}); }\n`);
}
for (const pkg of ["tailwind-merge", "clsx", "lucide-react", "framer-motion", "@shopify/polaris"]) {
  add(`landing-pkg:${pkg}`, LANDING, `import x from "${pkg}";\nexport const y = x;\n`);
}
add("landing-tailwind-css", LANDING, `import "tailwindcss/base";\nexport const y = 1;\n`);
add("landing-tenancy-mongoose", LANDING, `import mongoose from "mongoose";\nexport const m = mongoose;\n`);
add(
  "landing-disable-comment",
  LANDING,
  `/* eslint-disable */\n// eslint-disable-next-line no-restricted-syntax\nexport function Bad() { return <div style={{}} />; }\n`,
);
// The exception does NOT leak: a sibling folder, the admin pages and app/page.tsx stay Polaris-only.
add("landing-sibling-classname", "components/landingpage/__probe__.tsx", `export function Bad() { return <div className="x" />; }\n`);
add("landing-app-classname", "app/app/__probe__/page.tsx", `export default function P() { return <div className="x" />; }\n`);
add("landing-entry-classname", "app/page.tsx", `export default function P() { return <div className="x" />; }\n`);
add("landing-sibling-css", "components/ui/__probe__.tsx", `import "./x.module.css";\nexport const y = 1;\n`);

let results: Record<string, Msg[]> = {};
before(() => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "eslint-rules", "lint-probes.mjs")], {
    cwd: ROOT,
    input: JSON.stringify(probes),
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`lint-probes failed: ${r.stderr}`);
  results = JSON.parse(r.stdout) as Record<string, Msg[]>;
});

const errors = (id: string) => (results[id] ?? []).filter((m) => m.severity === 2).map((m) => m.ruleId);
const IMPORTS = "@typescript-eslint/no-restricted-imports";
const SYNTAX = "no-restricted-syntax";

test("a Polaris-only component passes with no error", () => {
  assert.deepEqual(errors("ok"), [], JSON.stringify(results.ok));
});

for (const pkg of BANNED_PKGS) {
  test(`import of ${pkg} is refused`, () => assert.ok(errors(`pkg:${pkg}`).includes(IMPORTS), JSON.stringify(results[`pkg:${pkg}`])));
}

test("a stylesheet import is refused", () => assert.ok(errors("css").includes(IMPORTS)));

test("Polaris import bans apply outside the UI folders too (lib/**), and inside lib/db/", () => {
  assert.ok(errors("lib-ui-clsx").includes(IMPORTS));
  assert.ok(errors("lib-db-clsx").includes(IMPORTS));
});

for (const [what] of JSX_CASES) {
  test(`${what} in a component is refused`, () =>
    assert.ok(errors(`jsx:${what}`).includes(SYNTAX), JSON.stringify(results[`jsx:${what}`])));
}

test("the JSX bans also cover app/**", () => assert.ok(errors("jsx-in-app").includes(SYNTAX)));

test("an eslint-disable comment CANNOT switch the Polaris rule off in UI folders", () => {
  assert.ok(errors("disable-comment").includes(SYNTAX), JSON.stringify(results["disable-comment"]));
});

test("tenancy rule: mongoose / model value imports outside lib/db/ are refused; type-only imports are not", () => {
  assert.ok(errors("tenancy-mongoose").includes(IMPORTS));
  assert.ok(errors("tenancy-model").includes(IMPORTS));
  assert.ok(!errors("tenancy-type-only").includes(IMPORTS), JSON.stringify(results["tenancy-type-only"]));
});

test("tenancy rule: lib/db/ itself may import mongoose", () => {
  assert.ok(!errors("tenancy-lib-db").includes(IMPORTS), JSON.stringify(results["tenancy-lib-db"]));
});

// ── the landing-page exception is exactly as wide as the user approved ──────────────────────

test("the landing folder may use its own CSS module, className, svg, img, input and button", () => {
  assert.deepEqual(errors("landing-ok"), [], JSON.stringify(results["landing-ok"]));
});

for (const [what] of LANDING_STILL_BANNED) {
  test(`${what} is STILL refused in the landing folder`, () =>
    assert.ok(errors(`landing-jsx:${what}`).includes(SYNTAX), JSON.stringify(results[`landing-jsx:${what}`])));
}

for (const pkg of ["tailwind-merge", "clsx", "lucide-react", "framer-motion", "@shopify/polaris"]) {
  test(`import of ${pkg} is STILL refused in the landing folder`, () =>
    assert.ok(errors(`landing-pkg:${pkg}`).includes(IMPORTS), JSON.stringify(results[`landing-pkg:${pkg}`])));
}

test("Tailwind and the tenancy rule still apply in the landing folder", () => {
  assert.ok(errors("landing-tailwind-css").includes(IMPORTS), JSON.stringify(results["landing-tailwind-css"]));
  assert.ok(errors("landing-tenancy-mongoose").includes(IMPORTS));
});

test("an eslint-disable comment still CANNOT switch the rule off in the landing folder", () => {
  assert.ok(errors("landing-disable-comment").includes(SYNTAX), JSON.stringify(results["landing-disable-comment"]));
});

test("THE EXCEPTION DOES NOT LEAK: a sibling folder, the admin pages and app/page.tsx stay Polaris-only", () => {
  assert.ok(errors("landing-sibling-classname").includes(SYNTAX), JSON.stringify(results["landing-sibling-classname"]));
  assert.ok(errors("landing-app-classname").includes(SYNTAX));
  assert.ok(errors("landing-entry-classname").includes(SYNTAX));
  assert.ok(errors("landing-sibling-css").includes(IMPORTS), JSON.stringify(results["landing-sibling-css"]));
});
