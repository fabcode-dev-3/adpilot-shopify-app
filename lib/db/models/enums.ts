// Moved to lib/domain/vocabulary.ts — see that file's header for why (the
// tenancy lint rule was correctly refusing legitimate value imports of a
// directory that holds no model).
//
// This re-export exists so the model files keep their short `./enums` import
// and so `lib/db/models/index.ts`'s barrel is unchanged. Anything OUTSIDE
// lib/db/ must import from `@/lib/domain/vocabulary` directly.
export * from "../../domain/vocabulary";
