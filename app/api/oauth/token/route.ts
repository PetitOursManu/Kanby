import { NextRequest, NextResponse } from "next/server";
import { OAuthError, exchangeToken } from "@/lib/mcp/oauth";
import { mcpUrl, publicBase } from "@/lib/mcp/urls";
import { rateLimitOr429 } from "@/lib/rate-limit";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

/** OAuth token endpoint: authorization_code (with PKCE) and refresh_token grants. */
export async function POST(req: NextRequest) {
  const limited = rateLimitOr429(req, "oauth-token", 60, 60);
  if (limited) return limited;
  const form = await readForm(req);
  try {
    return NextResponse.json(await exchangeToken(form, mcpUrl(publicBase(req))), { headers: NO_STORE });
  } catch (e) {
    if (e instanceof OAuthError) return NextResponse.json({ error: e.code, error_description: e.description }, { status: e.status, headers: NO_STORE });
    throw e;
  }
}

/** The spec says form-encoded; JSON is accepted too, for lenient clients. */
async function readForm(req: NextRequest): Promise<URLSearchParams> {
  const type = req.headers.get("content-type") || "";
  try {
    if (type.includes("application/json")) {
      const body = await req.json();
      const out = new URLSearchParams();
      if (body && typeof body === "object") for (const [k, v] of Object.entries(body)) if (typeof v === "string") out.set(k, v);
      return out;
    }
    return new URLSearchParams(await req.text());
  } catch {
    return new URLSearchParams();
  }
}
