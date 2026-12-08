import { Schema } from "mongoose";

// ─────────────────────────────────────────────────────────────────────────────
// The stored shape of an encrypted credential. See lib/crypto/envelope.ts.
//
// `_id: false` because this is a value, not a document — a generated ObjectId on
// each envelope would be noise, and `serializeDoc` would have to strip it.
//
// NAMING IS LOAD-BEARING: every field holding one of these ends in `Enc`, and
// `lib/db/serialize.ts`'s deny-list matches `/enc$/i` among other patterns. A
// field named `refreshToken` rather than `refreshTokenEnc` would slip past that
// net, so the suffix is a convention the serializer depends on.
// ─────────────────────────────────────────────────────────────────────────────

export const credentialEnvelopeSchema = new Schema(
  {
    keyVersion: { type: Number, required: true },
    iv: { type: String, required: true },
    tag: { type: String, required: true },
    ciphertext: { type: String, required: true },
  },
  { _id: false },
);
