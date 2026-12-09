"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ConfirmModal } from "@/components/polaris/ConfirmModal";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import { KEYWORD_MATCH_TYPE_VALUES } from "@/lib/domain/vocabulary";
import { collapsedNegativesSummary, negativesStartCollapsed } from "./negatives-collapse";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/
// NegativeKeywordsPanel.tsx. Same exports (`NegativeKeywordsPanel`, `StoredNegative`,
// `RecommendedNegative`), same state, handlers, requests and copy. Also used by the ad
// copy page. Changed only where the conversion forces it:
//   · no `workspaceId` prop (S3): requests go to `/api/pipelines/${pipelineId}/negatives`;
//   · `Card` + `CardHeader` → `s-section heading="Negative keywords"` whose first row holds
//     the description and the two actions (never behind the collapse); `Alert` →
//     `ProblemBanner` / `s-banner`; `Badge` → `s-badge` (brand → info, outline → neutral);
//   · the collapse control is an `s-button` ("Hide"/"Show" + chevron icon) beside the
//     "On this campaign · N" heading — Polaris buttons carry no `aria-expanded`, so the
//     changing word is the state; the add/edit `Modal` is the shared `ConfirmModal`
//     (its confirm does nothing while the term is empty, where the SaaS disabled it);
//   · raw checkbox / input / select → `s-checkbox` / `s-text-field` / `s-select`.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// NEGATIVE KEYWORDS, ON THE AD COPY STEP.
//
// ── WHY IT LIVES HERE AND NOT ONLY ON KEYWORDS ──
//
// A negative is decided from the same evidence the ad copy is: what this store
// sells, what the campaign is targeting, and which searches would arrive at
// copy that cannot satisfy them. The keywords step has a read-only list of what
// analysis produced; this is where a merchant reviews, adds and edits them
// before the campaign goes out.
//
// ── NOTHING HERE TOUCHES GOOGLE ADS ──
//
// Generating proposes, ticking selects, approving writes a `NegativeKeyword`
// row, and the row becomes a campaign criterion only when the LAUNCH sends it.
// No control in this panel mutates an ad account, and removing one from a
// campaign that is already live says so rather than implying it took effect.
//
// ── SUGGESTIONS ARE NEVER STORED UNTIL THEY ARE APPROVED ──
//
// The generate route returns a list and writes nothing. The merchant ticks what
// they want and it goes through the SAME `POST …/negatives` a hand-typed one
// does — so the self-blocking refusal, the duplicate check and the ad-group
// demotion apply identically whatever proposed the term. One door.
// ─────────────────────────────────────────────────────────────────────────────

export interface StoredNegative {
  id: string;
  text: string;
  matchType: string;
  level: string;
  adGroupId: string | null;
  source: string;
  reason: string | null;
}

export interface RecommendedNegative {
  text: string;
  matchType: string;
  level: string;
  adGroupId: string | null;
  adGroupName: string | null;
  reason: string;
  relatedKeyword: string | null;
  confidence: "high" | "medium" | "low";
}

interface Refusal {
  text: string;
  message: string;
  examples: string[];
}

type Tone = "success" | "info" | "neutral";

/** SaaS tones high → success, medium → brand, low → outline, drawn in Polaris tones. */
const CONFIDENCE_TONE: Record<string, Tone> = {
  high: "success",
  medium: "info",
  low: "neutral",
};

export function NegativeKeywordsPanel({
  pipelineId,
  negatives,
  adGroups,
  matchTypeHelp,
  locked,
}: {
  pipelineId: string;
  negatives: StoredNegative[];
  adGroups: { id: string; name: string }[];
  /** The match-type sentences, computed on the server so both agree. */
  matchTypeHelp: Record<string, string>;
  /** A live campaign's negatives are not edited from here. */
  locked: boolean;
}) {
  const router = useRouter();
  const base = `/api/pipelines/${pipelineId}/negatives`;

  const [, startTransition] = useTransition();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [recommendations, setRecommendations] = useState<RecommendedNegative[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [refused, setRefused] = useState<Refusal[]>([]);
  /** The server's sentence when it declined to suggest anything. */
  const [evidenceMessage, setEvidenceMessage] = useState<string | null>(null);

  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<StoredNegative | null>(null);
  const [text, setText] = useState("");
  const [matchType, setMatchType] = useState<string>("phrase");
  const [level, setLevel] = useState<string>("campaign");
  const [adGroupId, setAdGroupId] = useState<string>("");

  const campaignLevel = negatives.filter((row) => row.level === "campaign");
  const adGroupLevel = negatives.filter((row) => row.level !== "campaign");

  // ── THE STORED LIST COLLAPSES ────────────────────────────────────────────
  //
  // The INITIAL position only — `useState`'s initialiser runs once, which is
  // the behaviour wanted here rather than a limitation worked around: a list
  // that re-derived this on every render would fold itself shut the moment a
  // merchant's sixth keyword arrived from `router.refresh()`, undoing the
  // action they just took. After the first render the merchant's click owns it.
  const [listOpen, setListOpen] = useState(!negativesStartCollapsed(negatives.length));
  const groupName = (id: string | null) =>
    adGroups.find((group) => group.id === id)?.name ?? null;

  async function readError(res: Response, fallback: string) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    return body?.error ?? fallback;
  }

  /** Ask for recommendations. Writes nothing — the reply is a proposal. */
  async function generate() {
    setBusy(true);
    setError(null);
    setNotice(null);
    setRefused([]);
    setEvidenceMessage(null);
    try {
      const res = await fetch(`${base}/generate`, { method: "POST" });
      if (!res.ok) {
        setError(await readError(res, "Negative keywords could not be suggested."));
        return;
      }
      const body = (await res.json()) as {
        recommendations: RecommendedNegative[];
        refused?: Refusal[];
        evidence?: { sufficient: boolean; message: string | null };
        generated: boolean;
      };

      setRecommendations(body.recommendations);
      setSelected(new Set(body.recommendations.map((row) => key(row))));
      setRefused(body.refused ?? []);

      // ZERO IS A RESULT, NOT A FAILURE, and it is reported as the server's own
      // sentence. A silent empty list reads as a broken button.
      if (body.recommendations.length === 0) {
        setEvidenceMessage(
          body.evidence?.message ??
            "Nothing specific to this campaign could be suggested, so nothing was. Generic " +
              "negatives are not a weaker version of campaign-specific ones — they are the " +
              "kind that blocks traffic you wanted.",
        );
      }
    } finally {
      setBusy(false);
    }
  }

  /** Approve the ticked recommendations. The SAME route a manual add uses. */
  async function approveSelected() {
    const chosen = recommendations.filter((row) => selected.has(key(row)));
    if (chosen.length === 0) return;

    setBusy(true);
    setError(null);
    try {
      const res = await fetch(base, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "generated",
          negatives: chosen.map((row) => ({
            text: row.text,
            matchType: row.matchType,
            level: row.level,
            adGroupId: row.adGroupId,
            reason: row.reason,
          })),
        }),
      });
      if (!res.ok) {
        setError(await readError(res, "Those negative keywords could not be added."));
        return;
      }
      const body = (await res.json()) as { added: number; refused?: Refusal[] };
      setRecommendations((rows) => rows.filter((row) => !selected.has(key(row))));
      setSelected(new Set());
      setRefused(body.refused ?? []);
      setNotice(`${body.added} negative keyword${body.added === 1 ? "" : "s"} added.`);
      startTransition(() => router.refresh());
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const scoped = level === "ad_group" && adGroupId !== "";
      const res = editing
        ? await fetch(base, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              negativeId: editing.id,
              text,
              matchType,
              level,
              adGroupId: scoped ? adGroupId : null,
              reason: editing.reason,
            }),
          })
        : await fetch(base, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              source: "manual",
              negatives: [
                { text, matchType, level, adGroupId: scoped ? adGroupId : null },
              ],
            }),
          });

      if (!res.ok) {
        setError(await readError(res, "That negative keyword could not be saved."));
        return;
      }

      // A POST can answer 200 having stored NOTHING — the firewall refuses on
      // the way in. Reporting "added" without checking would tell the merchant
      // a term is blocking traffic when it is not.
      if (!editing) {
        const body = (await res.json()) as { added: number; refused?: Refusal[] };
        if (body.added === 0) {
          setError(
            body.refused?.[0]?.message ?? "That negative keyword was not added.",
          );
          setRefused(body.refused ?? []);
          return;
        }
      }

      setAdding(false);
      setEditing(null);
      setNotice(editing ? "Negative keyword updated." : "Negative keyword added.");
      startTransition(() => router.refresh());
    } finally {
      setBusy(false);
    }
  }

  async function remove(row: StoredNegative) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`${base}?negativeId=${encodeURIComponent(row.id)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        setError(await readError(res, "That negative keyword could not be removed."));
        return;
      }
      const body = (await res.json()) as { message?: string };
      setNotice(body.message ?? "Removed.");
      startTransition(() => router.refresh());
    } finally {
      setBusy(false);
    }
  }

  function openAdd() {
    setError(null);
    setEditing(null);
    setText("");
    setMatchType("phrase");
    setLevel("campaign");
    setAdGroupId("");
    setAdding(true);
  }

  function openEdit(row: StoredNegative) {
    setError(null);
    setText(row.text);
    setMatchType(row.matchType);
    setLevel(row.level);
    setAdGroupId(row.adGroupId ?? "");
    setEditing(row);
  }

  return (
    <s-section heading="Negative keywords">
      <s-stack gap="base">
        {/* THE HEADER ROW — rendered unconditionally; only the stored list below
            is behind `listOpen`. */}
        <s-stack direction="inline" gap="base" alignItems="start" justifyContent="space-between">
          <s-paragraph color="subdued">
            Searches this campaign must NOT be matched to. They are stored with this build and reach Google Ads only when the campaign is launched — nothing here changes a live account.
          </s-paragraph>
          {locked ? (
            <s-badge tone="neutral">Locked — campaign is live</s-badge>
          ) : (
            <s-stack direction="inline" gap="small-200">
              <s-button icon="magic" onClick={() => void generate()} loading={busy}>
                Add with AI
              </s-button>
              <s-button icon="plus" onClick={openAdd} disabled={busy}>
                Add manually
              </s-button>
            </s-stack>
          )}
        </s-stack>

        <s-divider />

        {error ? <ProblemBanner tone="critical" heading="That did not go through" message={error} /> : null}
        {notice ? (
          <s-banner tone="success">
            <s-paragraph>{notice}</s-paragraph>
          </s-banner>
        ) : null}

        {evidenceMessage ? (
          <s-banner tone="info" heading="Nothing was suggested">
            <s-paragraph>{evidenceMessage}</s-paragraph>
          </s-banner>
        ) : null}

        {/* REFUSALS ARE SHOWN, with the merchant's own terms they would have
            blocked — so a shorter list teaches something rather than looking
            like the feature underperformed. */}
        {refused.length > 0 ? (
          <s-banner
            tone="warning"
            heading={`${refused.length} suggestion${refused.length === 1 ? " was" : "s were"} refused`}
          >
            <s-unordered-list>
              {refused.map((entry, i) => (
                <s-list-item key={i}>
                  <s-text type="strong">{entry.text}</s-text>
                  {` — ${entry.message}`}
                  {entry.examples.length > 0 ? (
                    <s-paragraph color="subdued">{`e.g. ${entry.examples.join(", ")}`}</s-paragraph>
                  ) : null}
                </s-list-item>
              ))}
            </s-unordered-list>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {/* ── recommended ─────────────────────────────────────────────── */}
        {recommendations.length > 0 ? (
          <s-stack gap="small-200">
            <s-stack direction="inline" gap="small-200" alignItems="center" justifyContent="space-between">
              <s-heading>Recommended · not yet added</s-heading>
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-button
                  variant="tertiary"
                  onClick={() =>
                    setSelected(
                      selected.size === recommendations.length
                        ? new Set()
                        : new Set(recommendations.map((row) => key(row))),
                    )
                  }
                >
                  {selected.size === recommendations.length ? "Clear all" : "Select all"}
                </s-button>
                <s-button
                  variant="primary"
                  onClick={() => void approveSelected()}
                  disabled={selected.size === 0 || busy}
                  loading={busy}
                >
                  {`Add ${selected.size} selected`}
                </s-button>
              </s-stack>
            </s-stack>

            <s-stack gap="small-200">
              {recommendations.map((row) => {
                const id = key(row);
                const ticked = selected.has(id);
                return (
                  <s-box
                    key={id}
                    padding="small"
                    border="base"
                    borderRadius="base"
                    background={ticked ? "subdued" : "base"}
                  >
                    <s-stack direction="inline" gap="small-200" alignItems="start">
                      <s-checkbox
                        accessibilityLabel={`Select ${row.text}`}
                        checked={ticked}
                        onChange={() =>
                          setSelected((current) => {
                            const next = new Set(current);
                            if (next.has(id)) next.delete(id);
                            else next.add(id);
                            return next;
                          })
                        }
                      />
                      <s-stack gap="small-300">
                        <s-stack direction="inline" gap="small-200" alignItems="center">
                          <s-text type="strong">{row.text}</s-text>
                          <s-badge tone="neutral">{row.matchType}</s-badge>
                          <s-badge tone={CONFIDENCE_TONE[row.confidence] ?? "neutral"}>
                            {`${row.confidence} confidence`}
                          </s-badge>
                          {row.adGroupName ? (
                            <s-badge tone="neutral">{row.adGroupName}</s-badge>
                          ) : (
                            <s-badge tone="neutral">whole campaign</s-badge>
                          )}
                        </s-stack>
                        <s-paragraph>{row.reason}</s-paragraph>
                        {/* WHAT IT WAS REASONED FROM, so the merchant can check
                            it against their own data instead of trusting the
                            sentence. */}
                        {row.relatedKeyword ? (
                          <s-text color="subdued">{`From: ${row.relatedKeyword}`}</s-text>
                        ) : null}
                        <s-text color="subdued">{matchTypeHelp[row.matchType]}</s-text>
                      </s-stack>
                    </s-stack>
                  </s-box>
                );
              })}
            </s-stack>
          </s-stack>
        ) : null}

        {/* ── already on this campaign ────────────────────────────────── */}
        <s-stack gap="small-200">
          {negatives.length === 0 ? (
            <s-heading>On this campaign · {negatives.length}</s-heading>
          ) : (
            <s-stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
              <s-heading>On this campaign · {negatives.length}</s-heading>
              <s-button
                variant="tertiary"
                icon={listOpen ? "chevron-up" : "chevron-down"}
                onClick={() => setListOpen((open) => !open)}
              >
                {listOpen ? "Hide" : "Show"}
              </s-button>
            </s-stack>
          )}

          {negatives.length === 0 ? (
            <s-paragraph color="subdued">
              None yet. A campaign launches perfectly well without any — they are how you stop
              paying for searches that were never going to convert.
            </s-paragraph>
          ) : !listOpen ? (
            /* COLLAPSED: the split, not just a total — the two levels are
               different Google criteria, and which is which is the thing worth
               opening the list for. */
            <s-paragraph color="subdued">
              {collapsedNegativesSummary(campaignLevel.length, adGroupLevel.length)}
            </s-paragraph>
          ) : (
            <s-stack gap="base">
              <StoredGroup
                title="Whole campaign"
                rows={campaignLevel}
                locked={locked}
                busy={busy}
                help={matchTypeHelp}
                groupName={groupName}
                onEdit={openEdit}
                onRemove={(row) => void remove(row)}
              />
              <StoredGroup
                title="One ad group only"
                rows={adGroupLevel}
                locked={locked}
                busy={busy}
                help={matchTypeHelp}
                groupName={groupName}
                onEdit={openEdit}
                onRemove={(row) => void remove(row)}
              />
            </s-stack>
          )}
        </s-stack>
      </s-stack>

      <ConfirmModal
        open={adding || editing !== null}
        onClose={() => {
          setAdding(false);
          setEditing(null);
        }}
        heading={editing ? "Edit negative keyword" : "Add a negative keyword"}
        confirmLabel={editing ? "Save changes" : "Add"}
        busy={busy}
        onConfirm={() => {
          if (text.trim() === "") return;
          void save();
        }}
      >
        <s-stack gap="base">
          <s-paragraph color="subdued">
            Stored with this build. It reaches Google Ads when the campaign is launched.
          </s-paragraph>
          {error ? <ProblemBanner tone="critical" message={error} /> : null}

          <s-text-field
            label="Term"
            value={text}
            maxLength={200}
            onInput={(event) => setText(event.currentTarget.value)}
            placeholder="free templates"
          />

          <s-select
            label="Match type"
            value={matchType}
            details={matchTypeHelp[matchType]}
            onChange={(event) => setMatchType(event.currentTarget.value)}
          >
            {KEYWORD_MATCH_TYPE_VALUES.map((type) => (
              <s-option key={type} value={type}>
                {type}
              </s-option>
            ))}
          </s-select>

          <s-select
            label="Applies to"
            value={level}
            onChange={(event) => setLevel(event.currentTarget.value)}
          >
            <s-option value="campaign">The whole campaign</s-option>
            <s-option value="ad_group" disabled={adGroups.length === 0}>
              {`One ad group${adGroups.length === 0 ? " — none planned yet" : ""}`}
            </s-option>
          </s-select>

          {level === "ad_group" && adGroups.length > 0 ? (
            <s-select
              label="Ad group"
              value={adGroupId}
              onChange={(event) => setAdGroupId(event.currentTarget.value)}
            >
              <s-option value="">Choose one</s-option>
              {adGroups.map((group) => (
                <s-option key={group.id} value={group.id}>
                  {group.name}
                </s-option>
              ))}
            </s-select>
          ) : null}
        </s-stack>
      </ConfirmModal>
    </s-section>
  );
}

/** Identity for selection. Text AND match type — the same word at two match
 *  types is two different criteria, and Google treats them as such. */
function key(row: RecommendedNegative): string {
  return `${row.text}|${row.matchType}|${row.level}|${row.adGroupId ?? ""}`;
}

function StoredGroup({
  title,
  rows,
  locked,
  busy,
  help,
  groupName,
  onEdit,
  onRemove,
}: {
  title: string;
  rows: StoredNegative[];
  locked: boolean;
  busy: boolean;
  help: Record<string, string>;
  groupName: (id: string | null) => string | null;
  onEdit: (row: StoredNegative) => void;
  onRemove: (row: StoredNegative) => void;
}) {
  if (rows.length === 0) return null;

  return (
    <s-stack gap="small-200">
      <s-text color="subdued" type="strong">
        {`${title} · ${rows.length}`}
      </s-text>
      <s-stack gap="small-300">
        {rows.map((row) => (
          <s-box key={row.id} padding="small" border="base" borderRadius="base">
            <s-stack direction="inline" gap="small-200" alignItems="center" justifyContent="space-between">
              <s-stack gap="small-300">
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-text type="strong">{row.text}</s-text>
                  <s-badge tone="neutral">{row.matchType}</s-badge>
                  {/* THE SOURCE IS SHOWN, so a term this app proposed is never
                      presented back as the merchant's own decision. */}
                  <s-badge tone={row.source === "manual" ? "neutral" : "info"}>
                    {row.source === "manual" ? "Yours" : "Suggested"}
                  </s-badge>
                  {row.adGroupId ? (
                    <s-badge tone="neutral">{groupName(row.adGroupId) ?? "ad group"}</s-badge>
                  ) : null}
                </s-stack>
                {row.reason ? <s-paragraph>{row.reason}</s-paragraph> : null}
                <s-text color="subdued">{help[row.matchType]}</s-text>
              </s-stack>

              {!locked ? (
                <s-stack direction="inline" gap="small-300">
                  <s-button variant="tertiary" onClick={() => onEdit(row)} disabled={busy}>
                    Edit
                  </s-button>
                  <s-button variant="tertiary" onClick={() => onRemove(row)} disabled={busy}>
                    Remove
                  </s-button>
                </s-stack>
              ) : null}
            </s-stack>
          </s-box>
        ))}
      </s-stack>
    </s-stack>
  );
}
