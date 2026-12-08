"use client";

// Ported UNCHANGED from ../adpilot-saas/components/ui/useUnsavedChangesWarning.ts (Phase 7).
// It draws nothing (two listeners and the browser's own confirm), so Rule 1 is not touched.
import { useEffect } from "react";

// ─────────────────────────────────────────────────────────────────────────────
// "YOU HAVE UNSAVED CHANGES" — ONE LISTENER FOR THE WHOLE PAGE.
//
// A page can hold several editors at once (one card per ad group), each with its
// own dirty flag. If each registered its own listener a merchant leaving the page
// would be asked the same question once per card. So editors only REGISTER here
// and a single pair of listeners runs while at least one is dirty.
//
// Two ways out of a page are covered, because they are two different events:
//   · closing the tab, reloading or typing another address → `beforeunload`
//     (the browser shows its own generic prompt; the text cannot be customised);
//   · clicking an in-app link, which Next handles WITHOUT a page unload, so
//     `beforeunload` never fires → a capturing click listener asks first.
// The browser's own Back button is not intercepted.
//
// Same-page links (a hash on this path) and links that open a new tab leave the
// page as it is, so they are not questioned.
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_MESSAGE = "You have unsaved changes on this page. Leave without saving?";

// Each registered editor may bring its own wording (a running job is not "unsaved
// changes"); the most recently registered one is the one asked.
const dirtyOwners = new Map<symbol, string>();
const currentMessage = (): string => [...dirtyOwners.values()].pop() ?? DEFAULT_MESSAGE;
let installed = false;

function onBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  // Required by some browsers to trigger the prompt.
  event.returnValue = "";
}

function onClickCapture(event: MouseEvent) {
  if (event.defaultPrevented || event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  // CHANGED (Phase 7): Polaris links are `s-link` / `s-button` / `s-clickable` with an
  // `href` attribute (their real anchor is inside a shadow root), so the link is found on
  // the event's composed path rather than with `closest("a[href]")`.
  const LINK_TAGS = new Set(["A", "S-LINK", "S-BUTTON", "S-CLICKABLE"]);
  const anchor = event
    .composedPath()
    .find((node): node is Element => node instanceof Element && LINK_TAGS.has(node.tagName) && node.hasAttribute("href"));
  if (!anchor) return;
  const linkTarget = anchor.getAttribute("target");
  if ((linkTarget && linkTarget !== "_self" && linkTarget !== "auto") || anchor.hasAttribute("download")) return;

  let url: URL;
  try {
    url = new URL(anchor.getAttribute("href") ?? "", window.location.href);
  } catch {
    return;
  }
  // Another origin is a real navigation and `beforeunload` already covers it.
  if (url.origin !== window.location.origin) return;
  if (url.pathname === window.location.pathname && url.search === window.location.search) return;

  if (!window.confirm(currentMessage())) {
    event.preventDefault();
    event.stopPropagation();
  }
}

function install() {
  if (installed) return;
  installed = true;
  window.addEventListener("beforeunload", onBeforeUnload);
  document.addEventListener("click", onClickCapture, true);
}

function uninstall() {
  if (!installed) return;
  installed = false;
  window.removeEventListener("beforeunload", onBeforeUnload);
  document.removeEventListener("click", onClickCapture, true);
}

/** Registers this component as having unsaved work while `dirty` is true. */
export function useUnsavedChangesWarning(dirty: boolean, message: string = DEFAULT_MESSAGE): void {
  useEffect(() => {
    if (!dirty) return;
    const owner = Symbol("unsaved");
    dirtyOwners.set(owner, message);
    install();
    return () => {
      dirtyOwners.delete(owner);
      if (dirtyOwners.size === 0) uninstall();
    };
  }, [dirty, message]);
}
