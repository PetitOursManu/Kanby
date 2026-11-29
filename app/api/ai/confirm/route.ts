import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth-guard";
import { confirmAction } from "@/lib/ai/agent";
import { aiErrorResponse, requestLocale } from "@/lib/ai/http";
import { readJson } from "@/lib/validation";

export const runtime = "nodejs";

/**
 * POST /api/ai/confirm — body { id, accept: boolean }.
 * Runs (or drops) a deletion the agent prepared. Only the person who asked
 * can confirm it, within 30 minutes, with their current rights.
 */
export async function POST(req: NextRequest) {
  const auth = await requireUser(req);
  if ("error" in auth) return auth.error;
  const locale = requestLocale(req, auth.user);
  const body = await readJson<{ id: string; accept: boolean }>(req);
  try {
    const result = await confirmAction({ req, user: auth.user, locale, id: body?.id, accept: body?.accept });
    if ("status" in result && result.status) return NextResponse.json({ error: result.message }, { status: result.status });
    return NextResponse.json(result);
  } catch (e) {
    return aiErrorResponse(e, locale);
  }
}
