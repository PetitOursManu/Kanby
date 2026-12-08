import { NextRequest, NextResponse } from "next/server";
import { getSessionUserFromRequest } from "@/lib/auth/session";
import { mayUseMcp } from "@/lib/mcp/access";
import { AUTHORIZE_PARAMS, issueCode, redirectWith, validateAuthorize, type AuthorizeParams } from "@/lib/mcp/oauth";
import { mcpUrl, publicBase } from "@/lib/mcp/urls";
import { rateLimitOr429 } from "@/lib/rate-limit";

export const runtime = "nodejs";

/**
 * POST /api/oauth/authorize — the decision of the consent page (form post).
 * Allowed only from Kanby's own page (session cookie, same origin), and only
 * for accounts an administrator allowed to use MCP.
 */
export async function POST(req: NextRequest) {
  const limited = rateLimitOr429(req, "oauth-authorize", 30, 60);
  if (limited) return limited;
  const base = publicBase(req);
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(base).origin && origin !== req.nextUrl.origin) {
    return NextResponse.json({ error: "Accès refusé" }, { status: 403 });
  }

  const form = await req.formData().catch(() => null);
  const params: AuthorizeParams = {};
  for (const k of AUTHORIZE_PARAMS) {
    const v = form?.get(k);
    if (typeof v === "string") params[k] = v;
  }
  const check = await validateAuthorize(params, mcpUrl(base));
  if (!check.ok && check.fatal) return NextResponse.json({ error: "Requête d'autorisation invalide" }, { status: 400 });
  if (!check.ok) {
    return NextResponse.redirect(redirectWith(check.redirectUri, { error: check.error, error_description: check.description, state: check.state, iss: base }), 303);
  }
  const { value } = check;

  const user = await getSessionUserFromRequest(req);
  if (!user) {
    const here = `/oauth/authorize?${new URLSearchParams(params as Record<string, string>).toString()}`;
    return NextResponse.redirect(new URL(`/login?next=${encodeURIComponent(here)}`, base), 303);
  }
  if (form?.get("decision") !== "allow" || !mayUseMcp(user)) {
    return NextResponse.redirect(redirectWith(value.redirectUri, { error: "access_denied", state: value.state, iss: base }), 303);
  }
  const code = await issueCode(user.id, value);
  return NextResponse.redirect(redirectWith(value.redirectUri, { code, state: value.state, iss: base }), 303);
}
