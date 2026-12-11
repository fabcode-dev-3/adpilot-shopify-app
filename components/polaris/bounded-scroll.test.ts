import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { readSourceText } from "../../lib/testing/source-scan";

// FOUND LIVE 2026-12-11: `<s-scroll-box maxBlockSize=…>` does not clip. Polaris wraps a scroll
// container of `auto` height in a box that only has a MAX height, so a long list is painted over
// the fields below it (reproduced in headless Chrome against the real polaris.js; a DEFINITE
// `blockSize` clips and scrolls). Every bounded list goes through `BoundedScrollBox`.

const ROOT = join(import.meta.dirname, "..", "..");

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (full.endsWith(".tsx")) out.push(full);
  }
  return out;
}

test("NO s-scroll-box is bounded by maxBlockSize alone — that spills over the page", () => {
  const offenders = [...sourceFiles(join(ROOT, "components")), ...sourceFiles(join(ROOT, "app"))].filter((file) =>
    /<s-scroll-box\b[^>]*\bmaxBlockSize=/.test(readSourceText(file)),
  );
  assert.deepEqual(offenders, []);
});

test("BoundedScrollBox gives the scroll box a DEFINITE blockSize, and only when the list is long", () => {
  const src = readSourceText(join(ROOT, "components", "polaris", "BoundedScrollBox.tsx"));
  assert.match(src, /<s-scroll-box blockSize=\{`\$\{height\}px`\}/);
  assert.doesNotMatch(src, /maxBlockSize=/);
  assert.match(src, /if \(!scroll\) return <>\{children\}<\/>;/);
});

test("the three long lists use it", () => {
  for (const rel of ["campaigns/ad/AdFormatPanel.tsx", "campaigns/ad/AdSubjectPanel.tsx", "campaigns/keywords/ManualKeywordChips.tsx"]) {
    assert.match(readSourceText(join(ROOT, "components", rel)), /<BoundedScrollBox\b/, rel);
  }
});
