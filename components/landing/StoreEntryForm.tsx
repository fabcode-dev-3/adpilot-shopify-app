"use client";

import { useState, type FormEvent } from "react";
import { parseStoreInput, storeAppUrl } from "@/lib/shopify/store-entry";
import styles from "./landing.module.css";

// ─────────────────────────────────────────────────────────────────────────────
// "Already installed? Open AutoAds AI in your store" (NEW; user request 2026-12-10).
//
// The visitor types their store address; `parseStoreInput` validates it and the browser
// goes to THAT STORE'S OWN Shopify admin at this app (`storeAppUrl`). A top-level
// navigation: the Shopify admin refuses to load inside another page, and it is where the
// visitor signs in to Shopify. Nothing is sent to our server, nothing is stored, and the
// destination can only ever be `https://{valid-handle}.myshopify.com/admin/apps/{client id}`.
//
// This is for OPENING an installed app. It does not install anything (Shopify requires an
// install to start from Shopify itself — App Store requirement 2.3.1).
//
// Native controls styled by the landing page's own stylesheet: this folder is the one place
// that is allowed (eslint-rules/polaris-only.mjs).
// ─────────────────────────────────────────────────────────────────────────────

export function StoreEntryForm({ clientId }: { clientId: string }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = parseStoreInput(value);
    if (!parsed.ok) {
      setError(parsed.message);
      return;
    }
    setError(null);
    setOpening(true);
    window.location.assign(storeAppUrl(parsed.domain, clientId));
  }

  return (
    <form onSubmit={submit} noValidate aria-label="Open AutoAds AI in your Shopify store">
      <label htmlFor="store-address" className={styles.label}>
        Your store address
      </label>
      <div className={styles.openRow}>
        <input
          id="store-address"
          name="store"
          type="text"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="your-store.myshopify.com"
          className={error ? `${styles.input} ${styles.inputInvalid}` : styles.input}
          value={value}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "store-address-error" : undefined}
          onChange={(event) => {
            setValue(event.target.value);
            if (error) setError(null);
          }}
        />
        <button type="submit" className={`${styles.btn} ${styles.btnPrimary}`} disabled={opening}>
          {opening ? "Opening…" : "Open AutoAds AI"}
        </button>
      </div>
      {error ? (
        <p id="store-address-error" role="alert" className={styles.error}>
          {error}
        </p>
      ) : null}
    </form>
  );
}
