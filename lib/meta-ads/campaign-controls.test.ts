import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { controlMetaCampaign, type ControlPorts } from "./campaign-controls";

// ─────────────────────────────────────────────────────────────────────────────
// MANUAL PAUSE / RESUME — Meta first, all three objects on resume, nothing
// written locally for a failed Meta call.
// ─────────────────────────────────────────────────────────────────────────────

const CAMPAIGN = { _id: "camp-1", workspaceId: "ws-a", metaPipelineId: "mp-1", metaCampaignId: "100" };
const AD_SET = { _id: "as-1", metaAdSetId: "200" };
const AD = { _id: "ad-1", metaAdId: "300" };

interface Opts {
  liveStatus?: unknown;
  liveAccount?: unknown;
  readFails?: boolean;
  failOn?: string;
  locked?: boolean;
  stage?: string;
  noAdSet?: boolean;
}

function harness(opts: Opts = {}) {
  const log: string[] = [];
  const changes: Record<string, unknown>[] = [];
  const fail = (code: string) => ({
    ok: false as const,
    code: "http" as const,
    message: "Meta refused.",
    classified: { code: code as "permission_denied", message: "Meta refused.", requiresReconnect: false, retryable: false },
  });
  const ports: ControlPorts = {
    now: () => new Date("2026-09-24T10:00:00Z"),
    findCampaign: async (ws, id) => (ws === "ws-a" && id === "camp-1" ? (CAMPAIGN as never) : null),
    findConnection: async () => ({ accessTokenEnc: { v: 1 }, adAccountId: "act_1703782414102306" }) as never,
    findPipeline: async () => ({ stage: opts.stage ?? "launched" }) as never,
    findAdSet: async () => (opts.noAdSet ? null : (AD_SET as never)),
    findAd: async () => AD as never,
    readStatus: async () => {
      log.push("meta:read");
      if (opts.readFails) return fail("network");
      return {
        ok: true,
        value: { status: opts.liveStatus ?? "ACTIVE", effectiveStatus: "ACTIVE", accountId: opts.liveAccount ?? "1703782414102306" },
      };
    },
    setStatus: async ({ metaObjectId, status }) => {
      log.push(`meta:${metaObjectId}:${status}`);
      return opts.failOn === metaObjectId ? fail("permission_denied") : { ok: true, value: { success: true } };
    },
    setCampaignStatus: async (_ws, _id, status) => {
      log.push(`local:campaign:${status}`);
      return null;
    },
    setAdSetStatus: async (_ws, _id, status) => {
      log.push(`local:adset:${status}`);
    },
    setAdStatus: async (_ws, _id, status) => {
      log.push(`local:ad:${status}`);
    },
    markUnconfirmed: async () => {
      log.push("local:unconfirmed");
      return null;
    },
    recordChange: async (_ws, entry) => {
      changes.push(entry as unknown as Record<string, unknown>);
    },
    acquireLock: async () => (opts.locked ? null : "token-1"),
    releaseLock: async () => {
      log.push("unlock");
    },
  };
  return { ports, log, changes };
}

test("PAUSE: read live status → Meta write → ONLY THEN local status + change log", () => {
  return (async () => {
    const { ports, log, changes } = harness();
    const result = await controlMetaCampaign("ws-a", "camp-1", "pause", "u1", ports);
    assert.equal(result.ok && result.status, "paused");
    assert.deepEqual(log, ["meta:read", "meta:100:PAUSED", "local:campaign:paused", "unlock"]);
    assert.deepEqual(
      changes.map((c) => [c.kind, c.outcome, c.metaResourceId, c.actorUserId]),
      [["campaign_paused", "applied", "100", "u1"]],
    );
  })();
});

test("RESUME activates ad → ad set → campaign, each confirmed locally after its own Meta success", () => {
  return (async () => {
    const { ports, log, changes } = harness({ liveStatus: "PAUSED" });
    const result = await controlMetaCampaign("ws-a", "camp-1", "resume", "u1", ports);
    assert.equal(result.ok && result.status, "enabled");
    assert.deepEqual(log, [
      "meta:read",
      "meta:300:ACTIVE",
      "local:ad:enabled",
      "meta:200:ACTIVE",
      "local:adset:enabled",
      "meta:100:ACTIVE",
      "local:campaign:enabled",
      "unlock",
    ]);
    assert.equal(changes.at(-1)?.kind, "campaign_resumed");
    assert.equal(changes.at(-1)?.outcome, "applied");
  })();
});

test("A FAILED PAUSE never marks the campaign paused — a failed change log is written instead", () => {
  return (async () => {
    const { ports, log, changes } = harness({ failOn: "100" });
    const result = await controlMetaCampaign("ws-a", "camp-1", "pause", "u1", ports);
    assert.equal(result.ok, false);
    assert.ok(!log.some((l) => l.startsWith("local:campaign")));
    assert.deepEqual(changes.map((c) => [c.kind, c.outcome, c.errorCode]), [["campaign_paused", "failed", "permission_denied"]]);
    assert.ok(log.includes("unlock"), "the lock is always released");
  })();
});

test("A RESUME FAILING AT THE AD SET leaves the campaign paused locally AND on Meta, and says what was set", () => {
  return (async () => {
    const { ports, log, changes } = harness({ liveStatus: "PAUSED", failOn: "200" });
    const result = await controlMetaCampaign("ws-a", "camp-1", "resume", "u1", ports);
    assert.equal(result.ok, false);
    assert.ok(!log.includes("meta:100:ACTIVE"), "the campaign itself is never activated");
    assert.ok(!log.includes("local:campaign:enabled"));
    assert.ok(log.includes("local:ad:enabled"), "the ad's own confirmed change is recorded");
    assert.match(!result.ok ? result.message : "", /NOT resumed and is still paused/);
    assert.deepEqual(changes.at(-1)?.detail, { failedLevel: "ad_set", activated: ["the ad"] });
  })();
});

test("AN UNREADABLE LIVE STATUS stops everything: nothing is sent, status becomes UNKNOWN (never removed)", () => {
  return (async () => {
    const { ports, log } = harness({ readFails: true });
    const result = await controlMetaCampaign("ws-a", "camp-1", "pause", "u1", ports);
    assert.equal(result.ok, false);
    assert.deepEqual(log, ["meta:read", "local:unconfirmed", "unlock"]);
    const odd = harness({ liveStatus: "IN_PROCESS" });
    await controlMetaCampaign("ws-a", "camp-1", "resume", "u1", odd.ports);
    assert.ok(!odd.log.some((l) => l.includes("removed")));
    assert.ok(!odd.log.some((l) => l.includes(":ACTIVE")));
  })();
});

test("a campaign Meta reports DELETED is recorded removed and never acted on", () => {
  return (async () => {
    const { ports, log } = harness({ liveStatus: "DELETED" });
    const result = await controlMetaCampaign("ws-a", "camp-1", "resume", "u1", ports);
    assert.equal(!result.ok && result.code, "removed");
    assert.ok(log.includes("local:campaign:removed"));
    assert.ok(!log.some((l) => l.includes(":ACTIVE")));
  })();
});

test("ALREADY PAUSED on Meta: the snapshot is confirmed, nothing is written to Meta", () => {
  return (async () => {
    const { ports, log, changes } = harness({ liveStatus: "PAUSED" });
    const result = await controlMetaCampaign("ws-a", "camp-1", "pause", "u1", ports);
    assert.equal(result.ok && result.changed, false);
    assert.deepEqual(log, ["meta:read", "local:campaign:paused", "unlock"]);
    assert.deepEqual(changes, []);
  })();
});

test("ISOLATION: another workspace's campaign, or a campaign in a DIFFERENT ad account, is never touched", () => {
  return (async () => {
    const other = harness();
    assert.equal((await controlMetaCampaign("ws-b", "camp-1", "pause", "u1", other.ports)).ok, false);
    assert.deepEqual(other.log, []);
    const moved = harness({ liveAccount: "999" });
    const result = await controlMetaCampaign("ws-a", "camp-1", "pause", "u1", moved.ports);
    assert.equal(!result.ok && result.code, "account_mismatch");
    assert.ok(!moved.log.some((l) => l.includes(":PAUSED")));
  })();
});

test("DUPLICATE ACTIONS: a held lock or a running launch refuses before any Meta call", () => {
  return (async () => {
    const locked = harness({ locked: true });
    const r1 = await controlMetaCampaign("ws-a", "camp-1", "pause", "u1", locked.ports);
    assert.equal(!r1.ok && r1.code, "action_in_progress");
    assert.equal(!r1.ok && r1.httpStatus, 409);
    assert.deepEqual(locked.log, []);
    const launching = harness({ stage: "launch_pending" });
    const r2 = await controlMetaCampaign("ws-a", "camp-1", "resume", "u1", launching.ports);
    assert.equal(!r2.ok && r2.code, "launching");
    assert.deepEqual(launching.log, []);
  })();
});

test("a resume without an ad set or ad (a partial launch) is refused before any write", () => {
  return (async () => {
    const { ports, log } = harness({ liveStatus: "PAUSED", noAdSet: true });
    const result = await controlMetaCampaign("ws-a", "camp-1", "resume", "u1", ports);
    assert.equal(!result.ok && result.code, "incomplete_launch");
    assert.ok(!log.some((l) => l.includes(":ACTIVE")));
  })();
});

// ── the wiring ─────────────────────────────────────────────────────────────

const ROOT = join(import.meta.dirname, "..", "..");
const read = (rel: string) =>
  readFileSync(join(ROOT, rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");

test("the route authorizes first and uses only the controls; no budget, targeting or creative change exists here", () => {
  // Phase 8: re-pointed to app/api/meta-campaigns/… (S3); session + workspace is one
  // `requireWorkspace(request)`, before the body is parsed and before the control runs.
  const route = read("app/api/meta-campaigns/[campaignId]/status/route.ts");
  const authAt = route.indexOf("await requireWorkspace(request)");
  assert.ok(authAt > 0);
  assert.ok(authAt < route.indexOf("request.json("));
  assert.ok(authAt < route.indexOf("controlMetaCampaign("));
  const controls = read("lib/meta-ads/campaign-controls.ts");
  assert.doesNotMatch(controls, /daily_budget|targeting|creative_id|createMetaObject/);
  // The only Meta writes are the named status setter.
  assert.equal((controls.match(/ports\.setStatus\(/g) ?? []).length, 2);
});
