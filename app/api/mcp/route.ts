import { NextRequest, NextResponse } from "next/server";
import { getTranslator, parseLocale } from "@/lib/i18n";
import { routeCallerAs } from "@/lib/ai/internal";
import { authenticateMcp } from "@/lib/mcp/tokens";
import { handleBody } from "@/lib/mcp/server";
import { publicBase, resourceMetadataUrl } from "@/lib/mcp/urls";
import { rateLimitKey, rateLimitOr429 } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 1_000_000;
/** Per connection: 120 requests a minute. */
const RATE_MAX = 120;
const RATE_WINDOW_S = 60;

function clientIp(req: NextRequest): string | null {
  return req.headers.get("x-forwarded-for")?.split(",")[0].trim() || req.ip || null;
}

/** 401 with the pointer MCP clients follow to find how to sign in (RFC 9728). */
function unauthorized(req: NextRequest, error?: "invalid_token") {
  const base = publicBase(req);
  const params = [`resource_metadata="${resourceMetadataUrl(base)}"`, ...(error ? [`error="${error}"`] : [])];
  return NextResponse.json(
    { error: error ? "Jeton MCP invalide ou expiré" : "Non authentifié" },
    { status: 401, headers: { "WWW-Authenticate": `Bearer ${params.join(", ")}`, "Cache-Control": "no-store" } },
  );
}

/**
 * POST /api/mcp — Kanby's MCP server (Streamable HTTP, stateless, JSON answers).
 * Auth: `Authorization: Bearer <OAuth access token | personal MCP token>`.
 */
export async function POST(req: NextRequest) {
  // Failed authentications are limited per IP; authenticated calls per connection.
  const auth = await authenticateMcp(req.headers.get("authorization"));
  if ("reason" in auth) {
    const limited = rateLimitOr429(req, "mcp-auth", 30, 60);
    if (limited) return limited;
    if (auth.reason === "forbidden") {
      const t = getTranslator("fr");
      return NextResponse.json({ error: t("api.mcpDisabled") }, { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    return unauthorized(req, auth.reason === "invalid" ? "invalid_token" : undefined);
  }
  const rl = rateLimitKey(`mcp:${auth.connection.id}`, RATE_MAX, RATE_WINDOW_S);
  if (!rl.ok) {
    const retryAfter = Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1000));
    return NextResponse.json({ error: "Trop de requêtes, réessayez dans un instant" }, { status: 429, headers: { "Retry-After": String(retryAfter) } });
  }

  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) {
    return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } }, { status: 413 });
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
  }

  const { user, connection } = auth;
  const result = await handleBody(body, {
    user,
    connectionId: connection.id,
    call: routeCallerAs(user, { url: req.url, ip: clientIp(req) }),
    t: getTranslator(parseLocale(user.locale)),
  });
  if (result === null) return new NextResponse(null, { status: 202 });
  return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
}

/** No server-initiated stream (stateless server): GET is not offered. */
export async function GET() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}

/** No sessions to end. */
export async function DELETE() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}
