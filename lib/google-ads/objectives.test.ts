import { test } from "node:test";
import assert from "node:assert/strict";

import {
  usesConversionBidding,
  biddingStrategyFor,
  objectiveAvailability,
  objectiveOptions,
  defaultObjectiveFor,
  CONVERSION_HEALTH_UNKNOWN,
  type ConversionHealth,
} from "./objectives";
import { CAMPAIGN_OBJECTIVE_VALUES } from "../domain/vocabulary";

const CONFIGURED: ConversionHealth = { state: "configured", biddableActionCount: 2, hasRecentData: true };

// ── the mapping ─────────────────────────────────────────────────────────────

test("SALES AND LEADS PRODUCE THE IDENTICAL BIDDING STRATEGY", () => {
  // The Google Ads API has no lead-specific bidding strategy, so a second
  // branch would be two spellings of one behaviour, free to drift. What differs
  // is which conversion actions the ACCOUNT counts.
  assert.equal(biddingStrategyFor("sales"), "MAXIMIZE_CONVERSIONS");
  assert.equal(biddingStrategyFor("leads"), "MAXIMIZE_CONVERSIONS");
  assert.equal(biddingStrategyFor("sales"), biddingStrategyFor("leads"));
});

test("website_traffic maps to TARGET_SPEND (Maximize Clicks)", () => {
  assert.equal(biddingStrategyFor("website_traffic"), "TARGET_SPEND");
});

test("every objective has a strategy, and the two sets agree", () => {
  for (const objective of CAMPAIGN_OBJECTIVE_VALUES) {
    const strategy = biddingStrategyFor(objective);
    assert.ok(strategy === "MAXIMIZE_CONVERSIONS" || strategy === "TARGET_SPEND", objective);
    // App promotion is the ONE deliberate exception: it bids
    // MAXIMIZE_CONVERSIONS for installs, but is not gated on the account's web
    // conversion actions — Google counts app installs without one.
    // Local store visits is the same deliberate exception (Performance Max
    // supports only maximize_conversions; it is not web-conversion gated).
    if (objective === "app_promotion" || objective === "local_store_visits") {
      assert.equal(strategy, "MAXIMIZE_CONVERSIONS");
      assert.equal(usesConversionBidding(objective), false);
      continue;
    }
    assert.equal(
      usesConversionBidding(objective),
      strategy === "MAXIMIZE_CONVERSIONS",
      `${objective}: usesConversionBidding disagrees with the mapping`,
    );
  }
});

// ── the gate, and "a failed read is never a finding" ────────────────────────

test("website_traffic IS NEVER GATED — it is the objective that always works", () => {
  for (const health of [
    CONFIGURED,
    { state: "none" } as ConversionHealth,
    { state: "not_configured" } as ConversionHealth,
    CONVERSION_HEALTH_UNKNOWN,
  ]) {
    const verdict = objectiveAvailability("website_traffic", health);
    assert.equal(verdict.available, true, health.state);
    assert.equal(verdict.reason, null);
  }
});

test("sales and leads are offered when the account genuinely has conversions", () => {
  for (const objective of ["sales", "leads"] as const) {
    const verdict = objectiveAvailability(objective, CONFIGURED);
    assert.equal(verdict.available, true);
    assert.equal(verdict.reason, null);
  }
});

test("`none` IS the one finding — the read succeeded and the account has none", () => {
  const verdict = objectiveAvailability("sales", { state: "none" });
  assert.equal(verdict.available, false);
  assert.match(verdict.reason ?? "", /no conversion action/i);
  // It names the fix, and it names the fallback.
  assert.match(verdict.reason ?? "", /Website traffic/i);
});

test("A FAILED READ NEVER CLAIMS THE ACCOUNT HAS NO CONVERSIONS", () => {
  // The canonical rule, at the exact point it is easiest to break: refusing
  // Sales because the read failed must not be worded as a fact about the
  // merchant's account.
  for (const state of ["not_configured", "unknown"] as const) {
    for (const objective of ["sales", "leads"] as const) {
      const verdict = objectiveAvailability(objective, { state });
      assert.equal(verdict.available, false, `${state}/${objective}`);
      const reason = verdict.reason ?? "";

      assert.match(reason, /could not/i, reason);
      // It must NOT assert the absence of conversion tracking.
      assert.equal(
        /has no conversion|no conversion action set up|is not set up/i.test(reason),
        false,
        `"${reason}" reads as a finding about the account`,
      );
    }
  }

  // And it says so explicitly for the read-failure case.
  assert.match(
    objectiveAvailability("sales", { state: "unknown" }).reason ?? "",
    /not a finding about the account/i,
  );
  assert.match(
    objectiveAvailability("sales", { state: "not_configured" }).reason ?? "",
    /Nothing has been concluded/i,
  );
});

test("`configured` with NO RECENT DATA is refused, distinctly from `none`", () => {
  // An account can have a conversion action receiving nothing, which is the
  // state that makes maximize_conversions spend with nothing to optimize toward.
  const verdict = objectiveAvailability("sales", {
    state: "configured",
    biddableActionCount: 1,
    hasRecentData: false,
  });
  assert.equal(verdict.available, false);
  assert.match(verdict.reason ?? "", /has not recorded a conversion recently/i);
  // Distinct wording from the `none` case, so the merchant's next action differs.
  assert.notEqual(verdict.reason, objectiveAvailability("sales", { state: "none" }).reason);
});

test("`hasRecentData` UNDEFINED does not read as false", () => {
  // Absence is not a finding here either: a health object that did not report
  // recency must not be treated as "no recent conversions".
  const verdict = objectiveAvailability("sales", { state: "configured", biddableActionCount: 1 });
  assert.equal(verdict.available, true);
});

// ── the invariant every availability answer in this project holds ───────────

test("`reason` IS NON-NULL EXACTLY ON THE UNAVAILABLE ANSWERS", () => {
  // The invariant the reference's own test asserts and this project keeps
  // everywhere: a disabled control can never render with nothing explaining it.
  const states: ConversionHealth[] = [
    CONFIGURED,
    { state: "configured", biddableActionCount: 1, hasRecentData: false },
    { state: "none" },
    { state: "not_configured" },
    { state: "unknown" },
  ];

  for (const health of states) {
    for (const objective of CAMPAIGN_OBJECTIVE_VALUES) {
      const verdict = objectiveAvailability(objective, health);
      assert.equal(
        verdict.reason === null,
        verdict.available,
        `${objective}/${health.state}: reason and available disagree`,
      );
      if (!verdict.available) {
        assert.ok((verdict.reason ?? "").length > 40, `${objective}/${health.state}: reason too thin`);
      }
    }
  }
});

test("objectiveOptions returns EVERY objective, so the UI can disable with a reason", () => {
  const options = objectiveOptions({ state: "none" });
  assert.equal(options.length, CAMPAIGN_OBJECTIVE_VALUES.length);
  assert.deepEqual(
    options.map((o) => o.objective).sort(),
    [...CAMPAIGN_OBJECTIVE_VALUES].sort(),
  );
  // On an account with no web conversion action, exactly the objectives that
  // need none are available: Website traffic, and App promotion (Google counts
  // installs on an App campaign without one).
  assert.deepEqual(
    options.filter((o) => o.availability.available).map((o) => o.objective).sort(),
    ["app_promotion", "local_store_visits", "website_traffic", "youtube_reach"],
  );
  for (const option of options) {
    assert.ok(option.label.length > 3);
  }
});

// ── the default ─────────────────────────────────────────────────────────────

test("THE DEFAULT OBJECTIVE IS ALWAYS ONE THAT CANNOT BE REFUSED", () => {
  // A pre-selection that the merchant is then refused would look helpful and be
  // wrong on any account without conversion tracking.
  for (const type of ["rsa", "shopping", "pmax"] as const) {
    const objective = defaultObjectiveFor(type);
    for (const health of [
      { state: "none" } as ConversionHealth,
      { state: "unknown" } as ConversionHealth,
      { state: "not_configured" } as ConversionHealth,
      CONFIGURED,
    ]) {
      assert.equal(
        objectiveAvailability(objective, health).available,
        true,
        `default for ${type} is refused when health is ${health.state}`,
      );
    }
  }
});

test("the default is NOT derived from the campaign type (§1)", () => {
  // A businessKind- or type-derived default would be the start of exactly the
  // branching §1 forbids.
  assert.equal(defaultObjectiveFor("rsa"), defaultObjectiveFor("shopping"));
  assert.equal(defaultObjectiveFor("shopping"), defaultObjectiveFor("pmax"));
});

test("the Google objectives AutoAds AI cannot build yet are SHOWN, never storable", async () => {
  const { UPCOMING_GOOGLE_OBJECTIVES } = await import("./objectives");
  // App promotion, Local store visits and YouTube left this list when each was
  // built (2026-12-02). The list stays, empty, for the next one.
  assert.deepEqual(UPCOMING_GOOGLE_OBJECTIVES.map((o) => o.label), []);
  for (const upcoming of UPCOMING_GOOGLE_OBJECTIVES) {
    // Not in the stored list, so no build can be saved under one by accident.
    assert.equal((CAMPAIGN_OBJECTIVE_VALUES as readonly string[]).includes(upcoming.key), false);
    assert.ok(upcoming.reason.length > 20, `${upcoming.key} needs a stated reason`);
  }
});

test("the wizard shows the upcoming Google objectives as DISABLED options", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync("components/campaigns/CreateCampaignWizard.tsx", "utf8");
  assert.match(src, /UPCOMING_GOOGLE_OBJECTIVES\.map\(\(upcoming\) => \(\{[\s\S]*?available: false/);
});

test("Performance Max always bids for conversions, whatever the objective", () => {
  for (const objective of ["website_traffic", "leads", "sales"] as const) {
    assert.equal(biddingStrategyFor(objective, "pmax"), "MAXIMIZE_CONVERSIONS");
  }
  // Search keeps its own mapping.
  assert.equal(biddingStrategyFor("website_traffic", "rsa"), "TARGET_SPEND");
});
