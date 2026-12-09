"use client";

import { usePathname, useRouter } from "next/navigation";
import { questionAboutMessage } from "./ask-assistant";
import { capturePageSnapshot } from "@/components/assistant/capture-page";
import { assistantHref, currentAppLocation, saveHandoff } from "@/components/assistant/handoff";

// ─────────────────────────────────────────────────────────────────────────────
// "Ask the assistant what this means" (Phase 9). Ported from
// ../adpilot-saas/components/ui/AskAssistantButton.tsx; the question is the SaaS's own
// (`questionAboutMessage`, unchanged).
//
// CHANGED (the assistant is a Polaris page, not a drawer over this page):
//   · The SaaS button read the alert's text and fired an event the drawer listened for.
//     Here it reads the message, captures THIS page (`capturePageSnapshot`) at the moment
//     of the press, hands both to `/app/assistant` (`saveHandoff`, one-use, 10 minutes)
//     and navigates there. The assistant page sends the question, with the page only if
//     the merchant leaves "use the page I came from" on.
//   · The message is `text` when given, else the text of the `s-banner` the button sits in
//     (its heading + body), read at the press — the same "read the alert you are on" rule.
//   · Inside a modal: navigating away unmounts it, and `useAdminModal` hides an
//     admin-hosted modal that is unmounted while showing — the SaaS closed the dialog
//     through its own cancel path; this is the Polaris equivalent.
//   · Put it as a DIRECT CHILD of a warning/critical `s-banner` (it takes the banner's
//     `secondary-actions` slot). Info/success banners get none, as in the SaaS. It renders
//     nothing on the assistant page itself.
// ─────────────────────────────────────────────────────────────────────────────

const LABEL = "Ask the assistant what this means";

function bannerText(button: Element): string {
  const banner = button.closest("s-banner");
  if (!banner) return "";
  const heading = banner.getAttribute("heading") ?? "";
  const body = ((banner as HTMLElement).innerText ?? banner.textContent ?? "").replace(LABEL, "");
  return `${heading} ${body}`.replace(/\s+/g, " ").trim();
}

export function AskAssistantButton({ text }: { text?: string }) {
  const router = useRouter();
  const pathname = usePathname();
  if (pathname?.startsWith("/app/assistant")) return null;

  function ask(event: Event & { currentTarget: Element }) {
    const message = (text ?? bannerText(event.currentTarget)).trim();
    if (!message) return;
    const from = currentAppLocation();
    saveHandoff({ from, question: questionAboutMessage(message), page: capturePageSnapshot() });
    router.push(assistantHref(from));
  }

  return (
    <s-button slot="secondary-actions" variant="tertiary" icon="chat" onClick={ask}>
      {LABEL}
    </s-button>
  );
}
