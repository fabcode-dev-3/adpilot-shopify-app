import { test } from "node:test";
import assert from "node:assert/strict";

import { questionAboutMessage } from "./ask-assistant";
import { readSourceText } from "../../lib/testing/source-scan";

// Ported from ../adpilot-saas/components/ui/ask-assistant.test.ts (Phase 9).

test("the question quotes the message, collapses whitespace and is capped", () => {
  const q = questionAboutMessage("  Google could\n   not be read.  ");
  assert.match(q, /"Google could not be read\."$/);
  assert.ok(questionAboutMessage("x".repeat(5000)).length < 700);
});

// Phase 9: the SaaS rendered the button only when the drawer had set
// `document.documentElement.dataset.assistant = "1"`, and the drawer listened for the
// button's event. Here the assistant is a PAGE that always exists: the button saves a
// hand-off and navigates there, renders nothing on the assistant page itself, and the
// assistant page takes the hand-off ONCE and sends its question. The tone rule is
// unchanged: only warning and critical (the SaaS "danger") banners get the button.
test("only warnings and errors get the button, and it renders only where an assistant exists", () => {
  const banner = readSourceText("components/polaris/ProblemBanner.tsx");
  assert.match(banner, /const askable = tone === "critical" \|\| tone === "warning";/);
  assert.match(banner, /\{askable \? <AskAssistantButton /);

  const button = readSourceText("components/ui/AskAssistantButton.tsx");
  assert.match(button, /if \(pathname\?\.startsWith\("\/app\/assistant"\)\) return null;/);
  assert.match(button, /saveHandoff\(/);
  assert.match(button, /router\.push\(assistantHref\(from\)\)/);

  const page = readSourceText("components/assistant/AssistantWorkspace.tsx");
  // Comments aside: the header describes what was removed.
  const code = page.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
  assert.match(code, /if \(started\.current\) return;\s*started\.current = true;\s*const taken = takeHandoff\(\);/);
  assert.equal(code.match(/takeHandoff\(/g)?.length, 1, "the hand-off is taken in one place");
  assert.match(code, /question \? send\(question, /);
  // The global event and the page flag the drawer needed are gone.
  assert.doesNotMatch(code, /adpilot:assistant-ask|dataset\.assistant/);
});
