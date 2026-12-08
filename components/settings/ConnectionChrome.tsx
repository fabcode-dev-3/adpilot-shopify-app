"use client";

import { useState, type ReactNode } from "react";
import { connectionTone } from "./connection-tone";

// ─────────────────────────────────────────────────────────────────────────────
// Shared chrome for the Google and Meta connection cards (Phase 6), rebuilt in Polaris
// from ../adpilot-saas/components/pages/Workspace/ConnectionChrome.tsx.
//
// IT CARRIES NO DECISIONS. Both panels render what their state machine returned; this
// file only decides how a headline and a detail list LOOK, so the two panels cannot
// drift apart visually while their logic stays independent.
//
// Mapping (PLAN.md §5): Badge → s-badge; the definition lists → s-grid of s-box;
// `<details>` → an s-button toggling an s-box (Polaris has no disclosure element);
// ActionBar → an inline s-stack after an s-divider; the platform glyphs → s-icon.
// ─────────────────────────────────────────────────────────────────────────────

export function ConnectionStatusBadge({
  headline,
  needsReconnect,
  needsAttention,
  connected,
}: {
  headline: string;
  needsReconnect: boolean;
  needsAttention: boolean;
  connected: boolean;
}) {
  return <s-badge tone={connectionTone({ needsReconnect, needsAttention, connected })}>{headline}</s-badge>;
}

/** The platform mark at the top-left of every connection card (Polaris icons only). */
export function PlatformIcon({ platform }: { platform: "google" | "merchant" | "meta" | "store" }) {
  const type = platform === "google" ? "search" : platform === "merchant" ? "product-list" : platform === "meta" ? "social-ad" : "store";
  return <s-icon type={type} />;
}

/**
 * The card title: the platform name, plus one quiet line saying whether the business
 * needs it. The status badge stays the only coloured thing in the header.
 */
export function PlatformTitle({ name, role }: { name: string; role: string }) {
  return (
    <s-stack gap="none">
      <s-heading>{name}</s-heading>
      <s-text color="subdued">{role}</s-text>
    </s-stack>
  );
}

/** WHAT IS CONNECTED, in words a merchant recognises. Ids belong in TechnicalDetails. */
export function ConnectionIdentity({
  items,
}: {
  items: { label: string; value: ReactNode; sub?: ReactNode; muted?: boolean }[];
}) {
  return (
    <s-grid gridTemplateColumns="repeat(auto-fit, minmax(220px, 1fr))" gap="base">
      {items.map((item) => (
        <s-box key={item.label}>
          <s-stack gap="none">
            <s-text color="subdued">{item.label}</s-text>
            {item.muted ? <s-text color="subdued">{item.value}</s-text> : <s-text type="strong">{item.value}</s-text>}
            {item.sub ? <s-text color="subdued">{item.sub}</s-text> : null}
          </s-stack>
        </s-box>
      ))}
    </s-grid>
  );
}

/** Ids, granted permissions and timestamps — available, not in the way. */
export function TechnicalDetails({
  rows,
  summary = "Connection details",
}: {
  rows: { label: string; value: ReactNode }[];
  summary?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <s-stack gap="small-200">
      <s-box>
        <s-button
          variant="tertiary"
          icon={open ? "chevron-up" : "chevron-down"}
          accessibilityLabel={`${open ? "Hide" : "Show"} ${summary.toLowerCase()}`}
          onClick={() => setOpen((v) => !v)}
        >
          {summary}
        </s-button>
      </s-box>
      {open ? <ConnectionDetails rows={rows} /> : null}
    </s-stack>
  );
}

/**
 * A definition list of stored connection facts. NOTHING HERE IS A CREDENTIAL: the
 * public projection is an allow-list of ids, cached display context, granted scopes
 * and timestamps.
 */
export function ConnectionDetails({ rows }: { rows: { label: string; value: ReactNode }[] }) {
  return (
    <s-box padding="base" background="subdued" borderRadius="base">
      <s-grid gridTemplateColumns="repeat(auto-fit, minmax(220px, 1fr))" gap="base">
        {rows.map((row) => (
          <s-stack key={row.label} gap="none">
            <s-text color="subdued">{row.label}</s-text>
            <s-text>{row.value}</s-text>
          </s-stack>
        ))}
      </s-grid>
    </s-box>
  );
}

/** The action row at the bottom of every connection card. */
export function ActionBar({ children }: { children: ReactNode }) {
  return (
    <s-stack gap="base">
      <s-divider />
      <s-stack direction="inline" gap="base" alignItems="center">
        {children}
      </s-stack>
    </s-stack>
  );
}

/** A reason shown in place of an unavailable control. Visible, never a tooltip. */
export function InlineReason({ children }: { children: ReactNode }) {
  return <s-text color="subdued">{children}</s-text>;
}

/** The muted footnote both panels end with. */
export function ConnectionNote({ children }: { children: ReactNode }) {
  return (
    <s-paragraph>
      <s-text color="subdued">{children}</s-text>
    </s-paragraph>
  );
}
