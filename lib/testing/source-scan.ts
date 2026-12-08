import { readFileSync } from "node:fs";
import { relative, sep } from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers for SOURCE-SCANNING tests, so they mean the same thing on every OS.
//
// Ported SaaS tests compare repo paths with literals like "lib/queue/enqueue.ts" and
// match source text with `\n` regexes. On Windows `path.slice(...)` / `relative(...)`
// yield `lib\queue\enqueue.ts`, and a CRLF checkout puts `\r\n` in the text, so those
// tests failed there (or, worse, passed while checking nothing). Added in Phase 4 at the
// user's request; behaviour on Linux/macOS with LF files is unchanged.
// ─────────────────────────────────────────────────────────────────────────────

/** A repo-relative path with `/` separators on every OS. */
export function repoRel(root: string, full: string): string {
  return relative(root, full).split(sep).join("/");
}

/** A file's text with CRLF / CR line endings normalised to LF. */
export function readSourceText(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
}
