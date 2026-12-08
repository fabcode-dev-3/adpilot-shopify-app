import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MICROS_PER_UNIT,
  SANITY_MIN_MINOR_UNITS,
  UnsupportedCurrencyError,
  minorUnitExponent,
  isSupportedCurrency,
  microsToMinorUnits,
  checkDailyBudget,
} from "./budget";

// ─────────────────────────────────────────────────────────────────────────────
// BUDGET CONVERSION — the most expensive class of bug this product can ship.
//
// The reference project's `toMinorUnits` is a flat `× 100`. For a JPY ad
// account that sends a budget ONE HUNDRED TIMES larger than the merchant asked
// for, and it is invisible in a single-tenant app pinned to one INR account.
// These tests exist to make that specific mistake unshippable here.
// ─────────────────────────────────────────────────────────────────────────────

test("A ZERO-DECIMAL CURRENCY IS NOT ×100 — the reference's bug, asserted", () => {
  // ¥5,000/day. A flat ×100 would send 500,000 — the exact 100× overspend.
  assert.equal(microsToMinorUnits(5_000 * MICROS_PER_UNIT, "JPY"), 5_000);
  assert.equal(microsToMinorUnits(5_000 * MICROS_PER_UNIT, "KRW"), 5_000);
  assert.equal(microsToMinorUnits(1_000 * MICROS_PER_UNIT, "VND"), 1_000);
});

test("a two-decimal currency converts to cents/paise", () => {
  assert.equal(microsToMinorUnits(500 * MICROS_PER_UNIT, "INR"), 50_000);
  assert.equal(microsToMinorUnits(10 * MICROS_PER_UNIT, "USD"), 1_000);
  assert.equal(microsToMinorUnits(1 * MICROS_PER_UNIT, "EUR"), 100);
});

test("a three-decimal currency converts by 1000 — wrong by 10× if defaulted", () => {
  assert.equal(microsToMinorUnits(5 * MICROS_PER_UNIT, "KWD"), 5_000);
  assert.equal(microsToMinorUnits(3 * MICROS_PER_UNIT, "BHD"), 3_000);
});

test("the exponents are exactly 0 / 2 / 3 and nothing is defaulted", () => {
  assert.equal(minorUnitExponent("JPY"), 0);
  assert.equal(minorUnitExponent("USD"), 2);
  assert.equal(minorUnitExponent("OMR"), 3);
});

test("AN UNKNOWN CURRENCY IS REFUSED, NEVER GUESSED AT TWO DECIMALS", () => {
  // The whole point of the allow-list. A currency nobody has checked is a
  // currency whose exponent we would be inventing.
  for (const code of ["ZZZ", "XYZ", "", "   ", "BTC"]) {
    assert.throws(() => minorUnitExponent(code), UnsupportedCurrencyError, `${code} must refuse`);
    assert.equal(isSupportedCurrency(code), false);
  }
});

test("the refusal explains the cost, so nobody 'fixes' it by defaulting", () => {
  try {
    minorUnitExponent("ZZZ");
    assert.fail("expected a refusal");
  } catch (err) {
    assert.ok(err instanceof UnsupportedCurrencyError);
    assert.equal(err.currencyCode, "ZZZ");
    assert.match(err.message, /factor of 10 or 100/);
    // It names the file to edit, with the condition — the ISO exponent being
    // CONFIRMED, not assumed.
    assert.match(err.message, /lib\/meta-ads\/budget\.ts/);
  }
});

test("currency codes are trimmed and case-insensitive, but never invented", () => {
  assert.equal(minorUnitExponent(" inr "), 2);
  assert.equal(minorUnitExponent("jpy"), 0);
  assert.equal(isSupportedCurrency(null), false);
  assert.equal(isSupportedCurrency(undefined), false);
});

test("A FRACTIONAL OR NEGATIVE MICRO AMOUNT IS REFUSED, NOT ROUNDED", () => {
  // A fractional micro reaching here means a caller computed a budget wrong.
  // Rounding it hides that at the exact point where money is decided.
  assert.throws(() => microsToMinorUnits(1_500.5, "USD"), RangeError);
  assert.throws(() => microsToMinorUnits(-1_000_000, "USD"), RangeError);
  assert.throws(() => microsToMinorUnits(Number.NaN, "USD"), RangeError);
  assert.throws(() => microsToMinorUnits(Number.POSITIVE_INFINITY, "USD"), RangeError);
});

test("conversion has no floating-point drift at awkward amounts", () => {
  // ₹333.33/day and $0.07/day — the shapes where a ×/÷ chain accumulates error.
  assert.equal(microsToMinorUnits(333_330_000, "INR"), 33_333);
  assert.equal(microsToMinorUnits(70_000, "USD"), 7);
  assert.equal(microsToMinorUnits(1, "USD"), 0);
});

// ── the verdict form, used by the launch gate ───────────────────────────────

test("checkDailyBudget returns a verdict rather than throwing", () => {
  const ok = checkDailyBudget(500 * MICROS_PER_UNIT, "INR");
  assert.deepEqual(ok, { ok: true, minorUnits: 50_000, reason: null });
});

test("AN UNKNOWN ACCOUNT CURRENCY IS ITS OWN STATED REFUSAL, NOT A CRASH", () => {
  for (const currency of [null, undefined, "", "  "]) {
    const verdict = checkDailyBudget(500 * MICROS_PER_UNIT, currency);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.minorUnits, null);
    assert.match(verdict.reason ?? "", /currency is not known/);
    // It says what to DO about it.
    assert.match(verdict.reason ?? "", /Re-select the ad account/);
  }
});

test("an unsupported currency's verdict carries the explaining message", () => {
  const verdict = checkDailyBudget(500 * MICROS_PER_UNIT, "ZZZ");
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason ?? "", /does not know how many decimal places/);
});

test("a budget below the SANITY floor is refused BEFORE anything is created", () => {
  // Catching it here turns a Graph rejection mid-launch — after a campaign
  // already exists — into a refusal with nothing created.
  const verdict = checkDailyBudget(1, "USD");
  assert.equal(verdict.ok, false);
  assert.equal(verdict.minorUnits, 0);
  assert.match(verdict.reason ?? "", /too small for Meta to accept/);
});

test("THE FLOOR DOES NOT CLAIM TO BE META'S REAL PER-CURRENCY MINIMUM", () => {
  // It is a sanity check, and the message must not present it as Meta's
  // published figure — that is a documentation fact this codebase has not
  // verified, and stating it would be fabricating a precision we lack.
  const reason = checkDailyBudget(1, "USD").reason ?? "";
  assert.match(reason, /Meta enforces a minimum daily budget per currency/);
  assert.doesNotMatch(reason, new RegExp(String(SANITY_MIN_MINOR_UNITS)));
});

test("exactly at the floor is accepted — the boundary is not off by one", () => {
  const verdict = checkDailyBudget(SANITY_MIN_MINOR_UNITS * 10_000, "USD");
  assert.equal(verdict.ok, true);
  assert.equal(verdict.minorUnits, SANITY_MIN_MINOR_UNITS);
});

test("the floor applies in minor units, so a zero-decimal currency is not blocked at ¥100", () => {
  // ¥100/day is 100 minor units in JPY and passes; $1.00 is also 100. The
  // check is on the CONVERTED amount, which is the only comparable number.
  assert.equal(checkDailyBudget(100 * MICROS_PER_UNIT, "JPY").ok, true);
  assert.equal(checkDailyBudget(1 * MICROS_PER_UNIT, "USD").ok, true);
});
