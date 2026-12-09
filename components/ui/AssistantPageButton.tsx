"use client";

import { usePathname, useRouter } from "next/navigation";
import { capturePageSnapshot } from "@/components/assistant/capture-page";
import { assistantHref, currentAppLocation, saveHandoff } from "@/components/assistant/handoff";

// ─────────────────────────────────────────────────────────────────────────────
// THE "AI Assistant" BUTTON IN THE PAGE TITLE BAR (user request, 2026-12-09), at the top
// right beside the page's other actions ("All campaigns", "Create campaign"). It replaces
// the sidebar item: the assistant is opened from the page the merchant is on.
//
// Same hand-off as `AskAssistantButton` (components/assistant/handoff.ts): it captures THIS
// page (`capturePageSnapshot`) at the moment of the press, saves it with the page's path,
// and opens `/app/assistant?from=<path>`, so the assistant starts on the same campaign or
// screen. No question is sent: the merchant asks their own. The "Use the page I came from"
// switch on the assistant page decides whether the snapshot is sent.
//
// Put it as a DIRECT CHILD of the page's `s-page` (it takes the `secondary-actions` slot,
// which sits left of the primary action). It renders nothing on the assistant page itself.
// ─────────────────────────────────────────────────────────────────────────────

export function AssistantPageButton() {
  const router = useRouter();
  const pathname = usePathname();
  if (pathname?.startsWith("/app/assistant")) return null;

  function open() {
    const from = currentAppLocation();
    saveHandoff({ from, page: capturePageSnapshot() });
    router.push(assistantHref(from));
  }

  return (
    <s-button slot="secondary-actions" icon="chat" onClick={open}>
      AI Assistant
    </s-button>
  );
}
