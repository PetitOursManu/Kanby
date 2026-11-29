/** Shared helpers of the AI agent's API routes. */
import { NextRequest, NextResponse } from "next/server";
import type { User } from "@prisma/client";
import { getTranslator, parseLocale, LOCALE_COOKIE, type Locale } from "@/lib/i18n";
import { AiError } from "@/lib/ai/providers";

/** The language of the person: the interface cookie, else their saved choice. */
export function requestLocale(req: NextRequest, user?: Pick<User, "locale"> | null): Locale {
  return parseLocale(req.cookies.get(LOCALE_COOKIE)?.value ?? user?.locale);
}

/** An AiError as a JSON response in the person's language; anything else is a 500. */
export function aiErrorResponse(e: unknown, locale: Locale): NextResponse {
  const t = getTranslator(locale);
  if (e instanceof AiError) return NextResponse.json({ error: t(e.key, e.vars) }, { status: e.status });
  console.error("[ai] unexpected error:", e);
  return NextResponse.json({ error: t("ai.error.unexpected") }, { status: 500 });
}
