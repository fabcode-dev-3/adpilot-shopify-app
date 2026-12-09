// Ported UNCHANGED from ../adpilot-saas/components/ui/ask-assistant.ts (Phase 9).
// Pure and client-safe: the question sent when someone asks the assistant about a
// message on the page. Lives in a .ts file so it can be tested directly.

const MAX_QUOTED_CHARS = 500;

/** The question sent for a message: its own words, quoted, and a request for next steps. */
export function questionAboutMessage(text: string): string {
  const quoted = text.replace(/\s+/g, " ").trim().slice(0, MAX_QUOTED_CHARS);
  return `Explain this message in plain words and tell me exactly what I should do next: "${quoted}"`;
}
