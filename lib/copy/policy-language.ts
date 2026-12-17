import { isRequiredPerformanceCheck } from "./policy-checks";

// ─────────────────────────────────────────────────────────────────────────────
// THE REVIEW, IN WORDS A MERCHANT ALREADY KNOWS. **PURE.**
//
// The stored verdict is written in the reviewer's own vocabulary —
// `message_match`, `groundedness`, `cta_clarity`, `urgency_integrity`. Those
// are the right names in the prompt, in the retry loop and in the database,
// and they are the wrong names on a screen: a merchant reading "groundedness
// failed" has been told a category, not a problem.
//
// So this module is a PRESENTATION LAYER OVER THE EXISTING VERDICT and nothing
// else. It adds no check, removes no check, and changes no severity. Every key
// it names already exists in `policy-checks.ts`, and the detection that
// produced the verdict is untouched.
//
// ── EACH ENTRY ANSWERS THE TWO QUESTIONS A FLAG RAISES ──
//
// `label`  — what this check is, said plainly.
// `fix`    — what to actually change. Not a restatement of the label: a
//            merchant who already knows the line is flagged needs the next
//            action, not the category again.
//
// ── AN UNKNOWN KEY DEGRADES, IT DOES NOT THROW ──
//
// A check read back out of Mongo is typed `string`, and a key added to the
// reviewer before this map is a key this map has never seen. `describeCheck`
// falls back to the de-underscored key — the exact wording the UI used before
// this module existed — so a new check renders plainly rather than blanking a
// row or crashing a client component.
// ─────────────────────────────────────────────────────────────────────────────

export interface CheckLanguage {
  /** What the check is, in plain words. */
  label: string;
  /** What to change when it fails. Absent when there is nothing generic to say. */
  fix: string | null;
}

const CHECK_LANGUAGE: Record<string, CheckLanguage> = {
  message_match: {
    label: "Matches what people searched for",
    fix: "Work the words someone would actually type into a headline, so the ad answers the search it appears on.",
  },
  specificity: {
    label: "Specific rather than vague",
    fix: "Swap a general phrase for a concrete detail — what you make, who it is for, how long it takes.",
  },
  differentiation: {
    label: "Says why you rather than anyone else",
    fix: "Name something a competitor could not copy into their own ad word for word.",
  },
  cta_clarity: {
    label: "Tells people what to do next",
    fix: "Add a plain instruction such as “Get a quote” or “Book a call”.",
  },
  diversity: {
    label: "Enough variety across the lines",
    fix: "Rewrite the lines that repeat each other so Google has genuinely different options to assemble.",
  },
  benefit_over_feature: {
    label: "Leads with the benefit, not the feature",
    fix: "Say what the customer gets, not what the product is.",
  },
  trust_signal: {
    label: "Gives a reason to trust you",
    fix: "Add something verifiable from your own site — years in business, a guarantee you really offer, a real number.",
  },
  readability: {
    label: "Easy to read at a glance",
    fix: "Shorten the sentence, drop the jargon, and avoid stacking clauses.",
  },
  urgency_integrity: {
    label: "Any urgency is honest",
    fix: "Remove a deadline or scarcity claim unless your site really states it.",
  },
  character_budget: {
    label: "Uses the available space well",
    fix: "Fill more of the character limit with something useful, rather than leaving a headline half empty.",
  },
  groundedness: {
    label: "Backed up by your own website",
    fix: "Either remove the claim, or change it to something your website actually says.",
  },
};

/** The plain-language reading of one stored check key. Never throws. */
export function describeCheck(key: string): CheckLanguage {
  return CHECK_LANGUAGE[key] ?? { label: key.replace(/_/g, " "), fix: null };
}

/**
 * Whether a failed check has to be fixed before launch.
 *
 * Re-exported through this module so a component rendering plain language
 * imports ONE thing rather than reaching into the vocabulary module as well —
 * and, more importantly, so it is still the same predicate the retry loop and
 * the status derivation use. A second copy of that list is the failure
 * `policy-checks.ts` records the reference making.
 */
export { isRequiredPerformanceCheck };

/**
 * What to do about a flagged line, by how serious the reviewer judged it.
 *
 * The reviewer's own `reason` says what is wrong with THIS line and is always
 * shown beside this. This says what to do about it, which the stored verdict
 * does not carry — there is no suggested-replacement field in the schema, and
 * inventing one would mean changing the reviewer, which is out of scope.
 */
export function describeIssueAction(
  severity: string,
  kind: IssueTargetKind = "copy",
): string {
  if (kind === "extension") {
    // EXTENSIONS ARE NOT GATED. `launch-readiness.ts` reports their verdict
    // and deliberately does not block on it, because a campaign is valid with
    // no extensions at all. So this must not tell a merchant the launch is
    // held — what is at risk is the extension, not the campaign.
    return severity === "block"
      ? "Rewrite this extension so it only says what your own website already backs up. Your campaign can still launch — but Google may refuse to show this one."
      : "Worth rewriting next time you edit your extensions. Nothing is held up by it.";
  }
  return severity === "block"
    ? "Rewrite this line so it only claims what your website can back up. The campaign cannot launch while it stands."
    : "Worth rewriting, though it will not stop the campaign launching.";
}

/**
 * The severity badge: what this finding actually COSTS.
 *
 * Stated as impact rather than as a category, because "block" is the
 * reviewer's word for how serious the claim is, not a statement about the
 * launch — and for an extension the two genuinely differ. An ad group's
 * blocking verdict does hold the launch; an extension's does not, so it says
 * what it really risks instead.
 */
export function describeIssueImpact(
  severity: string,
  kind: IssueTargetKind = "copy",
): string {
  if (kind === "extension") {
    return severity === "block" ? "Google may reject this" : "Doesn't block launch";
  }
  return severity === "block" ? "Must change" : "Worth a look";
}

/**
 * The reviewer's own summary, with its RSA vocabulary swapped for extensions.
 *
 * The reviewer only speaks Responsive Search Ad, so `flattenCampaignAssets`
 * hands it the extensions in the headline and description slots and the
 * summary comes back saying "one headline claims…" about a callout. The
 * verdict is right and the noun is not.
 *
 * A DISPLAY-TIME SUBSTITUTION, not a rewrite: only the two slot nouns are
 * touched, so the reviewer's actual finding survives word for word. Its limit
 * is honest — a summary naming both slots becomes "one extension and one
 * extension", which is clumsy and still true, where "one headline" was simply
 * false. Fixing it at the source would mean a second reviewer prompt, which
 * is the drift this flattening exists to avoid.
 */
export function retargetSummaryForExtensions(summary: string): string {
  const swap = (match: string, replacement: string) =>
    match[0] === match[0].toUpperCase()
      ? `${replacement[0].toUpperCase()}${replacement.slice(1)}`
      : replacement;

  return summary
    .replace(/\bheadlines\b/gi, (m) => swap(m, "extensions"))
    .replace(/\bheadline\b/gi, (m) => swap(m, "extension"))
    .replace(/\bdescriptions\b/gi, (m) => swap(m, "extensions"))
    .replace(/\bdescription\b/gi, (m) => swap(m, "extension"));
}

/**
 * What a stored status means for the EXTENSIONS specifically.
 *
 * The shared `POLICY_STATUS_VIEW` blurbs say "this copy" and, for
 * `manual_review`, that "a person has to decide on it" — written for an ad
 * that cannot launch until someone does. Neither is true of an extension, so
 * the two states a merchant actually meets get their own sentence. Any status
 * not named here falls back to the shared blurb.
 */
/**
 * What each extension kind is called, and where it is edited.
 *
 * The anchors point at the extensions editor ALREADY on the ad copy step —
 * the same `AdAssetsPanel` sections a merchant uses normally. Nothing new is
 * opened and nothing is edited from the review itself; this only saves them
 * hunting for which of three sections holds the flagged line.
 */
export const ASSET_KIND_VIEW: Record<
  string,
  { label: string; action: string; href: string }
> = {
  sitelink: {
    label: "Sitelink",
    action: "Edit sitelinks",
    href: "#extensions-sitelinks",
  },
  callout: {
    label: "Callout",
    action: "Edit callouts",
    href: "#extensions-callouts",
  },
  structured_snippet: {
    label: "Structured snippet",
    action: "Edit structured snippets",
    href: "#extensions-snippets",
  },
};

export const EXTENSION_STATUS_BLURB: Record<string, string> = {
  passed:
    "AutoAds AI found no policy problems in your sitelinks, callouts and snippets. Google reviews them again after launch and can still refuse one.",
  manual_review:
    "One or more extensions say something your website does not back up. Your campaign can still launch — Google may simply refuse to show the extensions below, so they are worth fixing first.",
  needs_revision:
    "Your extensions are within Google's rules but could read better. Nothing here holds up the launch.",
};

/**
 * What a review target is called.
 *
 * `copy` is an ad group's own RSA, where `field` means what it says.
 *
 * `extension` is the campaign's sitelinks, callouts and snippets, and there
 * the stored `field` IS NOT WHAT IT LOOKS LIKE. The reviewer takes an RSA —
 * a list of headlines and a list of descriptions — so `flattenCampaignAssets`
 * packs the extensions into those two slots, and `policy-review.ts` only
 * accepts `"headline" | "description"` back. So every extension finding is
 * stored as a headline or a description whatever it actually was, and
 * rendering that literally produced "Headline 6" for a structured snippet.
 *
 * The INDEX is a position in the flattened list, not in any ad. It is still
 * shown because it distinguishes two findings from each other, but it is
 * never dressed up as a headline number — and the flagged text is displayed
 * beside it, which is what actually identifies the line.
 */
export type IssueTargetKind = "copy" | "extension";

/** "Headline 3" / "Description 1" / "Extension line 7" / a set-level finding. */
export function describeIssueTarget(
  field: string,
  index: number,
  kind: IssueTargetKind = "copy",
): string {
  if (kind === "extension") {
    // index -1 is about the whole set, in either mode.
    return index >= 0 ? `Extension line ${index + 1}` : "These extensions as a whole";
  }
  const name = field === "description" ? "Description" : "Headline";
  // index -1 is a finding about the SET, not a line — naming a line there
  // would point a merchant at copy that is fine.
  return index >= 0 ? `${name} ${index + 1}` : "This ad as a whole";
}
