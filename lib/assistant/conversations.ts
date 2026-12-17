import { z } from "zod";
import {
  appendAssistantMessages,
  createAssistantConversation,
  findAssistantConversation,
  listAssistantMessages,
  MAX_MESSAGES_PER_CONVERSATION,
} from "../db/repo/assistant";
import type { AssistantConversationAttrs, AssistantMessageAttrs } from "../db/models/AssistantConversation";
import { contextHintSchema, EMPTY_CONTEXT, storableContext, type AssistantContext, type DescribableContext } from "./context";
import { buildExistingListSection, buildExternalFactSheet, EXISTING_LIST_ANSWER_FORMAT, EXTERNAL_ACTION_REFUSED, EXTERNAL_ANSWER_FORMAT } from "./external/facts";
import { guideFormatFor, guideRefForPath, renderGuideText } from "./guide/pages";
import { isEmptySnapshot, pageShowsLiveFigures, pageSnapshotSchema, renderPageSection, sanitizePageSnapshot, type PageSnapshot } from "./page/snapshot";
import { repositoryGuideSources, type GuideSources } from "./guide/sources";
import { externalWindow, productionExternalSources, type ExternalListResult, type ExternalReadResult, type ExternalSources } from "./external/sources";
import { resolveAssistantContext, type AssistantContextLookups } from "./resolve-context";
import { repositoryContextLookups } from "./context-lookups";
import { retrieveKnowledge, type KnowledgeSources, type KnowledgeWorkspace } from "./knowledge/retrieve";
import { repositoryKnowledgeSources } from "./knowledge/sources";
import type { AssistantKnowledge } from "./knowledge/types";
import { analyseQuestion, asksAboutExistingCampaigns } from "./answer/question";
import { buildFactSheet, type FactSheet } from "./answer/fact-sheet";
import { ANSWER_SYSTEM_PROMPT, EXTERNAL_ANSWER_SYSTEM_PROMPT, GUIDE_SYSTEM_PROMPT, LIVE_LIST_SYSTEM_PROMPT, buildAnswerPrompt, withPageRule, type HistoryMessage } from "./answer/prompt";
import { checkAnswer, collectSecrets, modelFailureFallback, refusedAnswerFallback } from "./answer/grounding";
import { anthropicAssistantModel, anthropicAssistantStreamModel, type AssistantModel, type AssistantStreamModel } from "./answer/model";
import { extractPartialAnswer, type AssistantStreamEvent } from "./stream";
import { EXTERNAL_WITHHELD_REASON, redactExpired, withheldReasonFor, WITHHELD_EXTERNAL_TEXT, WITHHELD_LIVE_FIGURES_TEXT } from "./retention";
import { ACTION_SYSTEM_PROMPT, detectActionIntent, parseModelAction, type ParsedModelAction } from "./actions/intent";
import { decideProposal, proposeAction, recoverInterruptedProposals, toPublicProposal, type ActionPorts, type DecideResult, type PublicProposal } from "./actions/flow";
import { productionActionPorts } from "./actions/ports";
import { planRetrieval } from "./intel/plan";
import { answerFormatFor, buildFocus, followUpsFor } from "./intel/focus";
import { degraded, productionIntelSources, type CountFacts, type EntityReadOutcome, type IntelSources } from "./intel/sources";
import { listAssistantActionProposals } from "../db/repo/assistant-actions";
import type { AssistantActionProposalAttrs } from "../db/models/AssistantActionProposal";

// ─────────────────────────────────────────────────────────────────────────────
// THE ASSISTANT'S CONVERSATION FLOW — Phase 3: grounded answers.
//
//   user message → the workspace (authorized by the caller) → the context hint,
//   resolved in THAT workspace → the user turn is SAVED → the question is
//   analysed → Phase 2 knowledge is retrieved for it → a fact sheet of only the
//   relevant, id-free facts → the model, through the metered door → the reply is
//   CHECKED → the checked answer, or an honest fallback, is saved.
//
// ADVISORY AND READ-ONLY — except for Phase 4's GUIDED ACTIONS. Nothing here
// reaches a Google, Meta or Shopify API. The model has no tools, and a reply
// claiming to have acted is refused.
//
// PHASE 4: when the user's OWN words directly ask for a change
// (`actions/intent.ts`), the model is also told which Meta actions exist and may
// return a structured `action`. That is only ever a PROPOSAL: it is validated
// against this workspace's current saved state, persisted, and shown as a
// deterministic message awaiting the user's explicit confirmation
// (`decideAssistantAction`, its own route). A read-only question never sees the
// action prompt and is handled exactly as in Phase 3.
//
// THE USER TURN IS SAVED BEFORE THE MODEL IS CALLED, so a timeout, a rate limit
// or a refused reply never loses the question or the context it was asked in —
// the conversation shows the question and a fallback that says what happened.
//
// Every function takes a workspace the CALLER authorized through
// `assertWorkspaceAccess`; nothing here decides access.
// ─────────────────────────────────────────────────────────────────────────────

export const MAX_MESSAGE_CHARS = 4000;
const TITLE_CHARS = 60;

export const messageBodySchema = z
  .object({
    content: z.string().trim().min(1, "Write a message first.").max(MAX_MESSAGE_CHARS, `Keep a message under ${MAX_MESSAGE_CHARS} characters.`),
    context: contextHintSchema.optional(),
    // What the browser read off the page. Untrusted, capped, scrubbed and NEVER stored.
    page: pageSnapshotSchema.optional(),
  })
  .strict();

export const startBodySchema = z
  .object({
    content: messageBodySchema.shape.content.optional(),
    context: contextHintSchema.optional(),
    page: pageSnapshotSchema.optional(),
  })
  .strict();

export type Failure = { ok: false; status: 400 | 404 | 409; message: string };

/** Everything the flow reaches out to — injected so it is testable without the network. */
export interface AssistantDeps {
  lookups: AssistantContextLookups;
  sources: KnowledgeSources;
  model: AssistantModel;
  /** Phase 4's guided-action ports. Omitted → production (only reached on an action request). */
  actions?: ActionPorts;
  /** Phase B's reads: at most one live Google entity read, and saved counts. Omitted → production. */
  intel?: IntelSources;
  /** The streaming variant of `model`, used only when the caller asked for a stream. */
  streamModel?: AssistantStreamModel;
  /** Live reads for a campaign that already exists on the ad account. Omitted → production. */
  external?: ExternalSources;
  /** What the campaign being built already holds, for a question asked from a build page. Omitted → production. */
  guide?: GuideSources;
}

export const productionAssistantDeps: AssistantDeps = {
  lookups: repositoryContextLookups,
  sources: repositoryKnowledgeSources,
  model: anthropicAssistantModel,
  streamModel: anthropicAssistantStreamModel,
};

/** Where a streamed turn's events go. Errors writing to it never affect the turn. */
export type StreamSink = (event: AssistantStreamEvent) => void;

/**
 * How the assistant's turn came out. `answered` is the only one showing model
 * text. `proposed` = a guided action awaits confirmation; `action_refused` = an
 * action was asked for and deterministically refused. Neither changed anything.
 */
export type TurnOutcome = "answered" | "refused" | "model_failed" | "proposed" | "action_refused";

export interface TurnResult {
  messages: AssistantMessageAttrs[];
  context: AssistantContext;
  /** What was retrieved for the question — returned, never persisted. */
  knowledge: AssistantKnowledge;
  outcome: TurnOutcome;
  /** The guided-action proposal this turn made, if any. */
  proposal: PublicProposal | null;
  /** Up to three follow-up questions for an ANSWERED turn — derived from the plan, no read, no model. */
  followUps: string[];
  /** Whether a planned live read happened, and why not when it did not. Returned, never persisted. */
  liveData: LiveDataStatus;
}

export type LiveDataStatus =
  | { requested: false }
  | { requested: true; status: "ok" }
  | { requested: true; status: "unavailable"; category: string; reason: string };

function titleFrom(content: string | undefined, context: AssistantContext): string {
  const text = content?.replace(/\s+/g, " ").trim();
  if (text) return text.length > TITLE_CHARS ? `${text.slice(0, TITLE_CHARS - 1)}…` : text;
  return context.campaign ? `About “${storableContext(context).campaign?.name}”`.slice(0, TITLE_CHARS) : "New conversation";
}

const PREPARE_FAILED =
  "I couldn't prepare your saved data for this question, so no answer was generated and nothing was charged. " +
  "Your question and the page it was asked from are saved, and nothing in your accounts was changed.";

const ACTION_PREPARE_FAILED =
  "I couldn't check that change against your saved data, so I haven't proposed it. Nothing was changed. Try again shortly.";

const FULL_MESSAGE = `This conversation has reached ${MAX_MESSAGES_PER_CONVERSATION} messages. Start a new one to continue.`;

async function answerTurn(
  workspace: KnowledgeWorkspace,
  userId: string,
  conversationId: string,
  content: string,
  context: AssistantContext,
  deps: AssistantDeps,
  now: Date,
  sink?: StreamSink,
  page?: PageSnapshot,
): Promise<({ ok: true } & TurnResult) | Failure> {
  const emit = (event: AssistantStreamEvent) => {
    try {
      sink?.(event);
    } catch {
      // A closed client never fails the turn: the checked answer is still saved.
    }
  };
  const ws = workspace.id;
  const conversation = await findAssistantConversation(ws, conversationId);
  if (!conversation) return { ok: false, status: 404, message: "That conversation was not found." };
  // Room for the question AND its answer, so a question is never left unanswered by the cap.
  if (conversation.messageCount + 2 > MAX_MESSAGES_PER_CONVERSATION) return { ok: false, status: 409, message: FULL_MESSAGE };

  // Transient answers past their window are never reused as history.
  const earlier = (await listAssistantMessages(ws, conversationId)).map((m) => redactExpired(m, now));

  // ── 1. save the question first ──
  const asked = await appendAssistantMessages(ws, conversationId, [{ role: "user", kind: "text", content, context: storableContext(context), userId }], now);
  if (asked === null) return { ok: false, status: 404, message: "That conversation was not found." };
  if (asked === "full") return { ok: false, status: 409, message: FULL_MESSAGE };

  emit({ type: "status", stage: "reading" });

  // ── 2. retrieve only what the question needs ──
  const analysis = analyseQuestion(content, context);
  // Phase 4: a DIRECT request for a change, read from the user's own words only.
  const intent = detectActionIntent(content);
  // Phase B: what the question needs — entity, metric, window and the (at most one) live read.
  const plan = planRetrieval(content, context);
  const intel = deps.intel ?? productionIntelSources;
  const isExternal = Boolean(context.external && context.campaign && context.platform);
  // A named day on Google is read from the saved daily series, so the window must reach back to it.
  const windowOption = plan.date && context.platform === "google" ? { windowDays: 90 as const } : plan.windowExplicit ? { windowDays: plan.windowDays } : {};
  // Meta per-object trends and named days come from the saved DAILY rows.
  const metaLevel = plan.entity === "ad" ? "ad" : plan.entity === "ad_set" ? "adset" : "campaign";
  const wantsMetaDaily =
    !isExternal && context.platform === "meta" && Boolean(context.campaign) && (plan.date !== null || (plan.intent === "trend" && metaLevel !== "campaign"));
  // A per-object trend defaults to the last 7 days (bounded) unless the user named a window.
  const metaDays: 7 | 14 | 30 = plan.windowExplicit ? (plan.windowDays >= 30 ? 30 : plan.windowDays === 14 ? 14 : 7) : 7;
  // A campaign that already exists on the ad account (not created in AutoAds AI) is read LIVE
  // and answered from its own fact sheet; none of AutoAds AI's saved-campaign retrieval applies.
  const externalActionAsk = isExternal && intent.requested;
  // What the browser read off the page. Untrusted: scrubbed again here, never stored, and
  // never offered to an action request (a change is proposed from the user's words and
  // AutoAds AI's own data only, not from text on a page).
  const pageClean = page && !intent.requested ? sanitizePageSnapshot(page) : null;
  const pageSection = pageClean && !isEmptySnapshot(pageClean) ? renderPageSection(pageClean) : null;
  const externalRead: ExternalReadResult | null =
    isExternal && !externalActionAsk && context.campaign && context.platform
      ? await (deps.external ?? productionExternalSources)
          .read({ workspaceId: ws, platform: context.platform, campaignId: context.campaign.id, days: externalWindow(plan.windowDays) })
          .catch(() => null)
      : null;
  const liveRead = isExternal ? null : plan.liveReads[0] ?? null;
  // A question asked from a campaign-building page is about filling that page in.
  const guideRef = isExternal || context.campaign ? null : guideRefForPath(context.page?.path);
  // The campaigns already on the connected ad account, read live — only when the
  // question is about campaigns, and never on a build page (where "campaign" is the draft).
  const wantsExistingList = !isExternal && !guideRef && !intent.requested && asksAboutExistingCampaigns(content, context);
  const [guideBuild, existingListRead]: [string[] | null, ExternalListResult | null] = await Promise.all([
    guideRef
      ? (deps.guide ?? repositoryGuideSources).buildSoFar(ws, guideRef).catch(() => null)
      : Promise.resolve(null),
    wantsExistingList
      ? (deps.external ?? productionExternalSources)
          .list({ workspaceId: ws, platforms: analysis.platforms, days: externalWindow(plan.windowDays) })
          .catch((): ExternalListResult => ({
            google: analysis.platforms.google ? { ok: false, message: "The campaigns could not be read just now." } : null,
            meta: analysis.platforms.meta ? { ok: false, message: "The campaigns could not be read just now." } : null,
          }))
      : Promise.resolve(null),
  ]);
  const [primary, overview, entities] = await Promise.all([
    retrieveKnowledge(workspace, isExternal ? { ...EMPTY_CONTEXT, page: context.page } : context, deps.sources, now, windowOption),
    // The other platform is read ONLY on an explicit cross-platform ask from a campaign page.
    !isExternal && context.campaign && analysis.crossPlatform
      ? retrieveKnowledge(workspace, { ...EMPTY_CONTEXT, page: context.page }, deps.sources, now)
      : Promise.resolve(null),
    // ONE live, read-only Google read, for the campaign the context resolved — never chosen by the model.
    liveRead && context.campaign
      ? intel
          .googleEntities({ workspaceId: ws, campaignId: context.campaign.id, read: liveRead, windowDays: plan.windowDays, date: plan.date, now })
          .catch((): EntityReadOutcome => degraded(liveRead, "unavailable"))
      : Promise.resolve(null),
  ]);
  const metaDaily =
    wantsMetaDaily && context.campaign
      ? await intel
          .metaDaily({ workspaceId: ws, campaignId: context.campaign.id, level: metaLevel, days: metaDays, date: plan.date, now })
          .catch(() => ({ ok: false as const, reason: "The saved Meta daily figures could not be read just now." }))
      : null;
  // Counts come from AutoAds AI's saved structure — no platform call.
  let counts: CountFacts | null = null;
  if (!isExternal && plan.intent === "count" && context.campaign && context.platform) {
    const pipelineId =
      primary.google.status === "ok" && "detail" in primary.google.data ? primary.google.data.detail.build?.id ?? null : null;
    counts = await intel
      .counts({ workspaceId: ws, platform: context.platform, campaignId: context.campaign.id, pipelineId })
      .catch(() => null);
  }
  // ── 3. the facts and the prompt — an unexpected row shape must never strand the question ──
  let prepared: { sheet: FactSheet; prompt: string } | null = null;
  try {
    if (isExternal && context.platform) {
      let sheet = buildExternalFactSheet({
        platform: context.platform,
        header: externalRead?.header ?? { ok: false, notFound: false, message: "The campaign could not be read just now." },
        facts: externalRead?.facts ?? null,
        now,
      });
      if (pageSection) sheet = { ...sheet, text: `${sheet.text}\n\n${pageSection}`, included: [...sheet.included, "What is on the page"] };
      const history: HistoryMessage[] = earlier.map((m) => ({
        role: m.role,
        kind: m.kind,
        content: m.content,
        context: (m.context ?? null) as DescribableContext | null,
      }));
      prepared = { sheet, prompt: buildAnswerPrompt({ sheet, history, question: content, format: EXTERNAL_ANSWER_FORMAT }) };
    } else {
    const focus = buildFocus({ plan, context, primary, entities, counts, metaDaily, now });
    let sheet = buildFactSheet({ primary, overview, context, analysis, now, focus });
    let format = answerFormatFor(plan, focus);
    if (guideRef) {
      const guideText = [renderGuideText(guideRef.step), "", "## BUILD SO FAR", ...(guideBuild ?? ["Nothing is saved for this campaign yet, or it could not be read."])].join("\n");
      sheet = { ...sheet, text: `${sheet.text}\n\n${guideText}`, included: [...sheet.included, "Page guide"] };
      format = `${guideFormatFor(guideRef.step)}\n\n${format}`;
    }
    if (pageSection) {
      sheet = { ...sheet, text: `${sheet.text}\n\n${pageSection}`, included: [...sheet.included, "What is on the page"] };
    }
    if (existingListRead) {
      const section = buildExistingListSection({ ...existingListRead, now });
      sheet = { ...sheet, text: `${sheet.text}\n${section.text}`, included: [...sheet.included, ...section.included] };
      format = `${EXISTING_LIST_ANSWER_FORMAT}\n\n${format}`;
    }
    const history: HistoryMessage[] = earlier.map((m) => ({
      role: m.role,
      kind: m.kind,
      content: m.content,
      context: (m.context ?? null) as DescribableContext | null,
    }));
    prepared = { sheet, prompt: buildAnswerPrompt({ sheet, history, question: content, format }) };
    }
  } catch (err) {
    console.error("[assistant] preparing the facts failed:", err instanceof Error ? err.name : "unknown");
  }

  // ── 4. the model, through the metered door ──
  // STREAMED ONLY FOR A QUESTION: an action request's prose is never shown
  // (Phase 4), so there is nothing to preview and it takes the plain call.
  const baseSystem = isExternal
    ? EXTERNAL_ANSWER_SYSTEM_PROMPT
    : intent.requested
      ? ACTION_SYSTEM_PROMPT
      : guideRef
        ? GUIDE_SYSTEM_PROMPT
        : existingListRead
          ? LIVE_LIST_SYSTEM_PROMPT
          : ANSWER_SYSTEM_PROMPT;
  const request = {
    workspaceId: ws,
    system: pageSection ? withPageRule(baseSystem) : baseSystem,
    prompt: prepared?.prompt ?? "",
  };
  const streaming = Boolean(sink && deps.streamModel && !intent.requested && !externalActionAsk);
  let previewed = "";
  let raw = "";
  if (prepared && !externalActionAsk) emit({ type: "status", stage: "writing" });
  const result = prepared && !externalActionAsk
    ? await (streaming
        ? deps.streamModel!(request, (delta) => {
            raw += delta;
            const { text } = extractPartialAnswer(raw);
            // The preview only ever GROWS; anything else is not previewed at all.
            if (text.length > previewed.length && text.startsWith(previewed)) {
              emit({ type: "delta", text: text.slice(previewed.length) });
              previewed = text;
            }
          })
        : deps.model(request)
      ).catch(() => ({ ok: false as const, code: "network" as const, message: "", retryable: true, reason: "model_port_threw" }))
    : null;
  if (previewed) emit({ type: "status", stage: "checking" });

  // ── 5. check the reply; never show text that failed ──
  let reply: { kind: "text" | "notice" | "action"; content: string; id?: string };
  let outcome: TurnOutcome;
  let proposal: AssistantActionProposalAttrs | null = null;
  const actions = deps.actions ?? productionActionPorts;
  // The `action` member is read ONLY when the user directly asked for a change.
  const parsedAction: ParsedModelAction = intent.requested && !isExternal && result?.ok ? parseModelAction(result.value) : { kind: "none" };
  if (externalActionAsk) {
    // Never reaches the model: changes to an existing campaign are made with its own controls.
    reply = { kind: "action", content: EXTERNAL_ACTION_REFUSED };
    outcome = "action_refused";
  } else if (!prepared || !result) {
    reply = { kind: "notice", content: PREPARE_FAILED };
    outcome = "model_failed";
  } else if (!result.ok) {
    // WHY, for the server log only: the classified code and the door's fixed
    // reason (e.g. `json_syntax`, `truncated_at_max_tokens`, `stream_incomplete`).
    // Never the reply's text, the question or the workspace's data.
    console.warn(`[assistant] model reply not usable: ${result.code}${result.reason ? ` (${result.reason})` : ""}`);
    reply = { kind: "notice", content: modelFailureFallback(result) };
    outcome = "model_failed";
  } else if (parsedAction.kind !== "none") {
    // ── Phase 4: a proposal, or a deterministic refusal. The model's prose is never shown for an action. ──
    const guided = await proposeAction(actions, {
      workspaceId: ws,
      userId,
      conversationId,
      context,
      question: content,
      intent,
      parsed: parsedAction,
      now,
    }).catch(() => null);
    if (!guided) {
      reply = { kind: "action", content: ACTION_PREPARE_FAILED };
      outcome = "action_refused";
    } else if (guided.kind === "proposed") {
      reply = { kind: "action", content: guided.content, id: guided.messageId };
      proposal = guided.proposal;
      outcome = "proposed";
    } else {
      reply = { kind: "action", content: guided.content };
      outcome = "action_refused";
    }
  } else {
    const checked = checkAnswer(result.value, {
      factText: prepared.sheet.text,
      question: content,
      secrets: collectSecrets([primary, overview, context, entities], [ws, userId, conversationId]),
    });
    if (checked.ok) {
      reply = { kind: "text", content: checked.answer };
      outcome = "answered";
    } else {
      // The checker's category, with the offending value stripped out.
      console.warn(`[assistant] answer refused by the checker: ${checked.reason.replace(/\s*\([^)]*\)/g, "")}`);
      reply = { kind: "notice", content: refusedAnswerFallback(prepared.sheet.included) };
      outcome = "refused";
    }
  }

  // The preview was UNCHECKED text. Unless the checked answer is what was saved, retract it.
  if (previewed && outcome !== "answered") emit({ type: "reset" });

  // §3.5.2: live per-ad / per-ad-group figures are never stored. Such an answer is
  // SAVED as a placeholder and returned in full in THIS response only (retention.ts).
  const listHadLiveRows = Boolean(
    existingListRead && [existingListRead.google, existingListRead.meta].some((r) => r?.ok && r.rows.length > 0),
  );
  // A page that shows LIVE platform figures (the campaigns list, an existing campaign) may
  // have put them in the answer when the screen was read — so that answer is not stored either.
  const livePlaceholder = isExternal || listHadLiveRows || (pageSection !== null && pageShowsLiveFigures(context.page?.path));
  const withheld =
    outcome === "answered"
      ? livePlaceholder
        ? EXTERNAL_WITHHELD_REASON
        : withheldReasonFor(liveRead, Boolean(entities?.ok))
      : null;
  const stored = await appendAssistantMessages(
    ws,
    conversationId,
    [
      {
        id: reply.id,
        role: "assistant",
        kind: reply.kind,
        content: withheld ? (livePlaceholder ? WITHHELD_EXTERNAL_TEXT : WITHHELD_LIVE_FIGURES_TEXT) : reply.content,
        context: storableContext(context),
        userId: null,
        ...(withheld ? { transientReason: withheld } : {}),
      },
    ],
    now,
  );
  // The live answer exists only in memory, for the response.
  const answered = Array.isArray(stored) && withheld ? stored.map((m) => ({ ...m, content: reply.content })) : stored;
  if (answered === null || answered === "full") {
    // A proposal whose message was never shown must never be confirmable.
    if (proposal) {
      await actions.closeProposal(ws, { conversationId, proposalId: proposal._id, to: "cancelled", now }).catch(() => null);
    }
    return { ok: false, status: 409, message: "Your question was saved, but the answer could not be. Try asking again in a new conversation." };
  }
  return {
    ok: true,
    messages: [...asked, ...answered],
    context,
    knowledge: primary,
    outcome,
    proposal: proposal ? toPublicProposal(proposal) : null,
    followUps:
      outcome === "answered"
        ? followUpsFor(plan, context, [...earlier.filter((m) => m.role === "user").map((m) => m.content), content])
        : [],
    liveData: isExternal
      ? externalActionAsk
        ? { requested: false }
        : externalRead?.facts.ok
          ? { requested: true, status: "ok" }
          : {
              requested: true,
              status: "unavailable",
              category: "unavailable",
              reason: externalRead && !externalRead.facts.ok ? externalRead.facts.message : "The campaign could not be read just now.",
            }
      : existingListRead
      ? [existingListRead.google, existingListRead.meta].some((r) => r?.ok)
        ? { requested: true, status: "ok" }
        : { requested: true, status: "unavailable", category: "unavailable", reason: "The campaigns on your ad account could not be read just now." }
      : !liveRead
      ? { requested: false }
      : entities?.ok
        ? { requested: true, status: "ok" }
        : { requested: true, status: "unavailable", category: entities?.ok === false ? entities.category : "unavailable", reason: entities?.ok === false ? entities.reason : "Not read." },
  };
}

/** Start a conversation in this workspace, optionally with a first message. */
export async function startConversation(
  workspace: KnowledgeWorkspace,
  userId: string,
  body: z.infer<typeof startBodySchema>,
  deps: AssistantDeps = productionAssistantDeps,
  now: Date = new Date(),
  sink?: StreamSink,
): Promise<
  | {
      ok: true;
      conversation: AssistantConversationAttrs;
      messages: AssistantMessageAttrs[];
      context: AssistantContext;
      knowledge: AssistantKnowledge | null;
      outcome: TurnOutcome | null;
      proposal: PublicProposal | null;
      followUps: string[];
      liveData: LiveDataStatus;
    }
  | Failure
> {
  const resolved = await resolveAssistantContext(workspace.id, body.context, deps.lookups);
  if (!resolved.ok) return resolved;

  const conversation = await createAssistantConversation(workspace.id, {
    userId,
    title: titleFrom(body.content, resolved.context),
    context: storableContext(resolved.context),
    now,
  });
  if (!body.content) {
    return { ok: true, conversation, messages: [], context: resolved.context, knowledge: null, outcome: null, proposal: null, followUps: [], liveData: { requested: false } };
  }

  const turn = await answerTurn(workspace, userId, conversation._id, body.content, resolved.context, deps, now, sink, body.page);
  if (!turn.ok) return turn;
  const fresh = (await findAssistantConversation(workspace.id, conversation._id)) ?? conversation;
  return {
    ok: true,
    conversation: fresh,
    messages: turn.messages,
    context: turn.context,
    knowledge: turn.knowledge,
    outcome: turn.outcome,
    proposal: turn.proposal,
    followUps: turn.followUps,
    liveData: turn.liveData,
  };
}

/** Post one message to a conversation OF THIS WORKSPACE, and answer it. */
export async function postMessage(
  workspace: KnowledgeWorkspace,
  userId: string,
  conversationId: string,
  body: z.infer<typeof messageBodySchema>,
  deps: AssistantDeps = productionAssistantDeps,
  now: Date = new Date(),
  sink?: StreamSink,
): Promise<({ ok: true } & TurnResult) | Failure> {
  // The conversation first: another workspace's conversation id is "not found"
  // before its context is even looked at.
  const conversation = await findAssistantConversation(workspace.id, conversationId);
  if (!conversation) return { ok: false, status: 404, message: "That conversation was not found." };

  const resolved = await resolveAssistantContext(workspace.id, body.context, deps.lookups);
  if (!resolved.ok) return resolved;

  return answerTurn(workspace, userId, conversationId, body.content, resolved.context, deps, now, sink, body.page);
}

/**
 * A conversation, its messages and its guided-action proposals (public shape),
 * or null when it is not this workspace's. A confirmation left `executing` by a
 * crashed process is closed as interrupted first (never re-run), so the
 * conversation shows the truth rather than "being carried out" forever.
 */
export async function loadConversation(
  workspaceId: string,
  conversationId: string,
  actions: ActionPorts = productionActionPorts,
  now: Date = new Date(),
): Promise<{ conversation: AssistantConversationAttrs; messages: AssistantMessageAttrs[]; proposals: PublicProposal[] } | null> {
  const conversation = await findAssistantConversation(workspaceId, conversationId);
  if (!conversation) return null;
  await recoverInterruptedProposals(actions, workspaceId, conversationId, now);
  const [messages, proposals] = await Promise.all([
    listAssistantMessages(workspaceId, conversationId),
    listAssistantActionProposals(workspaceId, conversationId),
  ]);
  return { conversation, messages: messages.map((m) => redactExpired(m, now)), proposals: proposals.map(toPublicProposal) };
}

export const decisionBodySchema = z.object({ decision: z.enum(["confirm", "cancel"]) }).strict();

/**
 * Phase 4: the user's EXPLICIT confirmation (or cancellation) of one proposal in
 * a conversation OF THIS WORKSPACE. The only path by which the assistant's
 * proposal reaches an existing deterministic action. See `actions/flow.ts`.
 */
export async function decideAssistantAction(
  workspaceId: string,
  userId: string,
  conversationId: string,
  proposalId: string,
  decision: z.infer<typeof decisionBodySchema>["decision"],
  actions: ActionPorts = productionActionPorts,
  now: Date = new Date(),
): Promise<DecideResult> {
  // The conversation first: another workspace's conversation is "not found"
  // before its proposal is even looked at.
  const conversation = await findAssistantConversation(workspaceId, conversationId);
  if (!conversation) return { ok: false, status: 404, message: "That conversation was not found.", proposal: null };
  return decideProposal(actions, { workspaceId, userId, conversationId, proposalId, decision, now });
}
