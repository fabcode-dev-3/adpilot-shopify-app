import { test } from "node:test";
import assert from "node:assert/strict";

import {
  requireGeoTarget,
  isValidGeoTarget,
  geoTargetResourceName,
  geoTargetName,
  isKnownGeoTarget,
  GeoTargetRequiredError,
  GEO_TARGET_OPTIONS,
  countryFlagEmoji,
} from "./geo";

// ─────────────────────────────────────────────────────────────────────────────
// THE REGRESSION TEST FOR ONE OF THE WORST BUGS IN EITHER REFERENCE PROJECT.
//
// `google-adsPilot` resolved a Search campaign's location as
// `input.locationCode ?? DATAFORSEO_LOCATION_CODE ?? 2840`, and its launch
// route never passed one — so every Search campaign it launched was
// geo-targeted at whatever country that env var named, or at the United States,
// regardless of the market the merchant chose. It did not fail. It spent.
// ─────────────────────────────────────────────────────────────────────────────

test("A MISSING GEO TARGET RAISES — IT IS NEVER DEFAULTED", () => {
  for (const missing of [null, undefined, "", "   "]) {
    assert.throws(
      () => requireGeoTarget(missing, "Search"),
      GeoTargetRequiredError,
      `${JSON.stringify(missing)} must raise, not default`,
    );
  }
});

test("no country code is ever returned for an absent input", () => {
  // The property that matters, stated directly: there is no input for which
  // this function invents a market. Includes the two the reference defaulted to.
  for (const missing of [null, undefined, "", "  ", 0, -1, Number.NaN]) {
    let returned: number | null = null;
    try {
      returned = requireGeoTarget(missing as never, "Search");
    } catch {
      // expected
    }
    assert.equal(returned, null, `${JSON.stringify(missing)} produced ${returned}`);
  }
});

test("the raise message explains WHY there is no default", () => {
  // A refusal a developer will be tempted to "fix" with a fallback needs to
  // carry its own reasoning.
  try {
    requireGeoTarget(null, "Search");
    assert.fail("expected a raise");
  } catch (err) {
    assert.ok(err instanceof Error);
    assert.match(err.message, /never defaulted/i);
    assert.match(err.message, /does not fail, it spends/i);
    assert.match(err.message, /Search/);
  }
});

test("a valid code is returned unchanged, and a numeric string is accepted", () => {
  // A form posts strings; coercing at the boundary beats a Number() per call site.
  assert.equal(requireGeoTarget(2356, "Search"), 2356);
  assert.equal(requireGeoTarget("2356", "Search"), 2356);
  assert.equal(requireGeoTarget(" 2356 ", "Search"), 2356);
});

test("a non-integer, zero or negative code is REFUSED, not coerced", () => {
  for (const bad of [0, -1, 1.5, "1.5", "abc", "2356abc", Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => requireGeoTarget(bad as never, "Search"),
      GeoTargetRequiredError,
      `${JSON.stringify(bad)} should be refused`,
    );
  }
});

test("isValidGeoTarget is the non-throwing form and agrees with the raiser", () => {
  for (const input of [null, undefined, "", 0, -1, 1.5, 2356, "2840"]) {
    let raised = false;
    try {
      requireGeoTarget(input as never, "check");
    } catch {
      raised = true;
    }
    assert.equal(isValidGeoTarget(input as never), !raised, JSON.stringify(input));
  }
});

test("the resource name has Google's exact shape and validates its input", () => {
  assert.equal(geoTargetResourceName(2356), "geoTargetConstants/2356");
  assert.throws(() => geoTargetResourceName(0), GeoTargetRequiredError);
});

// ── the picker list is a convenience, not a gate ────────────────────────────

test("an UNKNOWN code is still valid to use — the list does not gate a launch", () => {
  // The merchant who needs Wolverhampton specifically must not be blocked
  // because our short list does not carry it.
  const unlisted = 1007751;
  assert.equal(isKnownGeoTarget(unlisted), false);
  assert.equal(requireGeoTarget(unlisted, "Search"), unlisted);
  assert.equal(isValidGeoTarget(unlisted), true);
});

test("an unknown code has NO display name, rather than a fake one", () => {
  // Null, not "Unknown": rendering "Unknown" beside a perfectly working target
  // suggests something is wrong when nothing is. The caller shows the number.
  assert.equal(geoTargetName(1007751), null);
  assert.equal(geoTargetName(2356), "India");
});

test("the picker list is well-formed and has no duplicates", () => {
  assert.ok(GEO_TARGET_OPTIONS.length >= 5);
  const codes = new Set<number>();
  for (const option of GEO_TARGET_OPTIONS) {
    assert.ok(Number.isInteger(option.code) && option.code > 0, option.name);
    assert.equal(codes.has(option.code), false, `duplicate code ${option.code}`);
    codes.add(option.code);
    assert.match(option.countryCode, /^[A-Z]{2}$/, option.name);
    assert.ok(option.name.length > 1);
    // Every listed code must satisfy the validator, or the picker would offer
    // an option the launch then refuses.
    assert.equal(requireGeoTarget(option.code, "picker"), option.code);
  }
});



// ── the picker's flags ──────────────────────────────────────────────────────

test("every offered market has a country code that draws a flag", () => {
  // The picker labels each row with a flag built from this code. A market whose
  // code is missing or malformed renders with no flag rather than a wrong one —
  // but it should not happen at all, so the list is checked rather than the
  // fallback being relied on.
  for (const option of GEO_TARGET_OPTIONS) {
    assert.match(option.countryCode, /^[A-Z]{2}$/, `${option.name} has no ISO code`);
    assert.notEqual(countryFlagEmoji(option.countryCode), "", `${option.name} draws no flag`);
  }
});

test("a missing or malformed country code draws NOTHING, never a wrong flag", () => {
  assert.equal(countryFlagEmoji(null), "");
  assert.equal(countryFlagEmoji(undefined), "");
  assert.equal(countryFlagEmoji(""), "");
  assert.equal(countryFlagEmoji("USA"), "");
  assert.equal(countryFlagEmoji("1A"), "");
  // Lower case is a real code wearing the wrong case, and is accepted.
  assert.equal(countryFlagEmoji("us"), countryFlagEmoji("US"));
});

test("the ISO code is what makes a market findable by code, not just by name", () => {
  // The combobox searches the hint as well as the label, so "GB" must find the
  // United Kingdom — which does not contain its own code in its name.
  const uk = GEO_TARGET_OPTIONS.find((o) => o.name === "United Kingdom");
  assert.equal(uk?.countryCode, "GB");
  assert.ok(!uk!.name.toUpperCase().includes("GB"));
});
