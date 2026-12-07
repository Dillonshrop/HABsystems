import { NextRequest, NextResponse } from "next/server";

/** Vercel Cron sends `Authorization: Bearer $CRON_SECRET`; Supabase pg_cron is configured to do the same. */
export function cronAuthorized(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  return Boolean(secret) && req.headers.get("authorization") === `Bearer ${secret}`;
}

/** Launches and commands need the ops token when OPS_TOKEN is set (it should be, in production). */
export function opsAuthorized(req: NextRequest) {
  const token = process.env.OPS_TOKEN;
  if (!token) return process.env.NODE_ENV !== "production";
  return req.headers.get("x-ops-token") === token;
}

export function denied(msg = "unauthorized") {
  return NextResponse.json({ error: msg }, { status: 401 });
}

export function bad(e: unknown, status = 400) {
  return NextResponse.json({ error: (e as Error).message ?? String(e) }, { status });
}
