import {
  MAX_FIELD_VALUE_CHARS,
  MAX_PAGE_ALERTS,
  MAX_PAGE_FIELDS,
  MAX_PAGE_HEADINGS,
  MAX_PAGE_TEXT_CHARS,
  SECRET_FIELD_NAME,
  isEmptySnapshot,
  sanitizePageSnapshot,
  type PageField,
  type PageSnapshot,
} from "../../lib/assistant/page/snapshot";

// ─────────────────────────────────────────────────────────────────────────────
// THE BROWSER READ. Ported from ../adpilot-saas/components/assistant/capture-page.ts
// (Phase 9). Runs in the merchant's browser at the moment they press "Ask the assistant"
// and reads ONLY the page's own content.
//
// CHANGED FOR POLARIS (the rules are the SaaS's; only what they are applied to moved):
//   · The root is the page's `s-page` element (there is no `<main>`; the app nav is
//     App Bridge's, outside the page). The assistant page itself is never read.
//   · Fields are Polaris elements (`s-text-field`, `s-text-area`, `s-select`,
//     `s-number-field`, `s-money-field`, `s-url-field`, `s-email-field`, `s-search-field`,
//     `s-checkbox`, `s-switch`) plus any raw input left; the label is the element's
//     `label` attribute. `s-password-field` and secret-looking fields are never read.
//   · Headings are the `heading` attributes of `s-page` / `s-section` / `s-banner` and
//     `s-heading` text; messages are `s-banner`s (plus the SaaS's ARIA roles).
//
// It reads what a person could read: visible text, headings, messages and the CURRENT
// values of the form fields. It never reads cookies, storage, headers, the URL's query
// string, script/style, or anything marked `data-assistant-ignore`. The server scrubs and
// caps the result again; this scrub is a courtesy so a secret does not leave the browser.
// ─────────────────────────────────────────────────────────────────────────────

const SKIPPED_INPUT_TYPES = new Set(["hidden", "password", "file", "submit", "button", "reset", "image", "range", "color"]);
const SECRET_AUTOCOMPLETE = /(cc-|one-time-code|current-password|new-password)/i;

const POLARIS_TEXT_FIELDS = ["s-text-field", "s-search-field", "s-url-field", "s-email-field"];
const POLARIS_NUMBER_FIELDS = ["s-number-field", "s-money-field"];
const FIELD_SELECTOR = [
  ...POLARIS_TEXT_FIELDS,
  ...POLARIS_NUMBER_FIELDS,
  "s-text-area",
  "s-select",
  "s-checkbox",
  "s-switch",
  "input",
  "textarea",
  "select",
].join(", ");

type ValueElement = HTMLElement & { value?: string; checked?: boolean };

function visible(el: Element): boolean {
  return (el as HTMLElement).getClientRects().length > 0;
}

function ignored(el: Element): boolean {
  return el.closest("[data-assistant-ignore]") !== null;
}

function clean(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function labelOf(el: Element): string {
  return clean(
    el.getAttribute("label") ??
      el.getAttribute("aria-label") ??
      (el as HTMLInputElement).labels?.[0]?.textContent ??
      el.getAttribute("placeholder") ??
      el.getAttribute("name") ??
      el.id,
  );
}

function readField(el: Element): PageField | null {
  if (ignored(el) || !visible(el)) return null;
  const tag = el.tagName.toLowerCase();
  const node = el as ValueElement;
  const type = tag === "input" ? ((el as HTMLInputElement).type || "text").toLowerCase() : tag;
  if (tag === "input" && SKIPPED_INPUT_TYPES.has(type)) return null;

  const label = labelOf(el);
  if (!label) return null;
  // The name, id and autocomplete hint count as much as the label.
  const autocomplete = el.getAttribute("autocomplete") ?? "";
  const identity = `${label} ${el.getAttribute("name") ?? ""} ${el.id} ${autocomplete}`;
  if (SECRET_FIELD_NAME.test(identity) || SECRET_AUTOCOMPLETE.test(autocomplete)) return null;

  const required = el.hasAttribute("required") || el.getAttribute("aria-required") === "true";
  const errorText = clean(el.getAttribute("error"));
  const problem = errorText || (el.getAttribute("aria-invalid") === "true" ? "the page marks this field as invalid" : "");
  const extra = { ...(required ? { required } : {}), ...(problem ? { problem } : {}) };
  const value = (v: string | undefined) => (v ?? "").slice(0, MAX_FIELD_VALUE_CHARS * 2);

  if (tag === "s-checkbox" || tag === "s-switch" || type === "checkbox") {
    return { label, kind: "checkbox", value: node.checked ? "checked" : "not checked", ...(required ? { required } : {}) };
  }
  // A radio group is listed once, by the option that is chosen.
  if (type === "radio") return (el as HTMLInputElement).checked ? { label, kind: "radio", value: "selected" } : null;
  if (tag === "select") {
    const chosen = (el as HTMLSelectElement).selectedOptions[0]?.textContent ?? "";
    return { label, kind: "select", value: chosen.trim(), ...extra };
  }
  if (tag === "s-select") {
    const current = node.value ?? "";
    const option = Array.from(el.querySelectorAll("s-option")).find((o) => o.getAttribute("value") === current);
    return { label, kind: "select", value: clean(option?.textContent) || current, ...extra };
  }
  if (tag === "textarea" || tag === "s-text-area") return { label, kind: "textarea", value: value(node.value), ...extra };
  if (POLARIS_NUMBER_FIELDS.includes(tag) || type === "number") return { label, kind: "number", value: value(node.value), ...extra };
  if (POLARIS_TEXT_FIELDS.includes(tag) || ["text", "search", "url", "email", "tel"].includes(type)) {
    return { label, kind: "text", value: value(node.value), ...extra };
  }
  return { label, kind: "other", value: value(node.value), ...extra };
}

function collect(root: Element, read: (el: Element) => string, selector: string, limit: number): string[] {
  const out: string[] = [];
  for (const el of Array.from(root.querySelectorAll(selector))) {
    if (ignored(el) || !visible(el)) continue;
    const t = clean(read(el));
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Read the page the merchant is on. Returns `null` when there is nothing to read or
 * anything at all goes wrong — a failed read must never stop a question being asked,
 * and "could not read the page" is simply "no page snapshot".
 */
export function capturePageSnapshot(doc: Document = document): PageSnapshot | null {
  try {
    const root = doc.querySelector("s-page");
    if (!root || ignored(root)) return null;

    const fields: PageField[] = [];
    for (const el of Array.from(root.querySelectorAll(FIELD_SELECTOR))) {
      const field = readField(el);
      if (field) fields.push(field);
      if (fields.length >= MAX_PAGE_FIELDS) break;
    }

    const pageHeading = clean(root.getAttribute("heading"));
    const headings = collect(
      root,
      (el) => el.getAttribute("heading") ?? el.textContent ?? "",
      "s-section[heading], s-heading, h1, h2, h3",
      MAX_PAGE_HEADINGS,
    );
    const raw: PageSnapshot = {
      title: pageHeading || doc.title || undefined,
      headings: pageHeading ? [pageHeading, ...headings.filter((h) => h !== pageHeading)].slice(0, MAX_PAGE_HEADINGS) : headings,
      alerts: collect(
        root,
        (el) => `${el.getAttribute("heading") ?? ""} ${(el as HTMLElement).innerText ?? el.textContent ?? ""}`,
        's-banner, [role="alert"], [role="status"]',
        MAX_PAGE_ALERTS,
      ),
      fields,
      text: ((root as HTMLElement).innerText ?? root.textContent ?? "").slice(0, MAX_PAGE_TEXT_CHARS),
    };
    const result = sanitizePageSnapshot(raw);
    return isEmptySnapshot(result) ? null : result;
  } catch {
    return null;
  }
}
