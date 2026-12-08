// PURE and client-safe: builds the body the ad copy PUT takes when a suggested
// fix is APPLIED. Replaces exactly one line and sends the whole arrays, as the
// copy editors do, so the same validator and edited-line protection apply.

export interface LineFix {
  field: "headline" | "description";
  index: number;
  /** The text the suggestion was made about. */
  original: string;
  replacement: string;
}

export type ApplyResult =
  | { ok: true; body: { headlines: string[]; descriptions: string[] } }
  | { ok: false; reason: string };

export function buildApplyBody(
  headlines: readonly string[],
  descriptions: readonly string[],
  fix: LineFix,
): ApplyResult {
  const list = fix.field === "headline" ? headlines : descriptions;
  // The saved line must still be the one the suggestion was about. If it changed
  // in the meantime, applying would overwrite someone's newer edit.
  if (list[fix.index] !== fix.original) {
    return { ok: false, reason: "This line changed since the suggestion was made. Ask for a new suggestion." };
  }
  const next = list.map((line, i) => (i === fix.index ? fix.replacement : line));
  return {
    ok: true,
    body: {
      headlines: fix.field === "headline" ? next : [...headlines],
      descriptions: fix.field === "description" ? next : [...descriptions],
    },
  };
}

/**
 * If the saved line a finding was about has since been CHANGED, returns what it
 * reads now; otherwise null. A finding quotes the text it was raised on, so a
 * saved line that no longer matches means the finding describes wording that is
 * gone — it is shown as fixed rather than as an open problem. A line that no
 * longer exists is not "fixed", so it returns null.
 */
export function fixedLineOf(
  issue: { field: string; index: number; text: string },
  headlines: readonly string[],
  descriptions: readonly string[],
): string | null {
  if (issue.index < 0 || !issue.text) return null;
  const list = issue.field === "headline" ? headlines : issue.field === "description" ? descriptions : null;
  const now = list?.[issue.index];
  return now !== undefined && now !== issue.text ? now : null;
}

export interface FixProgress {
  total: number;
  fixed: number;
  open: number;
}

/** How many of a verdict's findings are line-level fixes already applied. */
export function fixProgress(
  issues: readonly { field: string; index: number; text: string }[],
  headlines: readonly string[],
  descriptions: readonly string[],
): FixProgress {
  const fixed = issues.filter((issue) => fixedLineOf(issue, headlines, descriptions) !== null).length;
  return { total: issues.length, fixed, open: issues.length - fixed };
}

/**
 * What the status badge should say, given fixes applied since the review.
 *
 * Findings that were fixed by editing a line are no longer problems — but nothing
 * has REVIEWED the new wording, so the badge never says "passed". When EVERY
 * finding was fixed it reads "Fixes applied — re-check to confirm"; when some
 * remain it keeps the stored status and shows the count fixed. Returns null when
 * nothing was fixed, so callers keep the stored status exactly as it was.
 */
export function statusAfterFixes(
  status: string,
  progress: FixProgress,
): { label: string; tone: "info" | null; note: string } | null {
  if (progress.fixed === 0 || status === "passed") return null;
  if (progress.open === 0) {
    return {
      label: "Fixes applied — re-check to confirm",
      tone: "info",
      note: "Every flagged line was replaced. Run the review again to have the new wording checked.",
    };
  }
  return {
    label: "",
    tone: null,
    note: `${progress.fixed} of ${progress.total} flagged lines fixed — ${progress.open} still open.`,
  };
}
