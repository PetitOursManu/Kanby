import { NextRequest, NextResponse } from "next/server";
import { OAuthError, registerClient } from "@/lib/mcp/oauth";
import { rateLimitOr429 } from "@/lib/rate-limit";

export const runtime = "nodejs";

/** OAuth dynamic client registration (RFC 7591), for MCP clients such as claude.ai. Public clients only. */
export async function POST(req: NextRequest) {
  const limited = rateLimitOr429(req, "oauth-register", 20, 60 * 60);
  if (limited) return limited;
  let body: Record<string, unknown> | null = null;
  try {
    const parsed = await req.json();
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    body = null;
  }
  try {
    return NextResponse.json(await registerClient(body), { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (e instanceof OAuthError) return NextResponse.json({ error: e.code, error_description: e.description }, { status: 400 });
    throw e;
  }
}
