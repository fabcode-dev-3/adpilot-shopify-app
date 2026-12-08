// ─────────────────────────────────────────────────────────────────────────────
// Safe $set / $unset for nullable fields.
//
// `{ $set: { field: undefined } }` is SILENTLY IGNORED by Mongo — the field
// keeps its old value and the update reports success. Both reference projects
// record rediscovering this, and both settled on routing every update object
// through one helper rather than remembering per call site.
//
// A `null` here means "clear this field", which becomes `$unset`. If a field
// ever genuinely needs to store null as a value, it must not go through this
// helper — and that would be worth a comment at the call site explaining why.
// ─────────────────────────────────────────────────────────────────────────────

export type UpdateInput = Record<string, unknown>;

export interface SetUnset {
  $set?: Record<string, unknown>;
  $unset?: Record<string, "">;
}

export function toSetUnset(input: UpdateInput): SetUnset {
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ""> = {};

  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) {
      $unset[key] = "";
    } else {
      $set[key] = value;
    }
  }

  const out: SetUnset = {};
  if (Object.keys($set).length > 0) out.$set = $set;
  if (Object.keys($unset).length > 0) out.$unset = $unset;
  return out;
}

/** True when the update would do nothing, so a caller can skip the round trip. */
export function isEmptyUpdate(update: SetUnset): boolean {
  return update.$set === undefined && update.$unset === undefined;
}
