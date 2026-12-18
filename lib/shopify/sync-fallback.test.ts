import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readSourceText } from "../testing/source-scan";

// Shopify's app review (2026-12-18) pressed "Sync products" on a deployment with no worker
// running: the job was accepted, never claimed, and the screen said "This never started".
// The product sync now runs directly when the heartbeat says nobody is listening.

const ROOT = join(import.meta.dirname, "..", "..");
const ROUTE = readSourceText(join(ROOT, "app/api/shopify/sync/route.ts"));
const HANDLER = readSourceText(join(ROOT, "lib/queue/handlers/shopify-product-sync.ts"));
const PANEL = readSourceText(join(ROOT, "components/settings/ShopifyProductsPanel.tsx"));

test("THE SYNC ROUTE RUNS INLINE ONLY WHEN NO WORKER IS RUNNING, and before it would enqueue", () => {
  const post = ROUTE.slice(ROUTE.indexOf("export async function POST"));
  const status = post.indexOf("readWorkerStatus()");
  const inline = post.indexOf("runShopifyProductSync(");
  const enqueue = post.indexOf('enqueueWorkspaceJob("shopify.product_sync"');
  assert.ok(status > 0 && inline > status && enqueue > inline, "status check, then inline run, then the queue");
  assert.match(post, /worker\.state !== "running"/);
});

test("the inline run authenticates first and uses the workspace from the session", () => {
  const post = ROUTE.slice(ROUTE.indexOf("export async function POST"));
  assert.ok(post.indexOf("requireWorkspace(request)") < post.indexOf("runShopifyProductSync("));
  assert.match(post, /workspaceId:\s*workspace\._id/);
});

test("THE INLINE LOCK OUTLIVES THE FUNCTION BY A MARGIN BUT NOT BY THE WORKER'S TEN MINUTES", () => {
  assert.match(ROUTE, /export const maxDuration = 300;/);
  assert.match(ROUTE, /INLINE_LOCK_TTL_MS = maxDuration \* 1_000 \+ 30_000/);
});

test("ONE IMPLEMENTATION: the worker's handler delegates to the same function the route calls", () => {
  assert.match(HANDLER, /export async function runShopifyProductSync\(/);
  assert.match(HANDLER, /=>\s*runShopifyProductSync\(\{/);
  assert.equal((HANDLER.match(/syncShopifyProducts\(/g) ?? []).length, 1, "the walk exists in one place");
});

test("a finished inline run is shown from the stored outcome, never tracked as a queued batch", () => {
  assert.match(PANEL, /body\?\.completed/);
  assert.match(PANEL, /batchRef\.current = null;\s*await refresh\(\);/);
});
