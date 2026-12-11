// ─────────────────────────────────────────────────────────────────────────────
// THE POLARIS-ONLY RULE (CLAUDE.md §1 Rule 1, decision S2).
//
// All UI is Polaris web components (<s-*>) plus App Bridge. The user declined every UI
// exception on 2026-12-04, so there is NO allow-list here, and app/** + components/** run
// with inline ESLint config disabled: an `eslint-disable` comment cannot switch this off.
// If Polaris cannot draw something, the answer is a Polaris composition or a decision by
// the user, never a local escape hatch.
//
// THE ONE EXCEPTION (user decision, 2026-12-10): the PUBLIC LANDING PAGE, `components/landing/**`,
// which is shown OUTSIDE the Shopify admin to visitors. It may use its own stylesheet (a CSS
// module) and plain HTML (`className`, <svg>, <img>, <button>, <input>) so it can look like a
// modern marketing page. The exception is a CONFIG-LEVEL, FOLDER-SCOPED relaxation (see
// `LANDING_FILES` below), not a comment: nothing under `app/app/**`, no other component, and
// nothing the merchant sees inside the admin is affected, and inline `eslint-disable` stays
// switched off there too. Still banned in the landing folder: Tailwind and every UI/icon/animation
// library, inline `style`, `dangerouslySetInnerHTML`, <style>, <iframe>, <video>, <canvas>.
//
// Three parts:
//   1. BANNED_IMPORTS: UI libraries, CSS frameworks, icon packs, animation libraries,
//      Polaris React (deprecated), and stylesheet imports. Applied everywhere.
//   2. BANNED_JSX: hand-styling (`className`, `style`, `dangerouslySetInnerHTML`, <style>)
//      and hand-built controls/graphics (<svg>, <canvas>, <img>, <button>, <input>,
//      <select>, <textarea>, <table>). Polaris has s-image, s-button, s-text-field,
//      s-select, s-text-area, s-table, s-icon. Applied to app/** and components/**.
//   3. The no-inline-config switch for the same folders.
//
// `eslint-rules/polaris-only.test.ts` lints sample code against the real config and proves
// each ban fires. A rule nobody has seen fire is not a rule.
// ─────────────────────────────────────────────────────────────────────────────

export const POLARIS_IMPORT_MESSAGE =
  "UI is Polaris web components (<s-*>) + App Bridge only (CLAUDE.md §1 Rule 1). " +
  "No UI kits, CSS frameworks, icon packs, animation libraries, Polaris React or stylesheets.";

/** Exact package names. Used inside @typescript-eslint/no-restricted-imports `paths`. */
export const BANNED_IMPORT_PATHS = [
  "lucide-react",
  "framer-motion",
  "motion",
  "clsx",
  "classnames",
  "tailwind-merge",
  "tailwindcss",
  "@shopify/polaris",
  "@shopify/polaris-react",
  "@shopify/polaris-web-components",
  "@shopify/polaris-icons",
  "react-icons",
  "@heroicons/react",
  "recharts",
  "chart.js",
  "react-chartjs-2",
  "@radix-ui/react-slot",
  "@headlessui/react",
  "styled-components",
  "@emotion/react",
  "@emotion/styled",
].map((name) => ({ name, message: POLARIS_IMPORT_MESSAGE, allowTypeImports: false }));

/** Patterns. Used inside @typescript-eslint/no-restricted-imports `patterns`. */
export const BANNED_IMPORT_PATTERNS = [
  {
    group: [
      "lucide-react/*",
      "framer-motion/*",
      "@tailwindcss/*",
      "tailwindcss/*",
      "@shopify/polaris/*",
      "@shopify/polaris-react/*",
      "@radix-ui/*",
      "@mui/*",
      "@chakra-ui/*",
      "react-icons/*",
      "*.css",
      "*.scss",
      "*.sass",
      "*.less",
    ],
    message: POLARIS_IMPORT_MESSAGE,
  },
];

const JSX_MESSAGE = (what) =>
  `${what} is not allowed: build UI from Polaris web components (<s-*>) only (CLAUDE.md §1 Rule 1).`;

const BANNED_ELEMENTS = ["svg", "canvas", "img", "button", "input", "select", "textarea", "table", "style", "video", "iframe"];

export const BANNED_JSX = [
  { selector: "JSXAttribute[name.name='className']", message: JSX_MESSAGE("`className`") },
  { selector: "JSXAttribute[name.name='style']", message: JSX_MESSAGE("An inline `style`") },
  { selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']", message: JSX_MESSAGE("`dangerouslySetInnerHTML`") },
  ...BANNED_ELEMENTS.map((el) => ({
    selector: `JSXOpeningElement[name.name='${el}']`,
    message: JSX_MESSAGE(`A raw <${el}> element`),
  })),
];

/** The folders that hold UI. */
export const UI_FILES = ["app/**/*.{ts,tsx,mts}", "components/**/*.{ts,tsx,mts}"];

/**
 * THE PUBLIC LANDING PAGE'S FOLDER, the only place the Polaris-only JSX and stylesheet bans are
 * relaxed (see the header). One folder, by glob, so widening it is a visible change to this file.
 */
export const LANDING_FILES = ["components/landing/**/*.{ts,tsx,mts}"];

/** What the landing folder may use that the rest of the UI may not. */
const LANDING_ALLOWED_SELECTORS = new Set([
  "JSXAttribute[name.name='className']",
  "JSXOpeningElement[name.name='svg']",
  "JSXOpeningElement[name.name='img']",
  "JSXOpeningElement[name.name='button']",
  "JSXOpeningElement[name.name='input']",
]);

/** The JSX bans that still hold in the landing folder: everything except the allowed set above. */
export const LANDING_BANNED_JSX = BANNED_JSX.filter((rule) => !LANDING_ALLOWED_SELECTORS.has(rule.selector));

/** The stylesheet import patterns (`*.css` ...) removed for the landing folder; every other ban stays. */
export function withoutStylesheetBans(patterns) {
  return patterns.map((p) => ({
    ...p,
    group: p.group.filter((g) => !/^\*\.(css|scss|sass|less)$/.test(g)),
  }));
}

/** Flat-config objects for the UI folders (part 2 + part 3). */
export function polarisUiConfigs() {
  return [
    {
      name: "adpilot-shopify/polaris-only-jsx",
      files: UI_FILES,
      ignores: LANDING_FILES,
      rules: { "no-restricted-syntax": ["error", ...BANNED_JSX] },
    },
    {
      name: "adpilot-shopify/landing-page-jsx",
      files: LANDING_FILES,
      rules: { "no-restricted-syntax": ["error", ...LANDING_BANNED_JSX] },
    },
    {
      name: "adpilot-shopify/polaris-only-no-inline-config",
      files: UI_FILES,
      linterOptions: { noInlineConfig: true },
    },
  ];
}
