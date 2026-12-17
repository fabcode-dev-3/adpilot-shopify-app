import { META_ADS_ENABLED } from "../../ui/features";
import type { AssistantContext } from "../context";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT A QUESTION IS ABOUT — pure, deterministic, no model.
//
// Two decisions, both made BEFORE any retrieval so the model only ever sees the
// knowledge the question needs:
//
//   1. PLATFORM SEPARATION. Google and Meta data stay apart unless the question
//      EXPLICITLY asks across them. On a campaign page that means naming the
//      other platform or asking about "all campaigns" / "overall" / a comparison;
//      at the workspace level, naming ONE platform narrows the facts to it.
//   2. TOPICS, which decide how much of a campaign's saved data is included —
//      the full keyword list only for a keyword question, the daily series only
//      for a trend question. An unrecognised question gets the default set,
//      never nothing.
//
// Deliberately a keyword match, not a model call: it is cheap, testable, and a
// miss degrades to the DEFAULT set (a slightly larger prompt), never to a wrong
// platform — a question that names neither platform is never widened across
// them on a campaign page.
// ─────────────────────────────────────────────────────────────────────────────

export const TOPICS = [
  "stats",
  "trend",
  "keywords",
  "ads",
  "creative",
  "policy",
  "recommendations",
  "status",
  "budget",
  "targeting",
  "products",
  "store",
] as const;
export type Topic = (typeof TOPICS)[number];

export interface QuestionAnalysis {
  mentionsGoogle: boolean;
  mentionsMeta: boolean;
  /** An explicit ask across the business / both platforms. */
  crossPlatform: boolean;
  /** At workspace scope: which platforms' facts to include. */
  platforms: { google: boolean; meta: boolean };
  topics: Set<Topic>;
  /** No topic recognised — the default set is used. */
  general: boolean;
}

const GOOGLE = /\b(google|adwords|search ads?|search campaigns?|shopping campaigns?|pmax|performance max)\b/i;
const META = /\b(meta|facebook|instagram|fb|ig|reels?)\b/i;
const ACROSS =
  /\b(all (?:of )?(?:my |our |the )?(?:campaigns|ads|platforms|channels)|every campaign|across|both platforms|both (?:google|meta)|overall|whole business|entire business|(?:the )?business as a whole|compare|comparison|versus|vs\.?|other platforms?|each platform|which platform)\b/i;

const TOPIC_PATTERNS: Record<Topic, RegExp> = {
  stats: /\b(stats?|statistics|perform\w*|results?|spend\w*|spent|cost|cpc|cpa|cpm|ctr|roas|clicks?|impressions?|conversions?|purchases?|reach|frequency|numbers?|metrics?|doing|going)\b/i,
  trend: /\b(trend\w*|daily|per day|each day|over time|week(?:ly)?|yesterday|last \d+ days|chart|graph|dropp?\w*|spik\w*|improv\w*|declin\w*|chang\w*)\b/i,
  keywords: /\b(keywords?|search terms?|queries|match types?|negatives?|bid\w*)\b/i,
  ads: /\b(ads?|ad copy|copy|headlines?|descriptions?|text|wording|call to action|cta)\b/i,
  creative: /\b(creatives?|images?|photos?|pictures?|visuals?|carousel|formats?)\b/i,
  policy: /\b(polic\w*|review\w*|approv\w*|reject\w*|disapprov\w*|compliance|violat\w*|ready|readiness|launch\w*|fail\w*|errors?|blocked|blockers?|problems?|issues?|wrong|broken)\b/i,
  recommendations: /\b(recommend\w*|suggest\w*|advice|advise|optimi[sz]\w*|improve|should i|what should|next steps?|fix|better)\b/i,
  status: /\b(status|running|live|active|paused|enabled|stopped|serving|delivering|delivery)\b/i,
  budget: /\b(budgets?|daily budget|spend limit|how much)\b/i,
  targeting: /\b(target\w*|audiences?|ages?|genders?|locations?|countr\w*|placements?|who sees)\b/i,
  products: /\b(products?|catalog(?:ue)?|inventory|stock|prices?|shopify|items?|skus?)\b/i,
  store: /\b(store|shop|brand|niche|website|site|business|crawl\w*|audience description|tone|voice)\b/i,
};

export function analyseQuestion(question: string, context: AssistantContext): QuestionAnalysis {
  const mentionsGoogle = GOOGLE.test(question);
  // Meta Ads is switched off (lib/ui/features.ts): a mention of Meta selects nothing.
  const mentionsMeta = META_ADS_ENABLED && META.test(question);
  const across = ACROSS.test(question);

  let crossPlatform: boolean;
  if (context.campaign) {
    // On a campaign page the default is THIS platform only. Widen only on an
    // explicit ask: the other platform named, or a question across the business.
    const other = context.platform === "meta" ? mentionsGoogle : mentionsMeta;
    crossPlatform = other || across;
  } else {
    crossPlatform = across || (mentionsGoogle && mentionsMeta);
  }

  // Workspace level: naming exactly one platform (and not asking across)
  // narrows the facts to that platform.
  const platforms =
    !crossPlatform && mentionsGoogle !== mentionsMeta
      ? { google: mentionsGoogle, meta: mentionsMeta }
      : { google: true, meta: true };

  const topics = new Set<Topic>(TOPICS.filter((topic) => TOPIC_PATTERNS[topic].test(question)));
  return { mentionsGoogle, mentionsMeta, crossPlatform, platforms, topics, general: topics.size === 0 };
}

/** Whether a topic's detail belongs in the facts: asked for, or no topic recognised. */
export function wants(analysis: QuestionAnalysis, ...topics: Topic[]): boolean {
  return analysis.general || topics.some((topic) => analysis.topics.has(topic));
}

/** Heavy detail (full keyword list, daily series, every product) only when ASKED for. */
export function asksFor(analysis: QuestionAnalysis, ...topics: Topic[]): boolean {
  return topics.some((topic) => analysis.topics.has(topic));
}

const EXISTING_ASK =
  /\b(existing|old(?:er)?|previous|already (?:running|live|on|there)|ad accounts?|other campaigns|all (?:of )?(?:my |our |the )?campaigns|every campaign)\b/i;
const CAMPAIGN_WORD = /\bcampaigns?\b/i;

/**
 * Whether the question is about the campaigns already on the connected ad
 * account (the ones AutoAds AI did not necessarily create). At the workspace level
 * any question about "campaigns" is; on a campaign page only an explicit ask for
 * the existing / other / all campaigns is — a question about THIS campaign never
 * triggers a read of the whole account.
 */
export function asksAboutExistingCampaigns(question: string, context: AssistantContext): boolean {
  if (context.campaign) return EXISTING_ASK.test(question);
  return EXISTING_ASK.test(question) || CAMPAIGN_WORD.test(question);
}
