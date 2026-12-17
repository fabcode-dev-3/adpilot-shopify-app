import { META_ADS_ENABLED } from "../ui/features";
import type { AssistantContext } from "./context";
import type { AssistantKnowledge, GoogleCampaignKnowledge, GoogleOverview, MetaCampaignKnowledge, MetaOverview } from "./knowledge/types";
import { starterSuggestions, type Suggestion } from "./ui";

// ─────────────────────────────────────────────────────────────────────────────
// SUGGESTED QUESTIONS THAT FOLLOW THE ACCOUNT, not a fixed list.
//
// Built from the SAME saved knowledge the assistant answers from, so a suggestion is only
// ever offered when there is something behind it: "Why did my last launch fail?" appears
// only when a launch failed, "Compare Google and Meta" only when both are connected and
// have campaigns. Pure: it reads the knowledge it is handed and writes nothing.
//
// Every question here is one the assistant can answer from its saved data. Where the
// account has nothing relevant to point at, the fixed starter list tops the set up, so
// the drawer is never empty. A section that could not be read (`unavailable`) contributes
// nothing; a failed read is never turned into a suggestion about the account.
// ─────────────────────────────────────────────────────────────────────────────

const ask = (label: string, prompt = label): Suggestion => ({ label, prompt, kind: "ask", mode: "send" });
const MAX = 4;

const isGoogleOverview = (d: GoogleOverview | GoogleCampaignKnowledge): d is GoogleOverview => "campaigns" in d;
const isMetaOverview = (d: MetaOverview | MetaCampaignKnowledge): d is MetaOverview => "campaigns" in d;

function short(name: string, max = 28): string {
  const clean = name.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Dynamic questions first, then the fixed starters for whatever room is left. */
export function dynamicSuggestions(knowledge: AssistantKnowledge | null, context: AssistantContext | null): Suggestion[] {
  const fixed = starterSuggestions(context);
  if (!knowledge) return fixed;

  const picked: Suggestion[] = [];
  const add = (s: Suggestion) => {
    if (!picked.some((p) => p.prompt === s.prompt)) picked.push(s);
  };

  if (knowledge.scope === "workspace") workspaceQuestions(knowledge, add);
  else if (knowledge.scope === "google_campaign") googleCampaignQuestions(knowledge, add);
  else if (knowledge.scope === "meta_campaign") metaCampaignQuestions(knowledge, add);

  // Pending changes stay as the fixed list has them (Pause / Resume / budget): they are
  // actions the user chooses, not questions derived from the data.
  const actions = fixed.filter((s) => s.kind === "action");
  const questions = picked.slice(0, MAX);
  const blocked = inapplicableStarters(knowledge);
  for (const s of fixed) {
    if (questions.length >= MAX) break;
    if (s.kind === "ask" && !blocked.has(s.prompt) && !questions.some((q) => q.prompt === s.prompt)) questions.push(s);
  }
  return [...questions, ...actions];
}

/**
 * Fixed starters that make no sense for THIS account, so topping up cannot undo the point:
 * comparing two platforms when only one has campaigns, or asking which campaign needs
 * attention when none has launched.
 */
function inapplicableStarters(k: AssistantKnowledge): Set<string> {
  const out = new Set<string>();
  if (k.scope !== "workspace") return out;
  const google = k.google.status === "ok" && isGoogleOverview(k.google.data) ? k.google.data.campaigns.length : 0;
  const meta = k.meta.status === "ok" && isMetaOverview(k.meta.data) ? k.meta.data.campaigns.length : 0;
  // A section that could not be read says nothing about the account: block only on real data.
  // Meta Ads is switched off (lib/ui/features.ts): no comparison with it is ever suggested.
  const readable = k.google.status === "ok" && (!META_ADS_ENABLED || k.meta.status === "ok");
  if (META_ADS_ENABLED && readable && !(google > 0 && meta > 0)) out.add("Compare my Google Ads and Meta campaigns.");
  if (readable && google + meta === 0) out.add("Which campaign needs my attention right now?");
  return out;
}

// ── the whole business ──────────────────────────────────────────────────────

function workspaceQuestions(k: AssistantKnowledge, add: (s: Suggestion) => void): void {
  const states = k.workspace.status === "ok" ? k.workspace.data.connections : null;
  const googleOn = states?.google === "connected";
  const metaOn = states?.meta === "connected";
  const google = k.google.status === "ok" && isGoogleOverview(k.google.data) ? k.google.data : null;
  const meta = k.meta.status === "ok" && isMetaOverview(k.meta.data) ? k.meta.data : null;

  // Nothing connected yet: the useful question is how to start.
  if (states && !googleOn && !metaOn) {
    add(ask("How do I get started?", "What should I set up first to launch my first campaign?"));
    add(ask("Connect Google Ads", "How do I connect my Google Ads account?"));
    if (META_ADS_ENABLED) add(ask("Connect Meta", "How do I connect my Meta ad account?"));
    return;
  }

  // A launch that failed is the most urgent thing to explain.
  const failedBuild = [...(google?.builds ?? []), ...(meta?.builds ?? [])].find((b) => b.stage === "launch_failed" || b.lastErrorCode);
  if (failedBuild) {
    add(ask(`Why did “${short(failedBuild.name)}” fail?`, `Why did the launch of "${failedBuild.name}" fail, and what should I change?`));
  }

  // A campaign that was deleted on the platform can be relaunched.
  const removed = [...(google?.campaigns ?? []), ...(meta?.campaigns ?? [])].filter((c) => c.status === "removed");
  if (removed.length > 0) {
    add(ask(removed.length === 1 ? "Can I relaunch my deleted campaign?" : "Which campaigns were deleted?", "Which of my campaigns were removed, and can I relaunch them?"));
  }

  // Unfinished drafts.
  const drafts = [...(google?.builds ?? []), ...(meta?.builds ?? [])].filter((b) => b.stage !== "launched" && b.stage !== "launch_failed" && !b.lastErrorCode);
  if (drafts.length > 0) {
    add(ask(drafts.length === 1 ? `What is left on “${short(drafts[0].name)}”?` : "Which drafts are unfinished?", "Which of my campaign drafts are not finished, and what is left to do on each?"));
  }

  const launched = (google?.campaigns.length ?? 0) + (meta?.campaigns.length ?? 0);
  if (launched > 0) {
    add(ask("What needs attention?", "Which campaign needs my attention right now?"));
    // Comparing two platforms only makes sense when both have something to compare.
    if (META_ADS_ENABLED && (google?.campaigns.length ?? 0) > 0 && (meta?.campaigns.length ?? 0) > 0) {
      add(ask("Google vs Meta", "Compare my Google Ads and Meta campaigns."));
    } else {
      const only = (google?.campaigns.length ?? 0) > 0 ? "Google Ads" : "Meta";
      add(ask(`How is ${only} doing?`, `How are my ${only} campaigns doing overall?`));
    }
    const paused = [...(google?.campaigns ?? []), ...(meta?.campaigns ?? [])].filter((c) => c.status === "paused");
    if (paused.length > 0) {
      add(ask(paused.length === 1 ? `Why is “${short(paused[0].name)}” paused?` : "Which campaigns are paused?", "Which of my campaigns are paused, and why?"));
    }
  } else if (googleOn || metaOn) {
    // Connected but nothing launched.
    add(ask("What should I launch first?", "I have connected my account but not launched anything. What should my first campaign be?"));
  }

  if (k.shopify.status === "ok" && k.shopify.data.counts.total > 0) {
    add(ask("Which products to advertise?", "Which of my products would be best to advertise first?"));
  }
  if (k.store.status === "ok" && k.store.data.activeCrawl === null) {
    add(ask("Why no store data yet?", "Why has AutoAds AI not read my store yet, and what should I do?"));
  }
  add(ask("Business overview", "How is this business doing overall?"));
}

// ── one Google campaign ─────────────────────────────────────────────────────

function googleCampaignQuestions(k: AssistantKnowledge, add: (s: Suggestion) => void): void {
  if (k.google.status !== "ok" || isGoogleOverview(k.google.data)) return;
  const g = k.google.data;
  const status = g.detail.campaign.status;

  if (status === "removed") add(ask("Can I relaunch this?", "This campaign was removed. Can I relaunch it, and what will change?"));
  if (status === "paused") add(ask("Why is it paused?", "Why is this campaign paused, and is it safe to resume it?"));
  if (g.review.status === "ok" && (g.review.data.lastErrorCode || g.review.data.failedChanges.length > 0)) {
    add(ask("Why did a change fail?", "A change to this campaign failed. What went wrong and what should I do?"));
  }
  if (g.review.status === "ok" && ["needs_revision", "manual_review"].includes(g.review.data.adCopyPolicy?.status ?? "")) {
    add(ask("Fix my ad copy review", "My ad copy review flagged problems. What should I change?"));
  }
  if (g.stats.status !== "ok") add(ask("Why are there no stats?", "Why are there no performance figures for this campaign yet?"));
  else {
    add(ask("How is it performing?", "How is this campaign performing?"));
    if (g.recommendations.status === "ok" && g.recommendations.data.findings.length > 0) {
      const n = g.recommendations.data.findings.length;
      add(ask(`Explain the ${n} ${n === 1 ? "finding" : "findings"}`, "What do the recommendations for this campaign say?"));
    }
  }
  if (g.detail.keywords.length > 0) add(ask("Top keywords", "Which keywords are spending the most in this campaign?"));
  if (g.detail.adGroups.length > 1) add(ask("Best ad group", "Which ad group is performing best?"));
}

// ── one Meta campaign ───────────────────────────────────────────────────────

function metaCampaignQuestions(k: AssistantKnowledge, add: (s: Suggestion) => void): void {
  if (k.meta.status !== "ok" || isMetaOverview(k.meta.data)) return;
  const m = k.meta.data;
  const status = m.detail.campaign.status;

  if (status === "removed") add(ask("Can I relaunch this?", "This campaign was deleted on Meta. Can I relaunch it, and what will change?"));
  if (status === "paused") add(ask("Why is it paused?", "Why is this campaign paused, and is it safe to resume it?"));
  if (m.review.status === "ok") {
    const launch = m.review.data.launch;
    if (launch && (launch.state === "failed" || launch.failureCode)) add(ask("Why did the launch fail?", "Why did the launch of this campaign fail, and what should I change?"));
    const policy = m.review.data.adPolicy;
    if (policy && ["needs_revision", "manual_review"].includes(policy.status)) add(ask("Fix my ad review", "My ad review flagged problems. What should I change?"));
    const blockers = m.review.data.readiness?.blockers.length ?? 0;
    if (blockers > 0) add(ask(`What blocks the launch? (${blockers})`, "What is stopping this campaign from launching, and how do I fix it?"));
  }
  if (m.stats.status !== "ok") add(ask("Why are there no stats?", "Why are there no performance figures for this campaign yet?"));
  else add(ask("How is it performing?", "How is this campaign performing?"));
  if (m.recommendations.status === "ok") {
    const pending = m.recommendations.data.items.filter((i) => i.status === "pending").length;
    if (pending > 0) add(ask(`Explain the ${pending} pending ${pending === 1 ? "recommendation" : "recommendations"}`, "What do the recommendations for this campaign say?"));
  }
  if (m.detail.targeting) add(ask("Who sees this ad?", "What does this campaign's ad set target?"));
}
