import mongoose from "mongoose";
import {
  assertDatabaseName,
  describeResolvedDatabase,
  EXPECTED_DB_NAME,
} from "./db-name";

// ─────────────────────────────────────────────────────────────────────────────
// The single connection to THIS project's database.
//
// THE GUARD RUNS BEFORE THE DRIVER IS TOUCHED. `assertDatabaseName` throws on
// anything but `adpilot_shopify`, so a misconfigured MONGO_URI cannot reach
// `mongoose.connect` at all — and since every model call in this project goes
// through a repository that awaits this function, nothing can perform a
// database operation the guard has not cleared.
//
// `dbName` IS PASSED EXPLICITLY. Even though the URI must already name the
// verified database, passing it again means the driver cannot fall back to
// `test` (or to an `authSource`-adjacent default) if the URI path were ever
// dropped by a later edit. Belt and braces on the one decision that could put
// a write in a reference project's database.
//
// `autoIndex` IS FALSE, DELIBERATELY. Mongoose's default builds indexes on
// connect — a WRITE operation, performed implicitly, at import time, against
// whatever database is configured. Index creation in this project is an
// explicit, reported act: `npm run db:sync-indexes`, which prints the resolved
// database name before it touches anything. See scripts/sync-indexes.ts.
// ─────────────────────────────────────────────────────────────────────────────

type MongoCache = {
  conn: typeof mongoose | null;
  promise: Promise<typeof mongoose> | null;
  announced: boolean;
};

// Cached on globalThis so Next's HMR does not open a new pool per reload.
const globalForMongo = globalThis as unknown as { __adpilotShopifyMongo?: MongoCache };

const cache: MongoCache =
  globalForMongo.__adpilotShopifyMongo ??
  (globalForMongo.__adpilotShopifyMongo = { conn: null, promise: null, announced: false });

/**
 * The verified database name, or a thrown `DatabaseNameError`.
 *
 * Exported so a script can verify and REPORT before doing anything, without
 * opening a connection: the requirement is that a script prints the resolved
 * name before its first database operation, and this is how it does that.
 */
export function resolvedDatabaseName(): string {
  return assertDatabaseName({
    uri: process.env.MONGO_URI,
    envDbName: process.env.MONGO_DB_NAME,
  });
}

/**
 * Connect (or reuse the cached connection). Safe to call repeatedly; must be
 * awaited before any model call.
 *
 * Every repository function calls this. That is the chain that makes the guard
 * unconditional rather than advisory.
 */
export async function connectMongo(): Promise<typeof mongoose> {
  if (cache.conn) return cache.conn;

  if (!cache.promise) {
    // Throws before the driver is involved if the database is not ours.
    const dbName = resolvedDatabaseName();

    if (!cache.announced) {
      // Once per process, and it contains the database name only — never the
      // host, username, password or options.
      console.info(describeResolvedDatabase(dbName));
      cache.announced = true;
    }

    const uri = process.env.MONGO_URI as string;

    cache.promise = mongoose
      .connect(uri, {
        dbName,
        autoIndex: false,
        // Fail fast rather than hanging a request for 30s on a bad host.
        serverSelectionTimeoutMS: 10_000,
      })
      .then((m) => {
        const actual = m.connection.name;
        // Last line of defence: assert what the driver ACTUALLY attached to.
        // Everything above reasons about strings; this reads the live connection.
        if (actual !== dbName) {
          void m.disconnect();
          throw new Error(
            `[db-guard] REFUSED after connect: driver attached to database "${actual}" ` +
              `but "${dbName}" was verified. Disconnected without performing any operation.`,
          );
        }
        return m;
      });
  }

  try {
    cache.conn = await cache.promise;
  } catch (err) {
    // Do not cache a failed attempt — a fixed .env should work on the next call.
    cache.promise = null;
    throw err;
  }

  return cache.conn;
}

export { EXPECTED_DB_NAME };
