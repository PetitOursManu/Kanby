import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth-guard";
import { listModels } from "@/lib/ai/providers";
import { aiErrorResponse, requestLocale } from "@/lib/ai/http";
import { PROVIDERS, baseUrlFor, getAiSettings, keyFor, type Provider } from "@/lib/ai/settings";

export const runtime = "nodejs";

/** GET /api/admin/ai/models?provider= — models of a provider that can use tools (saved key and address). */
export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req);
  if ("error" in auth) return auth.error;
  const locale = requestLocale(req, auth.user);
  const provider = req.nextUrl.searchParams.get("provider") as Provider;
  if (!PROVIDERS.includes(provider)) return NextResponse.json({ error: "provider" }, { status: 400 });
  const s = await getAiSettings();
  try {
    return NextResponse.json({ models: await listModels({ provider, key: keyFor(s, provider), baseUrl: baseUrlFor(s, provider) }) });
  } catch (e) {
    return aiErrorResponse(e, locale);
  }
}
