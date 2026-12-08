import { existsSync } from "node:fs";
import {
  resolveDatabaseName,
  describeResolvedDatabase,
  EXPECTED_DB_NAME,
} from "../lib/db/db-name";

// ─────────────────────────────────────────────────────────────────────────────
// EVERY script under scripts/ calls `bootstrapScript()` as its FIRST statement.
//
// It loads .env (a standalone node process does not get Next's env loading),
// resolves the database name, PRINTS it, and exits non-zero if it is not this
// project's database — before the script has done anything at all.
//
// The printing is not decoration. The requirement is that a script reports the
// resolved database name BEFORE its first database operation, so that a human
// reading the output can see which database was touched. A guard that refuses
// correctly but silently gives no such record.
// ─────────────────────────────────────────────────────────────────────────────

export interface ScriptContext {
  dbName: string;
}

export function bootstrapScript(scriptName: string): ScriptContext {
  console.info(`\n── ${scriptName} ─────────────────────────────────────────────`);

  // Load .env / .env.local if present. Next does this for the app; a script
  // does not get it for free.
  for (const file of [".env", ".env.local"]) {
    if (existsSync(file)) {
      try {
        process.loadEnvFile(file);
        console.info(`[env] loaded ${file}`);
      } catch (err) {
        console.error(`[env] could not read ${file}:`, err instanceof Error ? err.message : err);
      }
    }
  }

  const resolution = resolveDatabaseName({
    uri: process.env.MONGO_URI,
    envDbName: process.env.MONGO_DB_NAME,
  });

  if (!resolution.ok) {
    // The failure code and message, and NOTHING from the connection string.
    console.error(`\n[db-guard] STOPPED (${resolution.code})`);
    console.error(`[db-guard] ${resolution.message}`);
    console.error(
      `[db-guard] No database operation was performed. Expected database: "${EXPECTED_DB_NAME}".\n`,
    );
    process.exit(1);
  }

  console.info(describeResolvedDatabase(resolution.name));
  return { dbName: resolution.name };
}
