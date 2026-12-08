import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { listingGroupOperations } from "./listing-groups";
import { describeRefusalLocations, refusalLocationsOf } from "./refusal-location";
import { refusalLocationsFromBody, googleRefusedError } from "./error-details";

// The three codes a real Shopping launch was refused with: REQUIRED, RESOURCE_NOT_FOUND,
// BAD_RESOURCE_ID.

test("a listing group's name is compound (adGroupId~criterionId), so Google does not call it BAD_RESOURCE_ID", () => {
  const [root] = listingGroupOperations({
    adGroupResourceName: "customers/123/adGroups/-3",
    rootTempId: -4,
    leafTempIdFrom: -5,
    customerId: "123",
    partition: null,
  }) as { adGroupCriterionOperation: { create: { resourceName: string } } }[];
  assert.equal(root.adGroupCriterionOperation.create.resourceName, "customers/123/adGroupCriteria/-3~-4");
});

test("a subdivided tree points every leaf at the compound root name", () => {
  const ops = listingGroupOperations({
    adGroupResourceName: "customers/123/adGroups/-3",
    rootTempId: -4,
    leafTempIdFrom: -5,
    customerId: "123",
    partition: { rules: [{ dimension: "brand", value: "Acme", action: "include", bidMicros: null }], otherBidMicros: null } as never,
  }) as { adGroupCriterionOperation: { create: { resourceName?: string; listingGroup?: { parentAdGroupCriterion?: string } } } }[];
  for (const op of ops) {
    const c = op.adGroupCriterionOperation.create;
    assert.match(c.resourceName ?? "", /adGroupCriteria\/-3~-\d+$/);
    if (c.listingGroup?.parentAdGroupCriterion) assert.equal(c.listingGroup.parentAdGroupCriterion, "customers/123/adGroupCriteria/-3~-4");
  }
});

test("a Shopping campaign with no feed label is refused up front, naming where to set it", () => {
  const plan = readFileSync("lib/google-ads/campaign-plan.ts", "utf8");
  assert.match(plan, /kind: "no_feed_label"/);
  assert.match(plan, /input\.campaignType === "shopping" && !input\.feedLabel\?\.trim\(\)/);
  assert.match(readFileSync("components/campaigns/BuildRowActions.tsx", "utf8"), /Product feed label/);
  assert.match(readFileSync("app/api/pipelines/[pipelineId]/route.ts", "utf8"), /feedLabel: z/); // Phase 7: re-pointed (S3)
});

const body = {
  error: {
    status: "INVALID_ARGUMENT",
    details: [
      {
        errors: [
          { errorCode: { requestError: "REQUIRED" }, location: { fieldPathElements: [{ fieldName: "mutate_operations", index: 1 }, { fieldName: "campaign_operation" }, { fieldName: "create" }, { fieldName: "shopping_setting" }, { fieldName: "feed_label" }] } },
          { errorCode: { mutateError: "BAD_RESOURCE_ID" }, location: { fieldPathElements: [{ fieldName: "mutate_operations", index: 2 }, { fieldName: "ad_group_criterion_operation" }, { fieldName: "create" }, { fieldName: "resource_name" }] } },
        ],
      },
    ],
  },
};

const operations = [
  { campaignBudgetOperation: { create: {} } },
  { campaignOperation: { create: { name: "Sale" } } },
  { adGroupCriterionOperation: { create: { adGroup: "customers/1/adGroups/-3", listingGroup: { type: "UNIT" } } } },
  { adGroupOperation: { create: { resourceName: "customers/1/adGroups/-3", name: "Canvas & Painting" } } },
];

test("the refusal names where Google objected, from our own plan, in plain words", () => {
  const where = describeRefusalLocations(refusalLocationsFromBody(body), operations);
  assert.deepEqual(where, [
    "the campaign settings → Shopping setting → feed label — required, but empty",
    "the product listing group in ad group “Canvas & Painting” → internal id — malformed internal id",
  ]);
});

test("only identifiers survive from Google's location; free text and absurd positions are dropped", () => {
  assert.equal(refusalLocationsOf({ location: { fieldPathElements: [{ fieldName: "has spaces; DROP" }] } }), null);
  assert.deepEqual(refusalLocationsOf({ location: { fieldPathElements: [{ fieldName: "mutate_operations", index: 99999 }, { fieldName: "name" }] } }), { index: null, path: ["name"] });
  assert.deepEqual(describeRefusalLocations(undefined, operations), []);
  assert.deepEqual(describeRefusalLocations([{ index: 500, path: ["thing_unknown"] }], operations), ["the request → thing unknown"]);
});

test("the classification carries the locations, and the launch check passes them to the screen", () => {
  assert.equal(googleRefusedError(["REQUIRED"], [{ index: 1, path: ["feed_label"] }]).refusalLocations?.length, 1);
  assert.match(readFileSync("lib/google-ads/launch.ts", "utf8"), /describeRefusalLocations\(validated\.classified\.refusalLocations/);
  assert.match(readFileSync("app/api/pipelines/[pipelineId]/launch/route.ts", "utf8"), /where: refusal\.code === "platform"/); // Phase 7: re-pointed (S3)
  assert.match(readFileSync("components/campaigns/LaunchReviewModal.tsx", "utf8"), /Where Google found it/);
});

test("a new Shopping campaign asks for the feed label at creation, and suggests the market's country code", () => {
  const wizard = readFileSync("components/campaigns/CreateCampaignWizard.tsx", "utf8");
  assert.match(wizard, /label="Product feed label"/);
  assert.match(wizard, /body\.feedLabel = feedLabel\.trim\(\)/);
  assert.match(wizard, /countryCodeForGeoTarget\(Number\(locationCode\)\)/);
  assert.doesNotMatch(wizard, /useState\(countryCodeForGeoTarget/, "the suggestion must never be a silent default");
  const route = readFileSync("app/api/pipelines/route.ts", "utf8"); // Phase 7: re-pointed (S3)
  assert.match(route, /input\.campaignType === "shopping" && !input\.feedLabel/);
  assert.match(route, /feedLabel: input\.feedLabel/);
});

test("a Shopping campaign sends the campaign priority Google requires, and Search does not", () => {
  const plan = readFileSync("lib/google-ads/campaign-plan.ts", "utf8");
  assert.match(plan, /campaignPriority: 0/);
  // Only inside the shopping branch of shoppingPayload, never the pmax one.
  const shopping = plan.slice(plan.indexOf('if (input.campaignType === "shopping") {', plan.indexOf("function shoppingPayload")));
  const pmaxAt = shopping.indexOf('input.campaignType === "pmax"');
  assert.ok(shopping.indexOf("campaignPriority: 0") > -1 && shopping.indexOf("campaignPriority: 0") < pmaxAt);
});

test("REQUIRED and RESOURCE_NOT_FOUND explain themselves instead of falling to the generic steps", () => {
  const required = googleRefusedError(["REQUIRED"]);
  assert.match(required.refusalFixes?.join(" ") ?? "", /Where Google found it/);
  assert.equal(required.refusalFixes?.length, 1, "a known reason gets no generic filler");
  const notFound = googleRefusedError(["REQUIRED", "RESOURCE_NOT_FOUND"]);
  assert.match(notFound.message, /did not create/);
  assert.match(notFound.refusalFixes?.join(" ") ?? "", /knock-on/);
  const where = describeRefusalLocations([{ index: 1, path: ["shopping_setting", "campaign_priority"] }], [{ campaignBudgetOperation: { create: {} } }, { campaignOperation: { create: {} } }]);
  assert.deepEqual(where, ["the campaign settings → Shopping setting → campaign priority"]);
});

test("each location line carries its own reason, in plain words, so a pasted list explains itself", () => {
  const ops = [
    { campaignBudgetOperation: { create: {} } },
    { campaignOperation: { create: {} } },
    { adGroupOperation: { create: { resourceName: "customers/1/adGroups/-3", name: "Wall Art" } } },
    { adGroupCriterionOperation: { create: { adGroup: "customers/1/adGroups/-3", listingGroup: { type: "UNIT" } } } },
  ];
  const body = {
    error: {
      details: [
        { errors: [{ errorCode: { requestError: "REQUIRED" }, location: { fieldPathElements: [{ fieldName: "mutate_operations", index: 3 }, { fieldName: "ad_group_criterion_operation" }, { fieldName: "create" }, { fieldName: "cpc_bid_micros" }] } }] },
      ],
    },
  };
  assert.deepEqual(describeRefusalLocations(refusalLocationsFromBody(body), ops), [
    "the product listing group in ad group “Wall Art” → bid per click — required, but empty",
  ]);
  // A code with no wording written for it shows its own name rather than a guess.
  assert.match(describeRefusalLocations([{ index: 1, path: ["name"], code: "SOMETHING_NEW" }], ops)[0], /SOMETHING_NEW$/);
});
