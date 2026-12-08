import { test } from "node:test";
import assert from "node:assert/strict";

import {
  hasPageAdsAccess,
  META_REQUIRED_SCOPES,
  META_IMPLICIT_SCOPES,
  assertNoIdentityScopes,
  metaScopeParam,
  assessGrantedScopes,
  hasAdsManagement,
  hasPagesAccess,
  describeInsufficientGrant,
  MetaScopeError,
} from "./scopes";

// ── least privilege ─────────────────────────────────────────────────────────

test("exactly the five permissions a Page-backed ad needs are requested, and no more", () => {
  // Three for the account and the pickers, and TWO FOR THE PAGE the ad runs
  // from — without `pages_manage_ads` + `pages_read_engagement`, Meta refuses
  // the creative with #200 / subcode 1487194 (measured 2026-09-24). V8's App
  // Review scope grows with them.
  assert.deepEqual([...META_REQUIRED_SCOPES].sort(), [
    "ads_management",
    "business_management",
    "pages_manage_ads",
    "pages_read_engagement",
    "pages_show_list",
  ]);
  // `ads_read` is subsumed by `ads_management`; asking for both is asking twice.
  assert.equal(META_REQUIRED_SCOPES.includes("ads_read"), false);
});

test("the scope parameter is COMMA-separated — Meta's format, not a space", () => {
  // A space-joined list is silently treated as one unknown permission, and the
  // consent screen then asks for nothing.
  assert.equal(
    metaScopeParam(),
    "ads_management,pages_show_list,business_management,pages_manage_ads,pages_read_engagement",
  );
  assert.equal(metaScopeParam().includes(" "), false);
});

// ── D4's spirit, where its letter is unachievable ───────────────────────────

test("NO IDENTITY SCOPE CAN BE REQUESTED — D4, enforced before a URL exists", () => {
  for (const scope of [
    "email",
    "public_profile",
    "openid",
    "profile",
    "user_birthday",
    "user_friends",
    "user_hometown",
    "instagram_basic",
    "EMAIL",
    "Public_Profile",
  ]) {
    assert.throws(
      () => assertNoIdentityScopes([scope]),
      MetaScopeError,
      `"${scope}" must be refused`,
    );
    // And through the parameter builder, which is what the auth URL calls.
    assert.throws(() => metaScopeParam([scope]), MetaScopeError);
  }
});

test("the `user_` family is refused by PREFIX, so a new member needs no edit", () => {
  assert.throws(() => assertNoIdentityScopes(["user_something_meta_adds_later"]), MetaScopeError);
});

test("the required set itself passes the guard — it is not vacuous", () => {
  assert.doesNotThrow(() => assertNoIdentityScopes(META_REQUIRED_SCOPES));
});

test("the refusal explains WHY, including the public_profile nuance", () => {
  // Someone will be tempted to add `email`. The message has to pre-empt it.
  try {
    assertNoIdentityScopes(["email"]);
    assert.fail("expected a refusal");
  } catch (err) {
    assert.ok(err instanceof Error);
    assert.match(err.message, /no human identity/i);
    assert.match(err.message, /D4/);
    assert.match(err.message, /public_profile/);
  }
});

// ── granted vs requested ────────────────────────────────────────────────────

test("`public_profile` ARRIVING UNREQUESTED IS NOT AN ESCALATION", () => {
  // Meta grants it to every app whether asked or not. Flagging it would make
  // the unexpected-scope signal permanent noise, and that signal has a job.
  const assessment = assessGrantedScopes([...META_REQUIRED_SCOPES, "public_profile"]);
  assert.deepEqual(assessment.unexpected, []);
  assert.equal(assessment.sufficient, true);
  assert.deepEqual(META_IMPLICIT_SCOPES, ["public_profile"]);
});

test("A GENUINELY UNEXPECTED SCOPE IS STILL SURFACED", () => {
  // The signal must survive the exemption above.
  const assessment = assessGrantedScopes([
    ...META_REQUIRED_SCOPES,
    "public_profile",
    "pages_manage_posts",
  ]);
  assert.deepEqual(assessment.unexpected, ["pages_manage_posts"]);
});

test("A NARROWER GRANT IS DETECTED — Meta's consent screen has per-permission toggles", () => {
  // The state Google has no equivalent of: a connect that SUCCEEDS and is
  // still unusable because the merchant unticked one box.
  const assessment = assessGrantedScopes(["ads_management", "public_profile"]);
  assert.equal(assessment.sufficient, false);
  assert.deepEqual(assessment.missing.sort(), [
    "business_management",
    "pages_manage_ads",
    "pages_read_engagement",
    "pages_show_list",
  ]);
  assert.equal(hasAdsManagement(assessment.granted), true);
  assert.equal(hasPagesAccess(assessment.granted), false);
});

test("an empty grant is insufficient and lists everything missing", () => {
  // What the callback records when its `debug_token` call fails: honest, and
  // repaired by a verify rather than by claiming the requested set.
  const assessment = assessGrantedScopes([]);
  assert.equal(assessment.sufficient, false);
  assert.equal(assessment.missing.length, META_REQUIRED_SCOPES.length);
  assert.deepEqual(assessment.granted, []);
});

test("whitespace and duplicates in the granted list do not break the assessment", () => {
  const assessment = assessGrantedScopes([
    " ads_management ",
    "pages_show_list",
    "pages_show_list",
    "business_management",
    " pages_manage_ads",
    "pages_read_engagement",
    "pages_read_engagement",
    "",
  ]);
  assert.equal(assessment.sufficient, true);
  assert.equal(assessment.granted.length, 5);
});

test("the insufficient-grant sentence names the MISSING permissions specifically", () => {
  // "Reconnect and grant everything" is not actionable on a screen with
  // individual toggles.
  const assessment = assessGrantedScopes(["ads_management"]);
  const message = describeInsufficientGrant(assessment);
  assert.match(message, /Pages/i);
  assert.match(message, /Business/i);
  assert.match(message, /unticking one is what/i);

  // And a sufficient grant produces nothing to show.
  assert.equal(describeInsufficientGrant(assessGrantedScopes(META_REQUIRED_SCOPES)), "");
});

// ── THE ROOT CAUSE OF "does not have permission … on that ad account" ────────

test("THE OLD THREE-PERMISSION GRANT IS INSUFFICIENT — it cannot create a Page-backed ad", () => {
  // Exactly the grant the failing workspace held: full MANAGE on the ad account,
  // and no Page permission. Meta validated the campaign and refused the creative.
  const legacy = ["pages_show_list", "ads_management", "business_management", "public_profile"];
  const assessment = assessGrantedScopes(legacy);
  assert.equal(assessment.sufficient, false);
  assert.deepEqual(assessment.missing.sort(), ["pages_manage_ads", "pages_read_engagement"]);
  assert.equal(hasPageAdsAccess(legacy), false);
  assert.match(describeInsufficientGrant(assessment), /run ads from your Page/);
  // Both are needed — one alone is not enough.
  assert.equal(hasPageAdsAccess([...legacy, "pages_manage_ads"]), false);
  assert.equal(hasPageAdsAccess([...legacy, "pages_manage_ads", "pages_read_engagement"]), true);
});

test("the Page permissions are not identity scopes, so requesting them passes the guard", () => {
  assert.doesNotThrow(() => metaScopeParam());
});
