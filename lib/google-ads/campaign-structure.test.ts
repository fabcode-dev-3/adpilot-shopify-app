import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildLaunchPlan,
  isSendablePlan,
  defaultCampaignName,
  defaultBudgetName,
  MAX_OPERATIONS_PER_BATCH,
  type LaunchPlanInput,
  type PlanAdGroup,
} from "./campaign-plan";
import { prepareKeywords } from "../keywords/match-types";
import {
  emptyPartition,
  hasPartition,
  validatePartition,
  listingCriterionCount,
  googleListingDimension,
  normalizePartition,
} from "./listing-groups";
import {
  LANGUAGE_OPTIONS,
  defaultLanguages,
  describeLanguageChoice,
  languageForIso,
  normalizeLanguages,
} from "./languages";
import { GEO_TARGET_OPTIONS, resolveGeoTarget, resolveCountryCode } from "./geo";

const CUSTOMER = "1234567890";
const PIPELINE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function group(name: string, overrides: Partial<PlanAdGroup> = {}): PlanAdGroup {
  return {
    name,
    finalUrl: null,
    keywords: prepareKeywords([{ text: `${name} keyword`, matchType: "exact" }]).accepted.map(
      (keyword) => ({ ...keyword, adGroupName: name }),
    ),
    headlines: ["Headline one", "Headline two", "Headline three"],
    descriptions: ["A description that is long enough", "A second description here"],
    ...overrides,
  };
}

function input(overrides: Partial<LaunchPlanInput> = {}): LaunchPlanInput {
  return {
    customerId: CUSTOMER,
    pipelineId: PIPELINE,
    campaignType: "rsa",
    objective: "website_traffic",
    campaignName: defaultCampaignName(PIPELINE, "Candles"),
    budgetName: defaultBudgetName(PIPELINE),
    budgetDailyMicros: 500_000_000,
    locationCode: 2356,
    adGroups: [group("Soy candles")],
    finalUrl: "https://example.com/candles",
    ...overrides,
  };
}

function opsOfKind(plan: ReturnType<typeof buildLaunchPlan>, key: string) {
  return plan.body.mutateOperations
    .filter((entry) => key in entry)
    .map((entry) => (entry as Record<string, Record<string, unknown>>)[key].create as Record<string, unknown>);
}

// ── several ad groups, each complete ────────────────────────────────────────

test("EVERY AD GROUP GETS ITS OWN KEYWORDS AND ITS OWN AD", () => {
  const plan = buildLaunchPlan(
    input({ adGroups: [group("Soy candles"), group("Beeswax candles")] }),
  );
  const groups = opsOfKind(plan, "adGroupOperation");
  const ads = opsOfKind(plan, "adGroupAdOperation");
  assert.equal(groups.length, 2);
  assert.equal(ads.length, 2);
  // Each ad is attached to ITS OWN group's temp name, not to the first one.
  assert.equal(ads[0].adGroup, groups[0].resourceName);
  assert.equal(ads[1].adGroup, groups[1].resourceName);
  assert.notEqual(groups[0].resourceName, groups[1].resourceName);
});

test("TEMP IDS ARE UNIQUE ACROSS THE WHOLE BATCH — a reuse fails every operation", () => {
  const plan = buildLaunchPlan(
    input({
      adGroups: [group("A"), group("B"), group("C")],
      assets: [
        { kind: "callout", calloutText: "Free delivery" },
        { kind: "callout", calloutText: "Made by hand" },
      ],
      languageCodes: [1000, 1023],
      additionalLocationCodes: [2840],
    }),
  );
  const names = JSON.stringify(plan.body).match(/customers\/1234567890\/[a-zA-Z]+\/-\d+/g) ?? [];
  const unique = new Set(names);
  assert.ok(names.length > 5);
  assert.equal(unique.size, new Set([...unique]).size);
  // Every distinct temp NUMBER is used by exactly one resource.
  const numbers = [...unique].map((name) => name.split("/").pop());
  assert.equal(new Set(numbers).size, numbers.length);
});

test("A DUPLICATE AD GROUP NAME IS REFUSED — Google rejects the whole batch for one", () => {
  const plan = buildLaunchPlan(input({ adGroups: [group("Candles"), group("candles ")] }));
  assert.equal(isSendablePlan(plan), false);
  const problem = plan.problems.find((p) => p.kind === "duplicate_ad_group");
  assert.ok(problem);
  assert.match(problem.message, /rejects the whole batch/);
});

test("an ad group's own landing page wins, and the campaign's is the fallback", () => {
  const plan = buildLaunchPlan(
    input({
      adGroups: [
        group("Own page", { finalUrl: "https://example.com/soy" }),
        group("No page", { finalUrl: null }),
      ],
    }),
  );
  const ads = opsOfKind(plan, "adGroupAdOperation");
  assert.deepEqual((ads[0].ad as Record<string, unknown>).finalUrls, ["https://example.com/soy"]);
  assert.deepEqual((ads[1].ad as Record<string, unknown>).finalUrls, [
    "https://example.com/candles",
  ]);
});

// ── negatives ───────────────────────────────────────────────────────────────

test("campaign negatives attach to the campaign, ad-group ones to their own group", () => {
  const plan = buildLaunchPlan(
    input({
      adGroups: [group("Soy"), group("Beeswax")],
      negatives: [
        { text: "free", matchType: "broad", adGroupName: null },
        { text: "beeswax", matchType: "phrase", adGroupName: "Soy" },
      ],
    }),
  );
  const campaignCriteria = opsOfKind(plan, "campaignCriterionOperation").filter(
    (op) => op.negative === true,
  );
  assert.equal(campaignCriteria.length, 1);
  assert.deepEqual(campaignCriteria[0].keyword, { text: "free", matchType: "BROAD" });

  const groupCriteria = opsOfKind(plan, "adGroupCriterionOperation").filter(
    (op) => op.negative === true,
  );
  assert.equal(groupCriteria.length, 1);
  assert.equal(groupCriteria[0].adGroup, opsOfKind(plan, "adGroupOperation")[0].resourceName);
});

test("A SELF-BLOCKING NEGATIVE IS CAUGHT AT LAUNCH, against the set actually being sent", () => {
  // The negative was legal when it was added; a keyword added afterwards made it
  // self-blocking, and only the launch sees both.
  const plan = buildLaunchPlan(
    input({
      adGroups: [group("Soy candles")],
      negatives: [{ text: "keyword", matchType: "broad", adGroupName: null }],
    }),
  );
  assert.equal(isSendablePlan(plan), false);
  const problem = plan.problems.find((p) => p.kind === "self_blocking_negative");
  assert.ok(problem);
  assert.match(problem.message, /nothing would report it/);
});

// ── targeting ───────────────────────────────────────────────────────────────

test("several geo targets each become their own criterion", () => {
  const plan = buildLaunchPlan(input({ locationCode: 2356, additionalLocationCodes: [2840, 2826] }));
  const locations = opsOfKind(plan, "campaignCriterionOperation").filter((op) => "location" in op);
  assert.equal(locations.length, 3);
  assert.deepEqual(plan.summary.locationCodes, [2356, 2840, 2826]);
});

test("the PRIMARY geo target is never duplicated by an additional one", () => {
  const plan = buildLaunchPlan(input({ locationCode: 2356, additionalLocationCodes: [2356] }));
  assert.deepEqual(plan.summary.locationCodes, [2356]);
});

test("NO LANGUAGE CRITERION IS SENT WHEN NONE IS CHOSEN — that IS Google's default", () => {
  const plan = buildLaunchPlan(input({ languageCodes: [] }));
  assert.equal(
    opsOfKind(plan, "campaignCriterionOperation").some((op) => "language" in op),
    false,
  );
  // And the absence is DESCRIBED rather than omitted from the review.
  assert.match(describeLanguageChoice([]), /All languages/);
  assert.match(describeLanguageChoice([]), /will not be able to read your ad copy/);
});

test("an unrecognised language is REFUSED, not passed through", () => {
  // Passing it through would mean sending Google a constant we cannot name in a
  // review summary — the merchant could neither confirm nor correct it.
  const plan = buildLaunchPlan(input({ languageCodes: [1000, 999_999] }));
  assert.equal(isSendablePlan(plan), false);
  assert.ok(plan.problems.some((p) => p.kind === "bad_language"));
  assert.deepEqual(normalizeLanguages([1000, 999_999, 1000]), { codes: [1000], dropped: 1 });
});

test("the default languages for a market lead with the one the copy is written in", () => {
  // India lists English first deliberately: this decides which languages the
  // merchant's EXISTING copy is shown against, not which language the country
  // speaks.
  assert.equal(defaultLanguages("IN")[0], languageForIso("en"));
  assert.ok(defaultLanguages("IN").includes(languageForIso("hi")!));
  assert.deepEqual(defaultLanguages("ZZ"), [languageForIso("en")]);
});

test("every offered language and market is internally consistent", () => {
  assert.equal(new Set(LANGUAGE_OPTIONS.map((l) => l.code)).size, LANGUAGE_OPTIONS.length);
  assert.equal(new Set(GEO_TARGET_OPTIONS.map((g) => g.code)).size, GEO_TARGET_OPTIONS.length);
  // Every default set resolves to languages this app can actually name.
  for (const market of GEO_TARGET_OPTIONS) {
    for (const code of defaultLanguages(market.countryCode)) {
      assert.ok(
        LANGUAGE_OPTIONS.some((l) => l.code === code),
        `${market.countryCode} suggests an unknown language ${code}`,
      );
    }
  }
});

test("A MARKET NAME RESOLVES, and an unknown one is NULL rather than the United States", () => {
  // The reference defaults an unrecognised market to US. A merchant who typed
  // "Untied Kingdom" would get a campaign serving in America with no message.
  assert.equal(resolveGeoTarget("India"), 2356);
  assert.equal(resolveGeoTarget("uk"), 2826);
  assert.equal(resolveCountryCode("USA"), "US");
  assert.equal(resolveGeoTarget("Untied Kingdom"), null);
  assert.equal(resolveGeoTarget(null), null);
});

// ── settings ────────────────────────────────────────────────────────────────

test("search partners are settable; THE DISPLAY NETWORK IS ALWAYS OFF", () => {
  const on = buildLaunchPlan(input({ targetSearchNetwork: true }));
  const off = buildLaunchPlan(input({ targetSearchNetwork: false }));
  const settings = (plan: ReturnType<typeof buildLaunchPlan>) =>
    opsOfKind(plan, "campaignOperation")[0].networkSettings as Record<string, boolean>;
  assert.equal(settings(on).targetSearchNetwork, true);
  assert.equal(settings(off).targetSearchNetwork, false);
  // A merchant who asked for Search did not ask to spend a Search budget on
  // display inventory with Search ad copy, so this is not a setting at all.
  assert.equal(settings(on).targetContentNetwork, false);
  assert.equal(settings(off).targetContentNetwork, false);
});

test("Shopping and Performance Max carry NO networkSettings — Google rejects the field", () => {
  for (const campaignType of ["shopping", "pmax"] as const) {
    const plan = buildLaunchPlan(
      input({ campaignType, merchantCenterId: "555", adGroups: [group("G", { keywords: [] })] }),
    );
    assert.equal("networkSettings" in opsOfKind(plan, "campaignOperation")[0], false, campaignType);
  }
});

test("A BID CAP UNDER CONVERSION BIDDING IS REFUSED, not silently dropped", () => {
  // Dropping it is worse than refusing: the merchant set a ceiling and would
  // believe it was in force while Google bid without one.
  const plan = buildLaunchPlan(input({ objective: "sales", bidCapMicros: 5_000_000 }));
  assert.equal(isSendablePlan(plan), false);
  assert.ok(plan.problems.some((p) => p.kind === "bad_bid_cap"));

  // And it IS sent under a strategy that takes one.
  const traffic = buildLaunchPlan(input({ objective: "website_traffic", bidCapMicros: 5_000_000 }));
  assert.equal(isSendablePlan(traffic), true);
  assert.deepEqual(opsOfKind(traffic, "campaignOperation")[0].targetSpend, {
    cpcBidCeilingMicros: "5000000",
  });
});

test("a schedule is sent in Google's format, and an impossible one is refused", () => {
  const plan = buildLaunchPlan(input({ startDate: "2026-03-01", endDate: "2026-03-31" }));
  const campaign = opsOfKind(plan, "campaignOperation")[0];
  assert.equal(campaign.startDate, "20260301");
  assert.equal(campaign.endDate, "20260331");

  const backwards = buildLaunchPlan(input({ startDate: "2026-03-31", endDate: "2026-03-01" }));
  assert.equal(isSendablePlan(backwards), false);
  assert.ok(backwards.problems.some((p) => p.kind === "bad_schedule"));
});

// ── extensions ──────────────────────────────────────────────────────────────

test("each extension is an asset PLUS a campaign link carrying its field type", () => {
  const plan = buildLaunchPlan(
    input({
      assets: [
        {
          kind: "sitelink",
          linkText: "Shop candles",
          description1: "Hand poured",
          description2: null,
          finalUrl: "https://example.com/shop",
        },
        { kind: "callout", calloutText: "Free delivery" },
        { kind: "structured_snippet", snippetHeader: "Types", snippetValues: ["Soy", "Beeswax", "Gel"] },
      ],
    }),
  );
  assert.equal(opsOfKind(plan, "assetOperation").length, 3);
  const links = opsOfKind(plan, "campaignAssetOperation");
  assert.deepEqual(links.map((l) => l.fieldType), ["SITELINK", "CALLOUT", "STRUCTURED_SNIPPET"]);
  assert.equal(plan.summary.assetCount, 3);
});

test("AN INVALID SNIPPET HEADER IS REFUSED — Google rejects the whole ad for one", () => {
  const plan = buildLaunchPlan(
    input({
      assets: [
        { kind: "structured_snippet", snippetHeader: "Specialties", snippetValues: ["A", "B", "C"] },
      ],
    }),
  );
  assert.equal(isSendablePlan(plan), false);
  const problem = plan.problems.find((p) => p.kind === "extension_asset");
  assert.ok(problem);
  assert.match(problem.message, /not one of Google's structured snippet headers/);
});

// ── Shopping listing groups ─────────────────────────────────────────────────

test("A FLAT SHOPPING AD GROUP STILL GETS ONE ROOT CRITERION", () => {
  // A Shopping ad group with NO listing group serves nothing at all.
  const plan = buildLaunchPlan(
    input({
      campaignType: "shopping",
      merchantCenterId: "555",
      adGroups: [group("All products", { keywords: [], listingPartition: null })],
    }),
  );
  const criteria = opsOfKind(plan, "adGroupCriterionOperation");
  assert.equal(criteria.length, 1);
  assert.equal((criteria[0].listingGroup as Record<string, unknown>).type, "UNIT");
  assert.equal(listingCriterionCount(null), 1);
});

test("a subdivision produces a root, a leaf per value, AND the catch-all", () => {
  const partition = {
    dimension: "brand" as const,
    rules: [
      { value: "Aarti", action: "include" as const, bidMicros: 2_000_000 },
      { value: "Other", action: "exclude" as const, bidMicros: null },
    ],
    otherAction: "include" as const,
    otherBidMicros: null,
  };
  const plan = buildLaunchPlan(
    input({
      campaignType: "shopping",
      merchantCenterId: "555",
      adGroups: [group("Brands", { keywords: [], listingPartition: partition })],
    }),
  );
  const criteria = opsOfKind(plan, "adGroupCriterionOperation");
  // root + 2 leaves + catch-all
  assert.equal(criteria.length, 4);
  assert.equal(listingCriterionCount(partition), 4);
  assert.equal((criteria[0].listingGroup as Record<string, unknown>).type, "SUBDIVISION");
  // An excluded leaf is NEGATIVE and carries no bid.
  assert.equal(criteria[2].negative, true);
  assert.equal("cpcBidMicros" in criteria[2], false);
  // The catch-all names the dimension with NO value — Google's "everything else".
  const catchAll = (criteria[3].listingGroup as Record<string, { productBrand?: unknown }>).caseValue;
  assert.deepEqual(catchAll, { productBrand: {} });
});

test("A FULLY EXCLUDED LISTING TREE IS REFUSED — Google accepts it and it serves nothing", () => {
  const problems = validatePartition({
    dimension: "brand",
    rules: [{ value: "Aarti", action: "exclude", bidMicros: null }],
    otherAction: "exclude",
    otherBidMicros: null,
  });
  assert.ok(problems.some((p) => /could never show an ad/.test(p)));
});

test("a bid on an excluded leaf, and a duplicate value, are both refused", () => {
  const problems = validatePartition({
    dimension: "product_type",
    rules: [
      { value: "Candles", action: "exclude", bidMicros: 1_000_000 },
      { value: "candles", action: "include", bidMicros: null },
    ],
    otherAction: "include",
    otherBidMicros: null,
  });
  assert.ok(problems.some((p) => /can never serve and cannot carry a bid/.test(p)));
  assert.ok(problems.some((p) => /appears twice/.test(p)));
});

test("`all_products` is a valid answer, not an unfinished one", () => {
  const flat = emptyPartition("all_products");
  assert.equal(hasPartition(flat), false);
  assert.deepEqual(validatePartition(flat), []);
  // And the root has no dimension object at all.
  assert.throws(() => googleListingDimension("all_products", "x"));
});

test("a stored partition is validated on the way out, never trusted", () => {
  assert.equal(normalizePartition(null), null);
  assert.equal(normalizePartition({ dimension: "nonsense", rules: [] }), null);
  const partition = normalizePartition({
    dimension: "brand",
    rules: [{ value: "  Aarti  ", action: "nonsense", bidMicros: "not a number" }, { value: "" }],
    otherAction: "exclude",
  })!;
  assert.deepEqual(partition.rules, [{ value: "Aarti", action: "include", bidMicros: null }]);
  assert.equal(partition.otherAction, "exclude");
});

// ── the batch ceiling ───────────────────────────────────────────────────────

test("an oversized batch is refused, because a timed-out atomic batch is unknowable", () => {
  const many = prepareKeywords(
    Array.from({ length: 400 }, (_, i) => ({ text: `keyword number ${i}`, matchType: "broad" as const })),
  ).accepted.map((keyword) => ({ ...keyword, adGroupName: "Big" }));

  const plan = buildLaunchPlan(
    input({
      adGroups: Array.from({ length: 6 }, (_, i) => group(`Group ${i}`, { keywords: many })),
    }),
  );
  assert.equal(isSendablePlan(plan), false);
  const problem = plan.problems.find((p) => p.kind === "too_many_operations");
  assert.ok(problem);
  assert.equal(problem.max, MAX_OPERATIONS_PER_BATCH);
  assert.match(problem.message, /cannot tell whether it landed/);
});

test("the summary's operation count is what the metering counts", () => {
  // D37: a mutate batch costs N operations, not one.
  const plan = buildLaunchPlan(input());
  assert.equal(plan.summary.operationCount, plan.body.mutateOperations.length);
});
