import { bootstrapScript } from "./_bootstrap";

// Verify and report the resolved database name. PERFORMS NO DATABASE
// OPERATION — it does not even open a connection. This is the script to run
// before anything else, and the one to run when you want the answer to "which
// database would this project write to right now".
//
//   npm run db:verify

const { dbName } = bootstrapScript("verify-db-name");

console.info(`\nResolved database name: ${dbName}`);
console.info("No connection was opened and no database operation was performed.\n");
