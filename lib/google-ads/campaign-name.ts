// ─────────────────────────────────────────────────────────────────────────────
// THE STORED CAMPAIGN NAME, AS SOMETHING A MERCHANT SHOULD READ. **PURE.**
//
// ── WHY THE NAME HAS A UUID IN IT AT ALL ──
//
// `defaultCampaignName` builds `<label> [pipeline <id>]`, and the id is not
// decoration: it is what makes the name DETERMINISTIC, which is what lets the
// launch reconcile find a campaign a previous attempt created and adopt it
// instead of creating a second one on the same budget. Removing it from the
// name Google is sent would turn the atomic batch's one weakness into a
// guaranteed double-spend. So the marker stays in the database and on the
// account, and this is where it stops being shown.
//
// ── THIS IS PRESENTATION, AND IT IS ONE-WAY ──
//
// Nothing here is ever written back. A name that has been through this must
// never be sent to Google, compared against a reconcile read, or persisted —
// the value that does those jobs is the stored one. The two live in the same
// directory precisely because a change to the marker's shape has to change both
// in the same edit; a display helper three folders away would silently stop
// matching and quietly start showing merchants a UUID again.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The `[pipeline <id>]` marker, anywhere in the name and in any case.
 *
 * Deliberately NOT anchored to the end. `relaunchCampaignName` appends
 * ` (relaunch N)` AFTER the marker, so an end-anchored pattern would match
 * nothing on every relaunched campaign — exactly the class of bug this project
 * has recorded three times now (a digit-stripped brand filter, a `100%` check
 * whose `\b` could never fire, a booking path that could not match its own CTA):
 * a pattern that cannot match is a rule that silently does not exist.
 *
 * The id itself is matched loosely (anything but a bracket) rather than as a
 * UUID: a merchant must never be shown the marker just because the id was
 * shaped unexpectedly.
 */
const PIPELINE_MARKER = /\s*\[pipeline\s+[^\]]*\]\s*/gi;

/**
 * What to call this campaign on screen.
 *
 * @param storedName  `Campaign.campaignName` — the name that is really on the
 *                    account. Never modified, only read.
 * @param fallback    Something to show when the stored name is nothing BUT the
 *                    marker, which happens when a build was created with no
 *                    label. Usually the pipeline's own name.
 *
 * FALLS BACK RATHER THAN LEAKING. The tempting shortcut is "if stripping leaves
 * nothing, show the original" — which would put the UUID back on screen in the
 * one case the merchant has the least context to interpret it.
 */
export function displayCampaignName(
  storedName: string | null | undefined,
  fallback?: string | null,
): string {
  const stripped = (storedName ?? "").replace(PIPELINE_MARKER, " ").replace(/\s+/g, " ").trim();
  if (stripped) return stripped;

  const fallbackName = (fallback ?? "").replace(PIPELINE_MARKER, " ").replace(/\s+/g, " ").trim();
  if (fallbackName) return fallbackName;

  return "Untitled campaign";
}

/**
 * What to call a campaign in a LIST ROW.
 *
 * ── A REMOVED ROW IS ABOUT THE BUILD, NOT THE DEAD CAMPAIGN ──
 *
 * Two names exist for one thing and they drift the moment a merchant renames a
 * build: `Campaign.campaignName` is what was really on the account, and
 * `Pipeline.name` is what the build is called now. While a campaign is live the
 * first one wins — it is what is serving, and the build cannot be renamed
 * anyway, because the route refuses an edit on a live build.
 *
 * Once Google has confirmed the campaign is REMOVED, that reverses. The campaign
 * is gone, the build is editable again, and every control on the row — Edit,
 * Delete, Relaunch — acts on the BUILD. A row headed with the deleted
 * campaign's old name above an Edit dialog showing the new one is the same
 * thing wearing two names, and the one it shows is the one that no longer
 * exists. So the build's name wins.
 *
 * NOTHING IS INVENTED BY THIS. The dead campaign's real name and its Google id
 * are still shown where they are a decision rather than a label — on the
 * campaign's own overview and in the relaunch review, where a merchant is
 * choosing whether to replace it.
 */
export function campaignRowName(input: {
  /** `Campaign.campaignName` — what was really on the account. */
  storedCampaignName: string | null | undefined;
  /** `Pipeline.name` — what the build is called now. Absent if it is gone. */
  buildName: string | null | undefined;
  /** Google has CONFIRMED the campaign is removed. Never a guess. */
  removed: boolean;
}): string {
  const buildName = (input.buildName ?? "").trim();
  if (input.removed && buildName) return buildName;
  return displayCampaignName(input.storedCampaignName, input.buildName);
}

/** True when a name still carries the marker — used by tests, not by the UI. */
export function hasPipelineMarker(name: string | null | undefined): boolean {
  // `test` on a /g regex is stateful (`lastIndex`), so it is reset rather than
  // shared: the second call on the same string would otherwise return false.
  PIPELINE_MARKER.lastIndex = 0;
  return PIPELINE_MARKER.test(name ?? "");
}
