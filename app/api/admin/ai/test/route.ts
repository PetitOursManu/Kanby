import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth-guard";
import { testConnection } from "@/lib/ai/agent";
import { aiErrorResponse, requestLocale } from "@/lib/ai/http";
import { getTranslator } from "@/lib/i18n";

export const runtime = "nodejs";

/** POST /api/admin/ai/test — a tiny exchange with the saved model (and the fallback). */
export async function POST(req: NextRequest) {
  const auth = await requireAdmin(req);
  if ("error" in auth) return auth.error;
  const locale = requestLocale(req, auth.user);
  try {
    return NextResponse.json({ ok: true, message: await testConnection(getTranslator(locale)) });
  } catch (e) {
    return aiErrorResponse(e, locale);
  }
}
