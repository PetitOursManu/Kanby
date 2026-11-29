import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth-guard";
import { getAiSettings, publicAiSettings, saveAiSettings } from "@/lib/ai/settings";
import { requestLocale } from "@/lib/ai/http";
import { getTranslator } from "@/lib/i18n";
import { readJson } from "@/lib/validation";

export const runtime = "nodejs";

/** GET /api/admin/ai — AI agent settings (API keys are never returned, only whether they exist). */
export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req);
  if ("error" in auth) return auth.error;
  return NextResponse.json({ settings: publicAiSettings(await getAiSettings()) });
}

/**
 * PATCH /api/admin/ai — any subset of the settings:
 * { enabled, name, access, provider, models, keys, ollamaUrl, fallbackProvider, fallbackModel, effort, instructions, allowDelete, allowAdmin }.
 * In `keys`, a string sets a key, "" or null removes it, an absent provider keeps it.
 */
export async function PATCH(req: NextRequest) {
  const auth = await requireAdmin(req);
  if ("error" in auth) return auth.error;
  const t = getTranslator(requestLocale(req, auth.user));
  const body = await readJson(req);
  if (!body) return NextResponse.json({ error: t("ai.settingsError.invalid") }, { status: 400 });
  const r = await saveAiSettings(body);
  if (!r.ok) return NextResponse.json({ error: t(`ai.settingsError.${r.error}`) }, { status: 400 });
  return NextResponse.json({ settings: publicAiSettings(r.value) });
}
