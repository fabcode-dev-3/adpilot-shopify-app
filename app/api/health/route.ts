// ─────────────────────────────────────────────────────────────────────────────
// "IS THIS SERVER REACHABLE?" — the one deliberately UNAUTHENTICATED API route besides the
// webhook / cron / OAuth entry points (CLAUDE.md §3 lists those; this joins them).
//
// It exists so an already-open page can tell "the server or its tunnel is gone" from "something
// in the app failed" (`components/polaris/ConnectionWatch.tsx`). It therefore answers from
// memory ONLY: it reads no session, no database, no Redis, no environment variable and no
// header, and returns a constant. A test pins exactly that, so it can never grow into a
// door that leaks anything or spends a call.
//
// `no-store`: a cached answer would report a dead server as alive.
// ─────────────────────────────────────────────────────────────────────────────

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store" } as const;

export function GET() {
  return Response.json({ ok: true }, { headers: HEADERS });
}

export function HEAD() {
  return new Response(null, { status: 200, headers: HEADERS });
}
