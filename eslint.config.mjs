import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import {
  BANNED_IMPORT_PATHS,
  BANNED_IMPORT_PATTERNS,
  LANDING_FILES,
  polarisUiConfigs,
  withoutStylesheetBans,
} from "./eslint-rules/polaris-only.mjs";

// ─────────────────────────────────────────────────────────────────────────────
// Two mechanical rules. Conventions are not enough; both reference projects lost a
// convention at least once.
//
// 1. TENANCY (ported from ../adpilot-saas, decisions D9/D16; CLAUDE.md §4).
//    `lib/db/repo/*` is the ONLY caller of the Mongoose models, because every repository
//    function takes `workspaceId` first, which makes the filter impossible to forget.
//    Outside lib/db/: no value import of the models, and no mongoose import at all (a model
//    defined elsewhere would bypass the repository door). Type-only imports are allowed:
//    they erase at compile time and cannot issue a query. The typescript-eslint variant is
//    used because core ESLint cannot tell type imports from value imports.
//
// 2. POLARIS ONLY (CLAUDE.md §1 Rule 1, S2). See eslint-rules/polaris-only.mjs.
//
// ONE SUBTLETY: in flat config a later block that sets the same rule REPLACES its options
// for matching files. The tenancy and Polaris import bans therefore live in ONE rule entry
// for everything outside lib/db/, and lib/db/ gets the Polaris bans alone.
// ─────────────────────────────────────────────────────────────────────────────

const MODEL_IMPORT_MESSAGE =
  "Import from lib/db/repo/* instead. The repository layer is the only permitted caller of the " +
  "Mongoose models, because every repository function takes workspaceId as its first argument " +
  "(CLAUDE.md §4, invariant 1).";

const MONGOOSE_IMPORT_MESSAGE =
  "Only lib/db/ may import mongoose. Defining a model elsewhere would bypass the repository " +
  "layer that enforces workspaceId scoping (CLAUDE.md §4, invariant 1).";

const TENANCY_PATHS = [{ name: "mongoose", message: MONGOOSE_IMPORT_MESSAGE, allowTypeImports: true }];
const TENANCY_PATTERNS = [
  {
    group: ["@/lib/db/models", "@/lib/db/models/*", "**/db/models", "**/db/models/*"],
    message: MODEL_IMPORT_MESSAGE,
    allowTypeImports: true,
  },
  { group: ["mongoose/*"], message: MONGOOSE_IMPORT_MESSAGE, allowTypeImports: true },
];

const ALL_CODE = ["**/*.ts", "**/*.tsx", "**/*.mts"];

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,

  {
    name: "adpilot-shopify/tenancy-and-polaris-imports",
    files: ALL_CODE,
    ignores: ["lib/db/**", ...LANDING_FILES],
    rules: {
      "no-restricted-imports": "off",
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          paths: [...TENANCY_PATHS, ...BANNED_IMPORT_PATHS],
          patterns: [...TENANCY_PATTERNS, ...BANNED_IMPORT_PATTERNS],
        },
      ],
    },
  },
  // THE PUBLIC LANDING PAGE (user decision, 2026-12-10; eslint-rules/polaris-only.mjs): the same
  // tenancy and import bans as everywhere else, EXCEPT that its own CSS module may be imported.
  // Tailwind, icon packs, animation and UI libraries stay banned there.
  {
    name: "adpilot-shopify/landing-page-imports",
    files: LANDING_FILES,
    rules: {
      "no-restricted-imports": "off",
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          paths: [...TENANCY_PATHS, ...BANNED_IMPORT_PATHS],
          patterns: [...TENANCY_PATTERNS, ...withoutStylesheetBans(BANNED_IMPORT_PATTERNS)],
        },
      ],
    },
  },
  {
    name: "adpilot-shopify/polaris-imports-in-lib-db",
    files: ["lib/db/**/*.{ts,tsx,mts}"],
    rules: {
      "no-restricted-imports": "off",
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { paths: BANNED_IMPORT_PATHS, patterns: BANNED_IMPORT_PATTERNS },
      ],
    },
  },

  ...polarisUiConfigs(),

  // Shopify REQUIRES App Bridge to be the first script in <head> and loaded synchronously
  // (no async/defer). Next's generic advice against sync scripts conflicts with that, so it
  // is switched off for the root layout ONLY. Inline disables are refused in app/**, so the
  // exception has to live here, where it is visible. Not a Polaris exception.
  {
    name: "adpilot-shopify/app-bridge-sync-script",
    files: ["app/layout.tsx"],
    rules: { "@next/next/no-sync-scripts": "off" },
  },

  globalIgnores([".next/**", "out/**", "build/**", ".shopify/**", "next-env.d.ts"]),
]);

export default eslintConfig;
