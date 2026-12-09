import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readSourceText } from "../testing/source-scan";
import { classifyGoogleError, GOOGLE_REFUSED_ERROR, googleRefusedError, refusalCodesOf, UNKNOWN_GOOGLE_ERROR } from "./error-details";

test("a 400 Google refusal is marked as a refusal", () => {
  assert.equal(GOOGLE_REFUSED_ERROR.googleRefused, true);
  assert.equal(GOOGLE_REFUSED_ERROR.code, "unknown");
  assert.equal(GOOGLE_REFUSED_ERROR.requiresReconnect, false);
  assert.match(GOOGLE_REFUSED_ERROR.message, /did not accept it/);
  assert.doesNotMatch(GOOGLE_REFUSED_ERROR.message, /could not be read/);
  // The classifier itself is unchanged: an unnamed reason is still the generic unknown.
  assert.equal(classifyGoogleError({ error: { status: "WEIRD" } }), UNKNOWN_GOOGLE_ERROR);
  assert.equal(UNKNOWN_GOOGLE_ERROR.googleRefused, undefined);
});

test("only an HTTP 400 with an unnamed reason becomes a refusal", () => {
  const api = readFileSync("lib/google-ads/api.ts", "utf8");
  assert.match(api, /response\.status === 400 && classified === UNKNOWN_GOOGLE_ERROR/);
});

test("the launch check tells 'Google refused' from 'the check did not finish'", () => {
  const route = readFileSync("app/api/pipelines/[pipelineId]/launch/route.ts", "utf8"); // Phase 7: re-pointed (S3)
  assert.match(route, /couldNotCheck: !googleRefused/);
  const modal = readFileSync("components/campaigns/LaunchReviewModal.tsx", "utf8");
  assert.match(modal, /Google's check did not finish/);
});

// Phase 9: the assistant is a page, not a drawer over the dialog. The SaaS button closed
// the `<dialog>` it sat in through the dialog's own cancel path; here it NAVIGATES AWAY
// (hand-off saved first), which unmounts the modal, and `useAdminModal` hides an
// admin-hosted modal that is unmounted while showing — exactly once, through the same
// `hideModal` path. The button itself never closes a modal (that would desync its state).
test("Ask the assistant closes the dialog it sits in, through the dialog's own cancel path", () => {
  const src = readSourceText("components/ui/AskAssistantButton.tsx");
  assert.match(src, /saveHandoff\(\{[\s\S]*?\}\);\s*router\.push\(assistantHref\(from\)\)/, "the hand-off is saved, then the button navigates away");
  assert.doesNotMatch(src, /\.close\(\)|hideOverlay|shopify\.modal|new Event\("cancel"/, "the button never closes a modal itself");
  const hook = readSourceText("components/polaris/useAdminModal.ts");
  assert.match(
    hook,
    /useEffect\(\(\) => \{\s*const el = ref\.current;\s*return \(\) => \{\s*if \(!shownRef\.current\) return;\s*shownRef\.current = false;\s*hideModal\(id, el\);\s*\};\s*\}, \[id, ref\]\);/,
    "a modal unmounted while showing is hidden in the admin, once",
  );
});

const body = {
  error: {
    status: "INVALID_ARGUMENT",
    message: "campaign 'Shopify Dev' is invalid",
    details: [{ errors: [{ errorCode: { campaignError: "DUPLICATE_CAMPAIGN_NAME" }, message: "echoes data" }, { errorCode: { x: "SOME_OTHER_CODE" } }] }],
  },
};

test("the refusal shows Google's reason: enum names only, explained when known, never its prose", () => {
  const codes = refusalCodesOf(body);
  assert.deepEqual(codes, ["DUPLICATE_CAMPAIGN_NAME", "SOME_OTHER_CODE"]);
  const c = googleRefusedError(codes);
  assert.match(c.message, /already exists on the Google Ads account/);
  assert.match(c.message, /SOME_OTHER_CODE/);
  assert.doesNotMatch(c.message, /Shopify Dev|echoes/);
  assert.equal(googleRefusedError([]), GOOGLE_REFUSED_ERROR);
});

test("free text cannot pass as a reason code", () => {
  assert.deepEqual(refusalCodesOf({ error: { details: [{ errors: [{ errorCode: { a: "has spaces in it", b: "lower" } }] }] } }), []);
});

test("a refusal says what to change: a fix for known reasons, generic steps for the rest", () => {
  const known = googleRefusedError(["DUPLICATE_CAMPAIGN_NAME"]);
  assert.match(known.refusalFixes?.[0] ?? "", /Rename the campaign/);
  assert.equal(known.refusalFixes?.length, 1, "no generic filler when every reason is understood");

  const mixed = googleRefusedError(["TOO_LONG", "NEVER_SEEN_CODE"]);
  assert.match(mixed.refusalFixes?.join(" ") ?? "", /Shorten your headlines/);
  assert.match(mixed.refusalFixes?.join(" ") ?? "", /Ask the assistant/);

  assert.ok((GOOGLE_REFUSED_ERROR.refusalFixes?.length ?? 0) >= 2, "even an unnamed refusal gets steps");
});

test("the launch check returns the fixes and the modal shows them under 'What you can change'", () => {
  assert.match(readFileSync("app/api/pipelines/[pipelineId]/launch/route.ts", "utf8"), /fixes:/); // Phase 7: re-pointed (S3)
  assert.match(readFileSync("components/campaigns/LaunchReviewModal.tsx", "utf8"), /What you can change/);
});
