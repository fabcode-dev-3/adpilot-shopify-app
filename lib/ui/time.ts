// PURE: how a timestamp is written. Two forms, and which one a reader sees depends
// on WHERE the page is rendering.
//
//   · UTC  — fixed and unambiguous. Used by the server and for the very first
//            paint in the browser, so both produce the identical string and React
//            reports no hydration mismatch (the failure this project recorded when
//            screens called `toLocaleString()` during render).
//   · LOCAL — the reader's own time zone, swapped in after the page is interactive.
//
// UTC stays as the title (hover text) of a localised time, so the exact instant is
// always one hover away.

export function formatUtcText(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function formatLocalText(iso: string, locale?: string, timeZone?: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone }).format(d);
}
