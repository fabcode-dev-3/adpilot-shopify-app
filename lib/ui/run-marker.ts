// A tiny, CLIENT-ONLY marker that a browser-driven run (keyword analysis) was in
// progress. It is written when the run starts and removed when it ends NORMALLY, so
// if the tab was closed or the page left mid-run the marker is still there on the
// next visit — which is how the page knows a run was interrupted and can offer to
// resume it. It stores only a timestamp: no keyword, no figure, nothing from a
// platform. Every storage call is wrapped, because storage can be blocked or full.

const PREFIX = "adpilot:run:";
const EVENT = "adpilot:run-marker";

export function markRunStarted(key: string): void {
  try {
    window.localStorage.setItem(PREFIX + key, String(Date.now()));
    window.dispatchEvent(new Event(EVENT));
  } catch {
    /* storage unavailable: the page just cannot offer to resume */
  }
}

export function clearRunMarker(key: string): void {
  try {
    window.localStorage.removeItem(PREFIX + key);
    window.dispatchEvent(new Event(EVENT));
  } catch {
    /* nothing to clear */
  }
}

export function hasRunMarker(key: string): boolean {
  try {
    return window.localStorage.getItem(PREFIX + key) !== null;
  } catch {
    return false;
  }
}

export function subscribeRunMarker(onChange: () => void): () => void {
  window.addEventListener(EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}
