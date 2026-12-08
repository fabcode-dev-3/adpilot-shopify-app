import type { AssistantKnowledge, GoogleCampaignKnowledge, MetaCampaignKnowledge, Section } from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// "WHAT THE ASSISTANT CAN SEE" — one line per section, for the drawer. Pure.
//
// COUNTS AND STATES ONLY, never a figure: the drawer shows what was retrieved,
// not what it means. An unavailable or out-of-scope section says so in its own
// words rather than showing as empty.
// ─────────────────────────────────────────────────────────────────────────────

export interface KnowledgeLine {
  key: "workspace" | "store" | "google" | "meta" | "shopify";
  label: string;
  status: "ok" | "unavailable" | "not_in_scope";
  detail: string;
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function nested<T>(section: Section<T>, describe: (data: T) => string): string {
  return section.status === "ok" ? describe(section.data) : section.status === "not_in_scope" ? "not in scope" : "unavailable";
}

function isCampaign<T extends object>(data: object, key: keyof T): data is T {
  return key in data;
}

export function describeKnowledge(knowledge: AssistantKnowledge): KnowledgeLine[] {
  const line = <T>(key: KnowledgeLine["key"], label: string, section: Section<T>, describe: (data: T) => string): KnowledgeLine =>
    section.status === "ok"
      ? { key, label, status: "ok", detail: describe(section.data) }
      : { key, label, status: section.status, detail: section.reason };

  return [
    line("workspace", "Business", knowledge.workspace, (w) =>
      `Google Ads ${w.connections.google} · Meta ${w.connections.meta} · Shopify ${w.connections.shopify}`,
    ),
    line("store", "Store profile", knowledge.store, (s) =>
      s.activeCrawl ? `${s.niche ?? "Niche not set"} · crawled ${s.activeCrawl.crawledAt.slice(0, 10)}` : "No store crawl is live yet",
    ),
    line("google", "Google Ads", knowledge.google, (g) =>
      isCampaign<GoogleCampaignKnowledge>(g, "detail")
        ? [
            `campaign “${g.detail.campaign.name}”`,
            plural(g.detail.adGroups.length, "ad group"),
            plural(g.detail.keywords.length, "keyword"),
            plural(g.detail.ads.length, "ad"),
            `stats ${nested(g.stats, () => "saved")}`,
            `recommendations ${nested(g.recommendations, (r) => plural(r.findings.length, "finding"))}`,
            `review ${nested(g.review, (r) => r.adCopyPolicy?.status ?? "not run")}`,
          ].join(" · ")
        : `${plural(g.campaigns.length, "campaign")} · ${plural(g.builds.length, "build")}`,
    ),
    line("meta", "Meta", knowledge.meta, (m) =>
      isCampaign<MetaCampaignKnowledge>(m, "detail")
        ? [
            `campaign “${m.detail.campaign.name}”`,
            m.detail.adSet ? `ad set “${m.detail.adSet.name}”` : "no ad set recorded",
            m.detail.ad ? `ad “${m.detail.ad.name}”` : "no ad recorded",
            plural(m.detail.images.length, "image"),
            `stats ${nested(m.stats, (s) => s.state.replace(/_/g, " "))}`,
            `recommendations ${nested(m.recommendations, (r) => plural(r.items.length, "item"))}`,
            `review ${nested(m.review, (r) => r.adPolicy?.status ?? "not run")}`,
          ].join(" · ")
        : `${plural(m.campaigns.length, "campaign")} · ${plural(m.builds.length, "build")}`,
    ),
    line("shopify", "Shopify products", knowledge.shopify, (s) =>
      `${plural(s.counts.total, "product")} synced · ${s.products.length} shown`,
    ),
  ];
}
