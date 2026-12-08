import { connectMongo } from "../mongo";
import {
  StoreCrawl,
  StoreProfile,
  type StoreCrawlAttrs,
  type StoreProfileAttrs,
} from "../models";
import type { StoreCrawlTrigger } from "../../domain/vocabulary";
import { toSetUnset } from "../update";
import { setAndVerify, type VerifiableModel } from "../verify-write";
import {
  canActivate,
  checkDocBudget,
  isMutable,
  resumeStepFor,
  statusAfterWrite,
  type ActivationCandidate,
  type StoreCrawlStep,
} from "../../store/crawl-state";

// ─────────────────────────────────────────────────────────────────────────────
// STORE KNOWLEDGE: the only module that touches `store_profiles` and
// `store_crawls`.
//
// `workspaceId` is the FIRST ARGUMENT of every function here, which is what
// makes the tenancy filter impossible to forget (decision D9). Nothing outside
// `lib/db/` may import the models, so this file is the whole door.
//
// EVERY SAFETY PROPERTY OF THIS ARCHITECTURE IS ENFORCED HERE, IN ONE FILE, so
// a route handler cannot reach around it:
//
//   • the activation pointer moves in EXACTLY ONE function, and only when
//     `canActivate` — which reads the DATA, not the caller's word — agrees;
//   • an "active" crawl row is REFUSED for update, so history cannot be
//     rewritten and a live campaign's grounding cannot change under it;
//   • there is NO delete function for a single crawl. History is append-only;
//     the only removals are the workspace cascade and the retention prune, and
//     the prune keeps the active row whatever its age;
//   • every write reads back the paths it claims to have written, and repairs
//     through the native driver when Mongoose silently dropped them.
//
// THAT LAST ONE IS NOT DEFENSIVE PROGRAMMING FOR ITS OWN SAKE. Mongoose caches
// compiled models on its singleton and Next's HMR does not clear that cache, so
// a dev server started before a schema path existed holds a model whose strict
// mode REMOVES that path from the write: no error, a successful result, nothing
// stored. Both reference projects hit it four-plus times each, and every field
// in both of these collections is new. A silently empty `seedContext` would
// present as "the seed step does nothing" with no error anywhere to point at —
// which is exactly why `lib/db/verify-write.ts` exists, and this is its first
// caller.
// ─────────────────────────────────────────────────────────────────────────────

/** Raised for a REFUSED operation — never for a transport failure. */
export class StoreKnowledgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreKnowledgeError";
  }
}

/**
 * Writes `fields`, proves they landed, and throws if they did not.
 *
 * `setAndVerify` reports what happened rather than throwing, because its other
 * conceivable callers might reasonably continue. Here they may not: every path
 * that writes a crawl row goes on to tell the caller the row now holds something,
 * and reporting success for a document that does not hold it is the failure this
 * whole mechanism exists to remove.
 */
async function writeVerified(
  model: VerifiableModel,
  filter: Record<string, unknown>,
  fields: Record<string, unknown>,
  label: string,
): Promise<void> {
  if (Object.keys(fields).length === 0) return;
  const result = await setAndVerify(model, filter, fields);
  if (result.repaired) {
    console.error(
      `[store] ${label}: a schema-bound write dropped a path and was repaired through ` +
        `the raw driver. Restart the dev server — the compiled model is stale.`,
    );
  }
  if (!result.persisted) {
    throw new StoreKnowledgeError(
      `${label}: ${Object.keys(fields).join(", ")} could not be persisted. Nothing ` +
        `downstream may rely on this document — restart the server and try again.`,
    );
  }
}

// ── Reads ────────────────────────────────────────────────────────────────────

export async function findStoreProfile(
  workspaceId: string,
): Promise<StoreProfileAttrs | null> {
  await connectMongo();
  return StoreProfile.findOne({ workspaceId }).lean<StoreProfileAttrs>();
}

/**
 * One crawl. `{ _id, workspaceId }` — NEVER `_id` alone.
 *
 * Tenancy invariant 3: "A document id is never an authorization check." A crawl
 * id is a UUID, which makes guessing impractical and is not a permission model.
 */
export async function findStoreCrawl(
  workspaceId: string,
  crawlId: string,
): Promise<StoreCrawlAttrs | null> {
  await connectMongo();
  return StoreCrawl.findOne({ _id: crawlId, workspaceId }).lean<StoreCrawlAttrs>();
}

/** This Workspace's crawl history, newest first. Read-only; nothing here prunes. */
export async function listStoreCrawls(
  workspaceId: string,
  limit = 25,
): Promise<StoreCrawlAttrs[]> {
  await connectMongo();
  return StoreCrawl.find({ workspaceId })
    .sort({ crawledAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 100))
    .lean<StoreCrawlAttrs[]>();
}

/**
 * The most recent attempt, WHATEVER its status.
 *
 * What a retry notice reads: it needs the latest ATTEMPT, including a failed
 * one, which is precisely what the active pointer does not give it.
 */
export async function findLatestStoreCrawl(
  workspaceId: string,
): Promise<StoreCrawlAttrs | null> {
  await connectMongo();
  return StoreCrawl.findOne({ workspaceId }).sort({ crawledAt: -1 }).lean<StoreCrawlAttrs>();
}

/**
 * The most recent crawl that is still WRITEABLE, or null.
 *
 * "Writeable" means anything but `active` — see `isMutable`. That matters
 * because a SUPERSEDED row also carries status `active` (it is frozen, and the
 * status records that its own attempt fully succeeded), so filtering on the
 * status is what keeps both the current and every previous successful crawl out
 * of reach of a write.
 */
export async function findLatestMutableStoreCrawl(
  workspaceId: string,
): Promise<StoreCrawlAttrs | null> {
  await connectMongo();
  return StoreCrawl.findOne({ workspaceId, status: { $ne: "active" } })
    .sort({ crawledAt: -1 })
    .lean<StoreCrawlAttrs>();
}

/** Where a retry should resume for this Workspace, or null when nothing is pending. */
export async function resumePositionFor(
  workspaceId: string,
): Promise<{ crawl: StoreCrawlAttrs; step: StoreCrawlStep } | null> {
  const latest = await findLatestStoreCrawl(workspaceId);
  if (!latest) return null;
  const step = resumeStepFor(latest as ActivationCandidate);
  return step ? { crawl: latest, step } : null;
}

// ── Profile writes ───────────────────────────────────────────────────────────

/**
 * Finds or creates this Workspace's store profile.
 *
 * IDEMPOTENT on `workspaceId`, which is what makes a second crawl attempt reuse
 * the row rather than collide with the unique index.
 *
 * `storeUrl` FOLLOWS THE WORKSPACE, and this is a deliberate divergence from the
 * reference, which fixes a store's URL permanently and refuses to change it. It
 * can do that because its URL is captured once during onboarding. Here
 * `Workspace.websiteUrl` is an editable settings field with its own validated
 * PATCH route, so "the URL is fixed" is not a promise this project can keep —
 * and quietly crawling the OLD address after a merchant corrected the new one
 * would be worse than following it. So the profile records the address the
 * current attempt is reading, each crawl row records the address IT read
 * (`store_crawls.storeUrl`), and history stays truthful across the change.
 *
 * DELIBERATELY DOES NOT TOUCH `activeCrawlId` — only `activateStoreCrawl` may.
 */
export async function ensureStoreProfile(
  workspaceId: string,
  storeUrl: string,
): Promise<StoreProfileAttrs> {
  await connectMongo();
  const now = new Date();

  const doc = await StoreProfile.findOneAndUpdate(
    { workspaceId },
    {
      $set: { storeUrl, updatedAt: now },
      $setOnInsert: {
        _id: crypto.randomUUID(),
        workspaceId,
        createdAt: now,
      },
    },
    { upsert: true, new: true },
  ).lean<StoreProfileAttrs>();

  if (!doc) {
    throw new StoreKnowledgeError("Could not create this business's store profile.");
  }
  return doc;
}

/**
 * Copies the identity fields of a crawl onto its profile.
 *
 * The profile is a READ-OPTIMISED PROJECTION of the active crawl, not a second
 * source of truth: it exists so a page can render a logo and a niche without
 * resolving the pointer and reading a second document. Called ONLY from
 * `activateStoreCrawl`, so the two can never describe different crawls.
 *
 * Through `toSetUnset`, so a field the new crawl could not source CLEARS the
 * stale value rather than leaving the previous crawl's answer behind captioned as
 * this one's. (`$set: { field: undefined }` is silently ignored by Mongo — see
 * lib/db/update.ts.)
 */
async function syncProfileFromCrawl(
  workspaceId: string,
  profileId: string,
  crawl: StoreCrawlAttrs,
): Promise<void> {
  const fields: Record<string, unknown> = {
    storeName: crawl.extracted?.storeName ?? null,
    logoUrl: crawl.extracted?.logoUrl ?? null,
    faviconUrl: crawl.extracted?.faviconUrl ?? null,
    ogImageUrl: crawl.extracted?.ogImageUrl ?? null,
    brandTone: crawl.extracted?.brandTone ?? null,
    brandVoice: crawl.extracted?.brandVoice ?? null,
    targetAudience: crawl.extracted?.targetAudience ?? null,
    niche: crawl.niche ?? null,
    nicheSource: crawl.nicheSource ?? null,
    nicheDerivation: crawl.nicheDerivation ?? null,
    crawledAt: crawl.crawledAt ?? null,
    // The crawl's own URL, so the profile describes what was actually read.
    storeUrl: crawl.storeUrl,
  };

  const filter = { _id: profileId, workspaceId };
  const { $set, $unset } = toSetUnset({ ...fields, updatedAt: new Date() });

  if ($unset && Object.keys($unset).length > 0) {
    await StoreProfile.updateOne(filter, { $unset });
  }
  if ($set) {
    await writeVerified(StoreProfile, filter, $set, "syncProfileFromCrawl");
  }
}

// ── Crawl writes ─────────────────────────────────────────────────────────────

/**
 * Starts a new crawl attempt.
 *
 * ALWAYS AN INSERT. There is no code path that turns an existing row into a new
 * attempt, which is what makes the history append-only rather than
 * append-only-by-convention.
 */
export async function createStoreCrawl(
  workspaceId: string,
  input: {
    storeProfileId: string;
    storeUrl: string;
    trigger: StoreCrawlTrigger;
  },
): Promise<StoreCrawlAttrs> {
  await connectMongo();
  const now = new Date();

  const created = await StoreCrawl.create({
    workspaceId,
    storeProfileId: input.storeProfileId,
    storeUrl: input.storeUrl,
    trigger: input.trigger,
    status: "crawling",
    crawledAt: now,
    createdAt: now,
    updatedAt: now,
  });

  const doc = created.toObject() as StoreCrawlAttrs;
  await writeVerified(
    StoreCrawl,
    { _id: doc._id, workspaceId },
    { trigger: input.trigger, status: "crawling", storeUrl: input.storeUrl },
    "createStoreCrawl",
  );
  return doc;
}

/**
 * Fields a caller may write to an in-progress crawl.
 *
 * `status` IS NOT ONE OF THEM. It is derived from what the row will actually
 * hold — a caller that could set it could mark an incomplete row "seeded" and
 * make it activatable.
 */
export type StoreCrawlPatch = Partial<
  Pick<
    StoreCrawlAttrs,
    | "extracted"
    | "niche"
    | "nicheSource"
    | "nicheDerivation"
    | "seedCandidates"
    | "seeds"
    | "seedContext"
    | "meta"
    | "snapshot"
    | "failedStep"
    | "error"
  >
>;

/**
 * Writes progress onto an in-progress crawl, then recomputes its status.
 *
 * TWO REFUSALS, both load-bearing:
 *
 *   • An "active" row is IMMUTABLE. Rewriting one would silently change the
 *     store knowledge every existing campaign reads, and would make the history
 *     a record of the present rather than of what happened.
 *
 *   • An OVER-BUDGET document is refused BEFORE the write. This is the guard
 *     that turns "the update fails with a driver error deep inside a 300-second
 *     request" into "the caller is told it tried to store raw provider output".
 */
export async function updateStoreCrawl(
  workspaceId: string,
  crawlId: string,
  patch: StoreCrawlPatch,
): Promise<StoreCrawlAttrs> {
  await connectMongo();

  const current = await findStoreCrawl(workspaceId, crawlId);
  if (!current) throw new StoreKnowledgeError(`Crawl ${crawlId} not found.`);
  if (!isMutable(current.status)) {
    throw new StoreKnowledgeError(
      `Crawl ${crawlId} is ${current.status} and immutable — history is append-only. ` +
        `Start a new crawl instead.`,
    );
  }

  const merged = { ...current, ...patch } as StoreCrawlAttrs;

  const budget = checkDocBudget(merged);
  if (!budget.ok) throw new StoreKnowledgeError(`Crawl ${crawlId} refused — ${budget.reason}`);

  const status = statusAfterWrite(current.status, merged as ActivationCandidate);

  const filter = { _id: crawlId, workspaceId };
  const { $set, $unset } = toSetUnset({ ...patch, status, updatedAt: new Date() });

  if ($unset && Object.keys($unset).length > 0) {
    await StoreCrawl.updateOne(filter, { $unset });
  }
  if ($set) {
    await writeVerified(StoreCrawl, filter, $set, "updateStoreCrawl");
  }

  const updated = await findStoreCrawl(workspaceId, crawlId);
  if (!updated) throw new StoreKnowledgeError(`Crawl ${crawlId} disappeared mid-update.`);
  return updated;
}

/**
 * Records a failed attempt.
 *
 * LEAVES THE ACTIVATION POINTER STRICTLY ALONE. This function is the reason a
 * failed recrawl is safe: it writes only to the in-flight row, so whatever was
 * live before stays live and keeps serving.
 */
export async function failStoreCrawl(
  workspaceId: string,
  crawlId: string,
  step: StoreCrawlStep,
  message: string,
): Promise<StoreCrawlAttrs | null> {
  await connectMongo();

  const current = await findStoreCrawl(workspaceId, crawlId);
  if (!current) return null;
  if (!isMutable(current.status)) {
    throw new StoreKnowledgeError(`Crawl ${crawlId} is ${current.status} and immutable.`);
  }

  await StoreCrawl.updateOne(
    { _id: crawlId, workspaceId },
    { $set: { status: "failed", failedStep: step, error: message, updatedAt: new Date() } },
  );

  return findStoreCrawl(workspaceId, crawlId);
}

// ── Activation ───────────────────────────────────────────────────────────────

export interface ActivationResult {
  profile: StoreProfileAttrs;
  crawl: StoreCrawlAttrs;
  /** The crawl this one replaced, or null on a first activation. */
  previousCrawlId: string | null;
}

/**
 * THE ONLY function that moves `store_profiles.activeCrawlId`.
 *
 * Refuses unless `canActivate` agrees, so a half-built crawl cannot replace
 * working store knowledge. That check reads the DATA, not this caller's word.
 *
 * ORDERING IS DELIBERATE, AND SO IS ITS FAILURE MODE. There are no
 * multi-document transactions in this codebase (see lib/db/cascade.ts's header),
 * so this is two writes: the crawl's status first, the profile's pointer second.
 * If the second fails, the crawl says "active" while the profile still points at
 * the previous one — and the previous one is still complete and still what every
 * feature reads. THAT IS THE SAFE DIRECTION TO FAIL IN. The reverse order would
 * point the profile at a row not yet marked active, which `isCompleteActiveCrawl`
 * rejects, taking the business's knowledge away.
 *
 * A superseded row keeps status "active" on purpose: it is frozen, and "active"
 * records that the attempt fully succeeded. The POINTER, not the status, says
 * which crawl is current.
 */
export async function activateStoreCrawl(
  workspaceId: string,
  crawlId: string,
): Promise<ActivationResult> {
  await connectMongo();

  const crawl = await findStoreCrawl(workspaceId, crawlId);
  if (!crawl) throw new StoreKnowledgeError(`Crawl ${crawlId} not found.`);

  if (!canActivate(crawl as ActivationCandidate)) {
    const step = resumeStepFor(crawl as ActivationCandidate);
    throw new StoreKnowledgeError(
      `This crawl is not ready to switch on (status "${crawl.status}")` +
        (step ? ` — resume at the "${step}" step.` : ".") +
        ` The store information this business already has is unchanged.`,
    );
  }

  const profile = await StoreProfile.findOne({
    _id: crawl.storeProfileId,
    workspaceId,
  }).lean<StoreProfileAttrs>();
  if (!profile) {
    throw new StoreKnowledgeError(`Store profile ${crawl.storeProfileId} not found.`);
  }
  const previousCrawlId = profile.activeCrawlId ?? null;

  // GUARDED ON THE STATUS WE READ, so two concurrent activations cannot both
  // proceed — each call is independently atomic, the pattern this codebase uses
  // in place of transactions (the same conditional `findOneAndUpdate` the
  // pipeline stage machine uses).
  const claimed = await StoreCrawl.findOneAndUpdate(
    { _id: crawlId, workspaceId, status: "seeded" },
    {
      $set: { status: "active", updatedAt: new Date() },
      $unset: { failedStep: "", error: "" },
    },
    { new: true },
  ).lean<StoreCrawlAttrs>();

  if (!claimed) {
    throw new StoreKnowledgeError(
      `This crawl was already switched on by another request. The store information ` +
        `this business has is unchanged.`,
    );
  }

  await writeVerified(
    StoreProfile,
    { _id: profile._id, workspaceId },
    { activeCrawlId: crawlId, updatedAt: new Date() },
    "activateStoreCrawl",
  );

  await syncProfileFromCrawl(workspaceId, profile._id, claimed);

  const refreshed = await StoreProfile.findOne({
    _id: profile._id,
    workspaceId,
  }).lean<StoreProfileAttrs>();
  if (!refreshed) throw new StoreKnowledgeError(`Store profile ${profile._id} disappeared.`);

  return { profile: refreshed, crawl: claimed, previousCrawlId };
}

// ── Deletion and retention ───────────────────────────────────────────────────

/**
 * Remove this Workspace's store knowledge. Called ONLY by the workspace cascade.
 *
 * There is no single-crawl delete, and no single-profile delete: history is
 * append-only, and the only thing entitled to remove it is the deletion of the
 * business it describes.
 */
export async function deleteStoreDataForWorkspace(
  workspaceId: string,
): Promise<{ crawls: number; profiles: number }> {
  await connectMongo();
  const crawls = await StoreCrawl.deleteMany({ workspaceId });
  const profiles = await StoreProfile.deleteMany({ workspaceId });
  return { crawls: crawls.deletedCount ?? 0, profiles: profiles.deletedCount ?? 0 };
}

/**
 * Prune this Workspace's crawl history to the latest `keep` rows.
 *
 * BY COUNT, NOT BY AGE, and §3.5.4 says why: "a Workspace that has not been
 * crawled in two years still needs its most recent crawl." An age sweep would
 * delete exactly the row a dormant business depends on.
 *
 * THE ACTIVE ROW IS NEVER PRUNED, WHATEVER ITS POSITION. Ordinarily the active
 * crawl IS the newest, so `keep` would spare it anyway — but not always: a
 * recrawl that failed leaves newer rows in front of it, and a business that
 * recrawled three times without succeeding would push the row every feature is
 * reading out of the keep window. Deleting it would leave a dangling
 * `activeCrawlId`, which `isCompleteActiveCrawl` correctly reads as "no
 * knowledge" — silently un-configuring a working business. So the pointer is
 * resolved first and excluded from the delete.
 */
export async function pruneStoreCrawlsForWorkspace(
  workspaceId: string,
  keep: number,
): Promise<number> {
  await connectMongo();

  const survivors = await StoreCrawl.find({ workspaceId }, { _id: 1 })
    .sort({ crawledAt: -1 })
    .limit(Math.max(1, keep))
    .lean<Array<{ _id: string }>>();

  if (survivors.length < Math.max(1, keep)) return 0;

  const profile = await StoreProfile.findOne(
    { workspaceId },
    { activeCrawlId: 1 },
  ).lean<{ activeCrawlId?: string | null }>();

  const protectedIds = new Set(survivors.map((s) => s._id));
  if (profile?.activeCrawlId) protectedIds.add(profile.activeCrawlId);

  const result = await StoreCrawl.deleteMany({
    workspaceId,
    _id: { $nin: [...protectedIds] },
  });
  return result.deletedCount ?? 0;
}
