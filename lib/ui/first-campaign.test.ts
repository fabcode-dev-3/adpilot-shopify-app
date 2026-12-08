import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { shouldShowWelcome, welcomeOptions, HOW_IT_WORKS } from "./first-campaign";
import type { CampaignCapability } from "./setup-progress";

const cap = (type: string, platform: "google" | "meta", available: boolean, reason: string | null = null): CampaignCapability => ({
  platform,
  type,
  label: type,
  available,
  reason: available ? null : (reason ?? "not ready"),
});

test("the welcome shows only to a ready business that has built nothing", () => {
  const none = { pipelines: 0, metaPipelines: 0, campaigns: 0, metaCampaigns: 0 };
  assert.equal(shouldShowWelcome({ ready: true, ...none }), true);
  assert.equal(shouldShowWelcome({ ready: false, ...none }), false, "not ready: setup comes first");
  assert.equal(shouldShowWelcome({ ready: true, ...none, pipelines: 1 }), false);
  assert.equal(shouldShowWelcome({ ready: true, ...none, metaCampaigns: 1 }), false);
});

test("Search is the recommended start when it is available, else Meta, never an unavailable type", () => {
  const both = welcomeOptions([cap("rsa", "google", true), cap("meta_ad", "meta", true)]);
  assert.equal(both.find((o) => o.recommended)?.type, "rsa");
  const metaOnly = welcomeOptions([cap("rsa", "google", false), cap("meta_ad", "meta", true)]);
  assert.equal(metaOnly.find((o) => o.recommended)?.type, "meta_ad");
  const none = welcomeOptions([cap("rsa", "google", false), cap("meta_ad", "meta", false)]);
  assert.equal(none.some((o) => o.recommended), false);
});

test("availability and the reason come straight from the capability, and every option has plain words", () => {
  const options = welcomeOptions([cap("rsa", "google", true), cap("shopping", "google", false, "Link Merchant Center first."), cap("pmax", "google", false), cap("meta_ad", "meta", true)]);
  const shopping = options.find((o) => o.type === "shopping");
  assert.equal(shopping?.available, false);
  assert.equal(shopping?.reason, "Link Merchant Center first.");
  assert.equal(options.find((o) => o.type === "rsa")?.reason, null);
  for (const o of options) {
    assert.ok(o.title.length > 3 && o.summary.length > 15 && o.suits.length > 15, o.type);
  }
  assert.equal(HOW_IT_WORKS.length, 3);
});

test("it is on the business page and says nothing is charged until the campaign is turned on", () => {
  // Phase 7: the store home is app/app/page.tsx, and the welcome takes no workspace id (S3).
  const page = readFileSync("app/app/page.tsx", "utf8");
  assert.match(page, /<FirstCampaignWelcome options=\{welcomeOptions\(setup\.capabilities\)\}/);
  assert.match(page, /shouldShowWelcome\(\{/);
  assert.match(HOW_IT_WORKS[2].body, /paused/);
});

test("saving an edit can never blank a saved feed label the list did not know about", () => {
  const dialog = readFileSync("components/campaigns/BuildRowActions.tsx", "utf8");
  assert.match(dialog, /feedLabel\.trim\(\) !== \(build\.feedLabel \?\? ""\)/);
  const page = readFileSync("app/app/page.tsx", "utf8"); // Phase 7: the store home (S3)
  assert.match(page, /feedLabel: pipeline\.feedLabel \?\? null/);
});
