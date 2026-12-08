// Helper for polaris-only.test.ts. Runs in a PLAIN node child process, because ESLint's
// ESM config loading fails under the jiti loader the test runner uses
// (ERR_REQUIRE_ASYNC_MODULE).
//
// stdin:  JSON array of { id, file, code }   (file is relative to the project root;
//         it need not exist, ESLint only uses it to choose the config)
// stdout: JSON object { [id]: [{ ruleId, severity }] }
import path from "node:path";
import { ESLint } from "eslint";

const ROOT = path.resolve(import.meta.dirname, "..");
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const probes = JSON.parse(Buffer.concat(chunks).toString("utf8"));

const eslint = new ESLint({ cwd: ROOT });
const out = {};
for (const p of probes) {
  const [r] = await eslint.lintText(p.code, { filePath: path.join(ROOT, p.file) });
  out[p.id] = r.messages.map((m) => ({ ruleId: m.ruleId ?? "(fatal)", severity: m.severity, message: m.message }));
}
process.stdout.write(JSON.stringify(out));
