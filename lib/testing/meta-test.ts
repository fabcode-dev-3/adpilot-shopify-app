import { test } from "node:test";
import { META_ADS_ENABLED } from "../ui/features";

// A test of Meta Ads behaviour. Meta Ads is switched off (lib/ui/features.ts), so these run only
// when it is switched on: `NEXT_PUBLIC_META_ADS_ENABLED=true npm test`. That run proves
// the Meta code still works; the default `npm test` proves the shipped (Meta-off) configuration.
export const metaTest: typeof test = (META_ADS_ENABLED ? test : test.skip) as typeof test;
