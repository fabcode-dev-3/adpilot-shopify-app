
// ─────────────────────────────────────────────────────────────────────────────
// VERIFY-AND-REPAIR for a newly-added optional Mongoose path.
//
// THE BUG THIS EXISTS FOR, which both reference projects hit FOUR+ TIMES EACH
// (`keywords.source`, `shoppingFeedSnapshot`, `productsSyncedAt`,
// `collectionRefs`):
//
//   Mongoose caches compiled models on its singleton, and Next's HMR does not
//   clear that cache. A dev server started before a schema path existed holds a
//   model whose strict mode REMOVES that path from the write. There is no error.
//   The update reports success. Nothing is stored.
//
// In the reference, that failure was unobservable: 300 keyword rows became
// invisible to the analyzer, a settings panel stayed blank, and an "Add with AI"
// button correctly reported that a store had no pages to link — about a store
// with sixteen collection pages. Each cost a debugging session.
//
// The fix is always the same: write, read back, and if the path did not land,
// repeat through the NATIVE DRIVER (`Model.collection`), which has no schema and
// therefore cannot drop it.
//
// JUDGEMENT, PER FIELD, RECORDED AT THE CALL SITE: not every optional path needs
// this. The reference declined it for `productsSyncedAt` because a dropped
// timestamp read as `unknown`, which SHOWED the freshness nudge rather than
// hiding it — the degradation direction was safe. Use this helper where a
// dropped write fails toward invisibility, and write down why when you don't.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The four operations `setAndVerify` needs, described STRUCTURALLY rather than
 * as `Model<T>`.
 *
 * WHY, and it is not a style preference. The first version took
 * `Model<T extends Record<string, unknown>>`, and no real model satisfies that
 * constraint: an attrs type with a `string | null` field is not assignable to
 * `Record<string, unknown>` (its `FlattenMaps` projection resolves the value to
 * `FlattenMaps<unknown>`, which excludes `null`), and Mongoose's `Model` is
 * invariant in its document type through `countDocuments().$where()`. So the
 * helper this project wrote in Step 2 to prevent a whole class of silent
 * data loss **could not be called by anything** — which is how it reached
 * Step 5 with zero callers.
 *
 * Naming the surface instead keeps it usable for every model without an `any`,
 * which this project's strict-TypeScript rule forbids. The looseness is
 * deliberate and bounded: the REPAIR path must not go through the schema (that
 * is the entire point of the helper), and the native driver's own types assume
 * an ObjectId `_id` while every document here uses a string UUID.
 */
export interface VerifiableModel {
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
  ): Promise<unknown>;
  findOne(
    filter: Record<string, unknown>,
    projection: Record<string, number>,
  ): { lean(): Promise<Record<string, unknown> | null> };
  collection: {
    updateOne(
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
    ): Promise<unknown>;
    findOne(
      filter: Record<string, unknown>,
      options: { projection: Record<string, number> },
    ): Promise<Record<string, unknown> | null>;
  };
}

export interface VerifiedWriteResult {
  /** Did the path hold the expected value after the schema-bound write? */
  landedFirstTry: boolean;
  /** Did the native-driver repair have to run? */
  repaired: boolean;
  /** Is the value present NOW? False means neither path worked. */
  persisted: boolean;
}

/**
 * Set `fields` on one document, then prove it. Repairs through the native
 * driver on a shortfall, and reports what actually happened rather than
 * swallowing it — the reference's own bug was made worse by a bare `try/catch`
 * that discarded the outcome.
 */
export async function setAndVerify(
  model: VerifiableModel,
  filter: Record<string, unknown>,
  fields: Record<string, unknown>,
): Promise<VerifiedWriteResult> {
  const keys = Object.keys(fields);
  if (keys.length === 0) {
    return { landedFirstTry: true, repaired: false, persisted: true };
  }

  await model.updateOne(filter, { $set: fields });

  const projection = Object.fromEntries(keys.map((k) => [k, 1]));
  const afterWrite = await model.findOne(filter, projection).lean();

  if (afterWrite && keys.every((k) => afterWrite[k] !== undefined)) {
    return { landedFirstTry: true, repaired: false, persisted: true };
  }

  // The compiled model dropped at least one path. Go around the schema.
  await model.collection.updateOne(filter, { $set: fields });

  const afterRepair = await model.collection.findOne(filter, { projection });

  const persisted =
    afterRepair !== null && keys.every((k) => afterRepair[k] !== undefined);

  return { landedFirstTry: false, repaired: true, persisted };
}
