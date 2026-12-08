"use client";

import { useSyncExternalStore } from "react";
import { formatLocalText, formatUtcText } from "@/lib/ui/time";

// The SaaS `LocalTime`, unchanged in behaviour (Phase 7): the server renders UTC, the
// browser renders the merchant's local time, with no hydration mismatch. It returns TEXT
// only — wrap it in `s-text` (or any Polaris text) where it is shown. "—" when unset.

const noopSubscribe = () => () => undefined;

export function LocalTime({ iso }: { iso: string | null | undefined }) {
  const value = iso ?? "";
  const text = useSyncExternalStore(
    noopSubscribe,
    () => formatLocalText(value),
    () => formatUtcText(value),
  );
  if (!iso) return <>—</>;
  return <>{text}</>;
}
