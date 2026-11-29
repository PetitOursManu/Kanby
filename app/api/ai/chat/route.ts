import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth-guard";
import { rateLimit } from "@/lib/rate-limit";
import { chat } from "@/lib/ai/agent";
import { aiErrorResponse, requestLocale } from "@/lib/ai/http";
import { getTranslator } from "@/lib/i18n";
import { readJson } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/ai/chat — body { messages: [{ role, content }], context?: { path, boardId, cardId } }.
 * Answers with { reply, actions, confirmations, reveals, navigate, changed, fallback }.
 * Only for users the admin gave access to the agent.
 */
export async function POST(req: NextRequest) {
  const auth = await requireUser(req);
  if ("error" in auth) return auth.error;
  const locale = requestLocale(req, auth.user);

  const limit = rateLimit(req, `ai-chat:${auth.user.id}`, 20, 60);
  if (!limit.ok) {
    return NextResponse.json({ error: getTranslator(locale)("ai.error.tooFast") }, { status: 429, headers: { "Retry-After": "60" } });
  }

  const body = await readJson<{ messages: unknown; context: unknown }>(req);
  try {
    const result = await chat({ req, user: auth.user, locale, messages: body?.messages, context: body?.context });
    return NextResponse.json(result);
  } catch (e) {
    return aiErrorResponse(e, locale);
  }
}
