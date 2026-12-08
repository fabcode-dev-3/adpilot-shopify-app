import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readSourceText } from "../../../lib/testing/source-scan";

import { resolveCopySurface } from "../../../lib/copy/copy-surface";
import { missingCopyMessage } from "./messages";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD COPY SCREEN: ONE CARD PER AD GROUP.
//
// The rule that decides which screen a campaign gets is pure and is tested as
// a function. Everything else here is a SOURCE SCAN, which is what this project
// uses for UI properties — the same technique the Meta connection panel and the
// keywords step use. What a scan can prove is exactly what matters here: that
// every request carries an `adGroupId`, that no card reaches for campaign-level
// copy, that nothing re-derives a rule the server already decided, and that the
// review is never fired automatically.
// ─────────────────────────────────────────────────────────────────────────────

// Ported from the SaaS `components/campaigns/adcopy/ad-copy-ui.test.ts` (Phase 7). Phase 7:
// sources are read with `readSourceText` (LF on any OS); the page is
// `app/app/pipelines/[pipelineId]/ad-copy/page.tsx`; URLs are `/api/pipelines/...` and
// `/app/pipelines/...` with no workspace id (S3); markup facts are re-stated in Polaris.
// Each adapted assertion carries its own "Phase 7:" note.
// Same call shape as `readFileSync(path, "utf8")`; the encoding argument is ignored (always UTF-8).
const readFileSync = (...args: [path: string, encoding?: string]): string => readSourceText(args[0]);

const CARD = readFileSync("components/campaigns/adcopy/AdGroupCopyCard.tsx", "utf8");
const WORKSPACE = readFileSync("components/campaigns/adcopy/AdGroupCopyWorkspace.tsx", "utf8");
const POLICY = readFileSync("components/campaigns/adcopy/GroupPolicyReviewPanel.tsx", "utf8");
const PAGE = readFileSync(
  "app/app/pipelines/[pipelineId]/ad-copy/page.tsx",
  "utf8",
);
const LEGACY_PANEL = readFileSync("components/campaigns/PolicyReviewPanel.tsx", "utf8");
const BUILD_WORKSPACE = readFileSync("components/campaigns/GoogleBuildWorkspace.tsx", "utf8");

/** Comments say what the code must not do; only the code is scanned. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

// ── which screen a campaign gets ────────────────────────────────────────────

test("a campaign with per-group copy gets the GROUP screen", () => {
  assert.equal(
    resolveCopySurface({
      groupCopyCount: 2,
      campaignHasCopy: false,
      adGroupCount: 2,
      campaignType: "rsa",
    }),
    "group",
  );
  // Even if campaign-level copy also exists — the backend already treats this
  // campaign as group-based, so the campaign editor would edit text the launch
  // does not send.
  assert.equal(
    resolveCopySurface({
      groupCopyCount: 1,
      campaignHasCopy: true,
      adGroupCount: 3,
      campaignType: "rsa",
    }),
    "group",
  );
});

test("A LEGACY BUILD KEEPS ITS OWN EDITOR — campaign copy and no group copy", () => {
  assert.equal(
    resolveCopySurface({
      groupCopyCount: 0,
      campaignHasCopy: true,
      adGroupCount: 4,
      campaignType: "rsa",
    }),
    "campaign",
  );
});

test("a fresh Search build with a grouped plan starts in the GROUP model", () => {
  // Otherwise nothing could ever become group-based: the backend derives its
  // mode from rows that only the group screen can create.
  assert.equal(
    resolveCopySurface({
      groupCopyCount: 0,
      campaignHasCopy: false,
      adGroupCount: 3,
      campaignType: "rsa",
    }),
    "group",
  );
});

test("with no ad groups planned there is nothing to write per group", () => {
  assert.equal(
    resolveCopySurface({
      groupCopyCount: 0,
      campaignHasCopy: false,
      adGroupCount: 0,
      campaignType: "rsa",
    }),
    "campaign",
  );
});

test("SHOPPING AND PERFORMANCE MAX NEVER GET THE GROUP SCREEN", () => {
  for (const campaignType of ["shopping", "pmax"]) {
    assert.equal(
      resolveCopySurface({
        groupCopyCount: 5,
        campaignHasCopy: false,
        adGroupCount: 5,
        campaignType,
      }),
      "campaign",
      campaignType,
    );
  }
});

// ── every request names the ad group ────────────────────────────────────────

test("GENERATE, REGENERATE AND SAVE ALL ADDRESS ONE `adGroupId`", () => {
  assert.match(
    code(CARD),
    // Phase 7: no workspace segment in the URL (S3).
    /const base = `\/api\/pipelines\/\$\{pipelineId\}\/ad-groups\/\$\{adGroupId\}\/copy`/,
  );
  // Save is a PUT to that base; generate is a POST to `${base}/generate`.
  assert.match(code(CARD), /fetch\(base, \{\s*method: "PUT"/);
  assert.match(code(CARD), /fetch\(`\$\{base\}\/generate`, \{\s*method: "POST"/);
  // Regenerating one half reuses the same route with a `field`.
  assert.match(code(CARD), /body: JSON\.stringify\(field \? \{ field \} : \{\}\)/);
});

test("THE CARD NEVER CALLS A CAMPAIGN-LEVEL COPY ROUTE", () => {
  const source = code(CARD);
  // `…/pipelines/{id}/copy` without an ad group would be the campaign's ad.
  assert.ok(!/pipelines\/\$\{pipelineId\}\/copy`/.test(source));
  assert.ok(!source.includes("adCopy"));
  assert.ok(!source.includes("CopyPanel"));
});

test("each card previews ITS OWN copy, never a shared campaign ad", () => {
  const source = code(CARD);
  // The preview reads this card's local state, and its URL falls back to the
  // campaign's landing page only when the group has none of its own.
  assert.match(source, /<AdPreview\s+headlines=\{headlines\}\s+descriptions=\{descriptions\}/);
  assert.match(source, /landingPageUrl=\{finalUrl \?\? campaignLandingPage\}/);
});

test("the card reuses the shared editor rather than restating the limits", () => {
  assert.match(code(CARD), /import \{ AssetGroup \} from "\.\.\/GoogleBuildWorkspace"/);
  assert.match(code(BUILD_WORKSPACE), /export function AssetGroup\(/);
  // No second set of character limits in the card.
  assert.ok(!/= 30\b/.test(code(CARD)));
  assert.ok(!/= 90\b/.test(code(CARD)));
});

// ── groups are independent ──────────────────────────────────────────────────

test("EDITING ONE GROUP CANNOT ALTER ANOTHER — the container holds no copy state", () => {
  const source = code(WORKSPACE);
  // The container owns which card is open, plus the progress of "write all" (a
  // confirmation flag, the running position and its result). None of it is copy.
  assert.match(source, /const \[openId, setOpenId\] = useState/);
  const names = [...source.matchAll(/const \[(\w+), set\w+\] = useState/g)].map((m) => m[1]);
  assert.deepEqual([...names].sort(), ["confirming", "openId", "run", "runResult"]);
  // It never holds headlines or descriptions of its own.
  assert.ok(!/setHeadlines|setDescriptions/.test(source));
});

test("each card is keyed by its ad group, so React cannot reuse one group's state for another", () => {
  assert.match(code(WORKSPACE), /key=\{group\.adGroupId\}/);
});

test("the cards render from a LIST — multiple groups render independently", () => {
  assert.match(code(WORKSPACE), /groups\.map\(\(group\) => \(/);
  assert.match(code(WORKSPACE), /<AdGroupCopyCard/);
});

// ── the policy review ───────────────────────────────────────────────────────

test("POLICY REVIEW IS NEVER AUTOMATIC — no effect, no call on mount or save", () => {
  const source = code(POLICY);
  assert.ok(!source.includes("useEffect"), "a review that runs on mount is not explicit");
  // COUNTED BY ENDPOINT, not by `fetch(`. The panel now also SAVES edited copy
  // inline, which is a second fetch and not a second review — counting bare
  // `fetch(` calls would have made adding any request here look like an
  // automatic review.
  const reviewCalls = source.match(/copy\/policy-review/g) ?? [];
  assert.equal(reviewCalls.length, 1);
  assert.match(source, /onClick=\{\(\) => void runReview\(\)\}/);
  // Every caller of it is a click — there is no other trigger in the file.
  const triggers = source.match(/void runReview\(\)/g) ?? [];
  assert.equal(triggers.length, (source.match(/onClick=\{\(\) => void runReview\(\)\}/g) ?? []).length);
  // And the card never triggers it after generating or saving.
  assert.ok(!code(CARD).includes("policy-review"));
});

test("the review uses the EXISTING manual endpoint", () => {
  assert.match(
    code(POLICY),
    // Phase 7: no workspace segment in the URL (S3).
    /\/api\/pipelines\/\$\{pipelineId\}\/copy\/policy-review/,
  );
  assert.match(code(POLICY), /method: "POST"/);
});

test("EACH GROUP'S VERDICT IS SHOWN SEPARATELY, and the assets separately again", () => {
  const source = code(POLICY);
  assert.match(source, /groups\.map\(\(group\) => \{/);
  // The extensions row renders whenever there is an `assets` view at all —
  // it reports "nothing approved yet" rather than vanishing, so its status is
  // visible on a campaign that has not approved an extension.
  assert.match(source, /\{assets \? \(/);
  assert.match(source, /Campaign extensions/);
});

test("UNREVIEWED AND STALE ARE DISTINCT STATES, and neither is shown as a failure", () => {
  const source = code(POLICY);
  // Phase 7: the neutral badge tone is Polaris `neutral` (the SaaS Badge called it `outline`).
  assert.match(source, /unreviewed: \{\s*label: "Not reviewed",\s*tone: "neutral"/);
  assert.match(source, /stale: \{\s*label: "Out of date",\s*tone: "warning"/);
  // A stale verdict is not rendered as the current one.
  assert.match(source, /group\.freshness === "unreviewed" \? null : \(/);
});

test("a STALE verdict's status badge is withheld on the card too", () => {
  // Showing "no problems found" beside "out of date" would assert something
  // about text that has since changed.
  assert.match(code(CARD), /reviewFreshness === "current" \? \(/);
});

test("THE PANEL INVENTS NO POLICY RULE — the words come from the shared map", () => {
  assert.match(code(POLICY), /POLICY_STATUS_VIEW\[/);
  assert.match(code(LEGACY_PANEL), /export const POLICY_STATUS_VIEW/);
  assert.match(code(POLICY), /PolicyVerdict/);
  // No second required/advisory list in the group panel.
  assert.ok(!code(POLICY).includes("REQUIRED_PERFORMANCE_CHECK_KEYS"));
});

test("a client component renders no locale-formatted date", () => {
  // The recorded hydration trap: `toLocaleString()` produces one string on the
  // server and another in the browser, on a page whose buttons need hydration.
  for (const source of [CARD, WORKSPACE, POLICY]) {
    assert.ok(!code(source).includes("toLocaleString"));
  }
  // Times go through `LocalTime`, which renders fixed UTC on the server and the
  // first client paint (so there is no mismatch) and the reader's zone afterwards.
  assert.match(code(POLICY), /<LocalTime iso=/);
});

// ── the page wires it, and keeps legacy ─────────────────────────────────────

test("the page picks the surface with the shared rule, not an inline condition", () => {
  assert.match(code(PAGE), /resolveCopySurface\(\{/);
  assert.match(code(PAGE), /surface === "group" \?/);
});

test("LEGACY IS STILL MOUNTED — both the campaign editor and its policy panel", () => {
  const source = code(PAGE);
  assert.match(source, /<CopyPanel/);
  assert.match(source, /<PolicyReviewPanel/);
  // And they are the ELSE branch, never rendered beside the group screen.
  const groupAt = source.indexOf("<AdGroupCopyWorkspace");
  const copyPanelAt = source.indexOf("<CopyPanel");
  assert.ok(groupAt > 0 && copyPanelAt > groupAt, "the legacy editor is not behind the branch");
});

test("campaign-wide ASSETS are rendered once, outside the per-group cards", () => {
  assert.match(code(PAGE), /<AdAssetsPanel/);
  assert.ok(!code(CARD).includes("AdAssetsPanel"), "assets must not be duplicated per group");
  assert.ok(!code(WORKSPACE).includes("AdAssetsPanel"));
});

test("THE ORDER IS COPY → ASSETS → NEGATIVES → REVIEW", () => {
  const source = code(PAGE);
  const copyAt = Math.min(
    ...[source.indexOf("<AdGroupCopyWorkspace"), source.indexOf("<CopyPanel")].filter((i) => i > 0),
  );
  const assetsAt = source.indexOf("<AdAssetsPanel");
  const reviewAt = Math.min(
    ...[source.indexOf("<GroupPolicyReviewPanel"), source.indexOf("<PolicyReviewPanel")].filter(
      (i) => i > 0,
    ),
  );
  assert.ok(copyAt < assetsAt, "ad copy must come before the extensions");
  assert.ok(assetsAt < reviewAt, "the review judges everything above it and must come last");
});

test("the page reuses the existing launch control and re-derives no readiness", () => {
  const source = code(PAGE);
  assert.match(source, /<LaunchControl/);
  // No second readiness rule in the UI — the modal reads the server's.
  assert.ok(!source.includes("reviewLaunch("));
  assert.ok(!source.includes("hasBlockers"));
  for (const client of [CARD, WORKSPACE, POLICY]) {
    assert.ok(!code(client).includes("reviewLaunch"));
    assert.ok(!code(client).includes("assembleLaunchPlan"));
  }
});

test("the group screen reads each group's OWN stored copy, with no campaign fallback", () => {
  const source = code(PAGE);
  assert.match(source, /copyByGroupId\.get\(String\(group\._id\)\)/);
  assert.match(source, /initialHeadlines: \[\.\.\.headlines\]/);
  // The group rows never fall back to `adCopy`.
  assert.ok(!/initialHeadlines: adCopy/.test(source));
  assert.ok(!/headlines: own\?\.headlines \?\? adCopy/.test(source));
});

test("keywords shown on a card come from the SHARED grouping rule", () => {
  // So the searches a card says its ad answers are the ones the launch will
  // actually put in that ad group.
  assert.match(code(PAGE), /groupKeywordsForLaunch\(/);
  assert.match(code(PAGE), /bucketed\.get\(group\.name\)/);
});

// ── regressions from the browser QA pass ────────────────────────────────────

test("THE 'STILL HAVE NO AD COPY' SENTENCE IS SPACED CORRECTLY", () => {
  // Rendered as "still haveno ad copy" in the browser: JSX dropped the space
  // between an expression and the text following it on the next line. Built as
  // one string now, so the spacing cannot depend on where lines wrap.
  assert.equal(
    missingCopyMessage(2).startsWith("2 ad groups still have no ad copy. Every ad group needs"),
    true,
    missingCopyMessage(2),
  );
  assert.equal(
    missingCopyMessage(1).startsWith("1 ad group still has no ad copy."),
    true,
    missingCopyMessage(1),
  );
  // No doubled or missing spaces anywhere in it.
  for (const n of [1, 2, 7]) {
    assert.ok(!/ {2}/.test(missingCopyMessage(n)), `double space at ${n}`);
    // The exact shape of the bug: the verb running into the next word.
    assert.ok(!/\b(have|has)(?![ s])/.test(missingCopyMessage(n)), `run-on at ${n}`);
    assert.match(missingCopyMessage(n), / no ad copy\. /);
  }
});

test("the group panel renders NO locale-formatted date, including via the shared verdict", () => {
  // The reused `PolicyVerdict` formats its own date with `toLocaleString()`.
  // On this screen that both DUPLICATED the UTC line beneath it and brought
  // back the locale hydration mismatch, so the date is withheld from it here
  // and only the attempt count comes through.
  const verdictProps = code(POLICY).match(/<PolicyVerdict[\s\S]*?\/>/g) ?? [];
  assert.ok(verdictProps.length >= 2, "expected the group and asset verdicts");
  for (const usage of verdictProps) {
    assert.match(usage, /checkedAt=\{null\}/, `a PolicyVerdict still renders its own date: ${usage}`);
  }
});

test("A CARD HEADER STACKS ON A PHONE, so the group name is not squeezed out", () => {
  // At 390px the two nowrap status badges took nearly the whole row: the name
  // disappeared and "4 keywords · 15 headlines" wrapped one word per line.
  // Phase 7: the Tailwind `flex-col … sm:flex-row` header is a Polaris `s-grid` with a
  // container query: ONE column (stacked) by default, name + badges side by side only once
  // the container is wide enough — the same rule, in Polaris terms.
  const source = code(CARD);
  assert.match(source, /<s-clickable onClick=\{onToggle\}[\s\S]*?<s-query-container>\s*<s-grid gridTemplateColumns="@container \(inline-size > \d+px\) 1fr auto, 1fr"/);
  // The badges are never forced beside the name unconditionally (no fixed two-column header).
  assert.ok(
    !/<s-clickable onClick=\{onToggle\}[\s\S]*?<s-grid gridTemplateColumns="1fr auto"/.test(
      source.slice(0, source.indexOf("{open ? (")),
    ),
    "the card header is unconditionally side by side again",
  );
});

test("the policy rows stack on a phone for the same reason", () => {
  // Phase 7: the same container-query rule (stacked by default, side by side when wide),
  // and no raw button rows.
  const source = code(POLICY);
  assert.match(source, /const ROW_COLUMNS = "@container \(inline-size > \d+px\) 1fr auto, 1fr"/);
  assert.equal((source.match(/gridTemplateColumns=\{ROW_COLUMNS\}/g) ?? []).length, 2);
  assert.ok(!/<button/.test(source));
});

// ── the way back to the step before ─────────────────────────────────────────

test("THE AD COPY STEP LINKS BACK TO KEYWORDS, and the route it names exists", () => {
  const page = code(PAGE);
  // A Search campaign links back to keywords; an App campaign has no keywords
  // and links back to the campaign instead.
  // Phase 7: there is no PageHeader `backLink` prop; the page computes `backLink` and
  // renders it as the s-page's secondary action. URLs are /app/... (S3).
  assert.match(page, /const backLink =/);
  assert.match(page, /label: "Back to keywords"/);
  // App, Local store visits and YouTube have no keywords: they link back to the campaign.
  assert.match(page, /isApp \|\| isLocal \|\| isYoutube\s*\?\s*\{ label: "Back to campaign"/);
  assert.match(page, /href: `\/app\/pipelines\/\$\{pipelineId\}\/keywords`/);
  // A string scan cannot prove the link lands on a page rather than a 404 —
  // the same half the create-wizard test had to close by reading the disk.
  assert.ok(
    existsSync("app/app/pipelines/[pipelineId]/keywords/page.tsx"),
    "the ad copy step links back to a keywords route that does not exist",
  );
});

test("the back link is a LINK, not a second launch-style action", () => {
  // It carries no click handler of its own: it navigates (href), and it cannot save,
  // generate or submit anything on the way out.
  // Phase 7: the SaaS `PageHeader` <Link> + ArrowLeftIcon is an `s-button` with
  // `href={backLink.href}` and `icon="arrow-left"` in the s-page's secondary-actions slot.
  const block = /<s-button slot="secondary-actions"[^>]*href=\{backLink\.href\}[^>]*>/.exec(code(PAGE))?.[0] ?? "";
  assert.ok(block.length > 0, "the back link was not found");
  assert.match(block, /icon="arrow-left"/);
  assert.ok(!/onClick/.test(block), "the back link does something other than navigate");
});

test("the page renders exactly one back link, from `backLink`, with no default elsewhere", () => {
  // Phase 7: the SaaS asserted the shared PageHeader made `backLink` optional with no
  // default, so no other page grew one. With no shared header, the equivalent fact is local:
  // this page renders one back action and it is driven only by the computed `backLink`.
  const page = code(PAGE);
  assert.equal((page.match(/slot="secondary-actions"[^>]*href=\{backLink\.href\}/g) ?? []).length, 1);
  assert.equal((page.match(/\{backLink\.label\}/g) ?? []).length, 1);
});

// ── fixing a flagged line where it is reported ──────────────────────────────

test("THE REVIEW CAN EDIT AND SAVE THE COPY IT FLAGGED, without leaving the page", () => {
  const source = code(POLICY);
  // Editable lines, and a save that goes through the AD COPY STEP'S OWN route
  // — same validator, same edited-index protection, same refusal wording.
  // Phase 7: TextInput → Polaris `s-text-field`; no workspace segment in the URL (S3).
  assert.match(source, /<s-text-field/);
  assert.match(source, /\/api\/pipelines\/\$\{pipelineId\}\/ad-groups\/\$\{adGroupId\}\/copy/);
  assert.match(source, /method: "PUT"/);
  // It sends the WHOLE array, as that route requires.
  assert.match(source, /headlines: draftHeadlines/);
  assert.match(source, /descriptions: draftDescriptions/);
});

test("the flagged text stays visible, with what is wrong and what to change", () => {
  const source = code(POLICY);
  // The reviewer's own sentence about the line, and the generic next action.
  assert.match(source, /\{issue\.reason\}/);
  assert.match(source, /describeIssueAction\(issue\.severity\)/);
  // The line itself is the input's value, so it is on screen and editable.
  assert.match(source, /value=\{line\}/);
});

test("SAVING DOES NOT SILENTLY RE-REVIEW — re-check stays a separate click", () => {
  const source = code(POLICY);
  // PINNED TO THE PROP'S ACTUAL VALUE. The first version of this was
  // `/onSaved.*runReview/s` — a dotAll match across the whole file, which
  // finds any `onSaved` and any later `runReview` and would have failed
  // whatever the callback did.
  assert.match(source, /onSaved=\{\(\) => router\.refresh\(\)\}/);
  // `save()` itself ends at the refresh; it never calls the review.
  const save = /async function save\(\)[\s\S]*?\n {2}\}/.exec(source)?.[0] ?? "";
  assert.ok(save.length > 0, "the save function was not found");
  assert.ok(!save.includes("runReview"), "saving triggers a review by itself");
  assert.ok(!save.includes("policy-review"), "saving calls the review endpoint");
  assert.match(source, /Re-check/);
  // Phase 7: s-button has no `loadingLabel`; the label switches while `loading`.
  assert.match(source, /busy \? "Re-checking…" : "Re-check"/);
});

test("a merchant is told to save before re-checking, because the review reads storage", () => {
  assert.match(code(POLICY), /Save before re-checking/);
});

test("the server's own refusal is shown verbatim rather than the copy being shortened", () => {
  const source = code(POLICY);
  assert.match(source, /body\?\.error \?\? "That copy could not be saved\."/);
  assert.match(source, /setProblems\(body\?\.problems \?\? \[\]\)/);
  // Nothing here truncates a line a merchant wrote.
  assert.ok(!/\.slice\(0,\s*MAX_/.test(source), "the fixer is shortening copy");
});
