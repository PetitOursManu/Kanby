import { NextRequest, NextResponse } from "next/server";
import { revokeToken } from "@/lib/mcp/oauth";
import { rateLimitOr429 } from "@/lib/rate-limit";

export const runtime = "nodejs";

/** OAuth token revocation (RFC 7009): ends the MCP connection. Always 200, even for unknown tokens. */
export async function POST(req: NextRequest) {
  const limited = rateLimitOr429(req, "oauth-revoke", 30, 60);
  if (limited) return limited;
  const form = new URLSearchParams(await req.text().catch(() => ""));
  await revokeToken(form.get("token") ?? "");
  return new NextResponse(null, { status: 200, headers: { "Cache-Control": "no-store" } });
}
