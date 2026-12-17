import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { readSourceText } from "../../lib/testing/source-scan";

// FOUND LIVE 2026-12-11: the app had NO error pages (a crash showed Next's bare default), and an open page gave no
// warning when its server or dev tunnel disappeared. These pin the shape of the replacements.

const ROOT = join(import.meta.dirname, "..", "..");
const read = (rel: string) => readSourceText(join(ROOT, rel));
const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");

const BOUNDARIES = ["app/error.tsx", "app/app/error.tsx", "app/global-error.tsx"];

test("every error boundary exists, is a client component, and offers 'Try again' via unstable_retry", () => {
  for (const rel of BOUNDARIES) {
    assert.ok(existsSync(join(ROOT, rel)), `${rel} is missing`);
    const src = read(rel);
    assert.match(src, /^"use client";/m, `${rel}: error boundaries must be client components`);
    assert.match(src, /unstable_retry/, `${rel}`);
    assert.match(src, /<ErrorPanel\b/, `${rel}`);
  }
  assert.ok(existsSync(join(ROOT, "app/not-found.tsx")), "app/not-found.tsx is missing");
});

test("THE ERROR'S OWN MESSAGE IS NEVER SHOWN — only Next's opaque digest", () => {
  for (const rel of [...BOUNDARIES, "components/polaris/ErrorPanel.tsx"]) {
    const code = strip(read(rel));
    assert.doesNotMatch(code, /error\.message|\.stack\b/, `${rel} must not render the error's message or stack`);
  }
  for (const rel of BOUNDARIES) assert.match(read(rel), /error\.digest/, rel);
});

test("the error screen gives a way out: Reload page, Go to the dashboard, and Try again when it can", () => {
  const panel = read("components/polaris/ErrorPanel.tsx");
  assert.match(panel, /window\.location\.reload\(\)/);
  assert.match(panel, />\s*Reload page\s*</);
  assert.match(panel, /href="\/app"/);
  assert.match(panel, />\s*Try again\s*</);
  assert.match(panel, /What you can do/);
  assert.match(panel, /Reference for support/);
});

test("the embedded error screen keeps the admin navigation: it lives under app/app/, inside its layout", () => {
  assert.ok(existsSync(join(ROOT, "app/app/layout.tsx")));
  assert.ok(existsSync(join(ROOT, "app/app/error.tsx")));
});

test("global-error brings its own <html>/<body> and loads Polaris itself (it replaces the root layout)", () => {
  const src = read("app/global-error.tsx");
  assert.match(src, /<html lang="en">/);
  assert.match(src, /<body>/);
  assert.match(src, /cdn\.shopify\.com\/shopifycloud\/polaris\.js/);
});

test("ConnectionWatch is mounted in the embedded layout, and probes on return, on network change and on a timer", () => {
  assert.match(read("app/app/layout.tsx"), /<ConnectionWatch \/>/);
  const watch = strip(read("components/polaris/ConnectionWatch.tsx"));
  for (const event of ["visibilitychange", "focus", "online", "offline"]) {
    assert.match(watch, new RegExp(`"${event}"`), event);
  }
  assert.match(watch, /RECHECK_INTERVAL_MS/);
  assert.match(watch, /confirmUnreachable/, "a single failed probe must not show the banner");
});

test("the connection banner says the right thing for each place it runs", () => {
  const watch = read("components/polaris/ConnectionWatch.tsx");
  assert.match(watch, /AutoAds AI can't reach its server/);
  assert.match(watch, /process\.env\.NODE_ENV !== "production"/);
  // Development: the tunnel, and that a reload will NOT help.
  assert.match(watch, /Reloading\s+will not help/);
  assert.match(watch, /restart &quot;shopify app dev&quot;/);
  // Both buttons sit together after the text — not in the banner's split action slots.
  assert.doesNotMatch(watch, /slot="(primary-action|secondary-actions)"/);
  // Production: connection or outage, and Check again / Reload page.
  assert.match(watch, /internet connection or a short outage/);
  assert.match(watch, /Check again/);
  assert.match(watch, /Reload page/);
});
