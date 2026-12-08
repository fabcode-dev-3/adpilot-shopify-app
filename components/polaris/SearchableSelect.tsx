"use client";

import { useId, useRef, useState } from "react";

// ─────────────────────────────────────────────────────────────────────────────
// The SaaS `Combobox` in Polaris (Phase 7, PLAN.md §5: Combobox → `s-button` +
// `s-popover` + `s-search-field` + `s-choice-list`).
//
// Same props and the same matching as the SaaS: the query matches the label, the value
// or the hint, case-insensitively; an empty result says `emptyText`; choosing closes the
// list and clears the query. The trigger shows the chosen label, else the placeholder.
// ─────────────────────────────────────────────────────────────────────────────

export interface SearchableOption {
  value: string;
  label: string;
  hint?: string;
}

/** The SaaS matching rule, kept pure so it can be tested. */
export function filterOptions(options: readonly SearchableOption[], query: string): SearchableOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...options];
  return options.filter(
    (o) =>
      o.label.toLowerCase().includes(q) ||
      o.value.toLowerCase().includes(q) ||
      (o.hint?.toLowerCase().includes(q) ?? false),
  );
}

/** At most this many rows are rendered at once; the search narrows the rest. */
const MAX_ROWS = 100;

export function SearchableSelect({
  label,
  options,
  value,
  onChange,
  placeholder = "Search…",
  searchPlaceholder,
  emptyText = "No matches",
  disabled = false,
  details,
}: {
  /** The field's visible label. */
  label: string;
  options: SearchableOption[];
  value: string | null;
  onChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
  details?: string;
}) {
  const id = `select-${useId().replace(/:/g, "")}`;
  const [query, setQuery] = useState("");
  const selected = options.find((o) => o.value === value) ?? null;
  const filtered = filterOptions(options, query);
  const shown = filtered.slice(0, MAX_ROWS);

  const popoverRef = useRef<HTMLElementTagNameMap["s-popover"] | null>(null);

  // FIXED 2026-12-07 (found live: choosing a country threw "Failed to execute 'hidePopover'
  // … Not supported on elements that are not popovers"). `s-popover` is a Polaris custom
  // element, not a native `[popover]` element, so the browser's `hidePopover()` refuses it.
  // Polaris overlays close with their own `hideOverlay()` method.
  function choose(next: string) {
    onChange(next);
    setQuery("");
    // `PopoverProps` includes the overlay methods, but @shopify/polaris-types 2.x does not declare
    // them on the `Popover` element class, so the method is checked at runtime, never assumed.
    const popover = popoverRef.current as (HTMLElement & { hideOverlay?: () => void }) | null;
    if (popover && typeof popover.hideOverlay === "function") popover.hideOverlay();
  }

  return (
    <s-stack gap="small-200">
      <s-text type="strong">{label}</s-text>
      <s-button commandFor={id} command="--toggle" disabled={disabled} icon="chevron-down">
        {selected ? selected.label : placeholder}
      </s-button>
      {details ? <s-text color="subdued">{details}</s-text> : null}
      <s-popover ref={popoverRef} id={id} maxBlockSize="360px" minInlineSize="280px">
        <s-box padding="small">
          <s-stack gap="small">
            <s-search-field
              label={label}
              labelAccessibilityVisibility="exclusive"
              placeholder={searchPlaceholder ?? placeholder}
              value={query}
              onInput={(event) => setQuery(event.currentTarget.value)}
            />
            {shown.length === 0 ? (
              <s-text color="subdued">{emptyText}</s-text>
            ) : (
              <s-choice-list
                label={label}
                labelAccessibilityVisibility="exclusive"
                values={value ? [value] : []}
                onChange={(event) => {
                  const values = event.currentTarget.values;
                  if (values[0]) choose(values[0]);
                }}
              >
                {shown.map((option) => (
                  <s-choice key={option.value} value={option.value} selected={option.value === value}>
                    {option.label}
                    {option.hint ? <s-text slot="details">{option.hint}</s-text> : null}
                  </s-choice>
                ))}
              </s-choice-list>
            )}
            {filtered.length > shown.length ? (
              <s-text color="subdued">{`${filtered.length - shown.length} more — type to narrow the list.`}</s-text>
            ) : null}
          </s-stack>
        </s-box>
      </s-popover>
    </s-stack>
  );
}
