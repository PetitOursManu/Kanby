import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth-guard";
import { mayUseMcp } from "@/lib/mcp/access";
import { createPersonalToken, listConnections } from "@/lib/mcp/tokens";
import { mcpUrl, publicBase } from "@/lib/mcp/urls";
import { LIMITS, badRequest, readJson } from "@/lib/validation";
import { rateLimitOr429 } from "@/lib/rate-limit";

export const runtime = "nodejs";

/** GET /api/me/mcp — whether MCP is on for this account, the server address, and the account's connections. */
export async function GET(req: NextRequest) {
  const auth = await requireUser(req);
  if ("error" in auth) return auth.error;
  const connections = await listConnections(auth.user.id);
  return NextResponse.json({ enabled: mayUseMcp(auth.user), url: mcpUrl(publicBase(req)), connections });
}

/** POST /api/me/mcp — body { label } — a personal MCP token (Claude Code…). The raw token is returned once. */
export async function POST(req: NextRequest) {
  const limited = rateLimitOr429(req, "mcp-token", 20, 60 * 60);
  if (limited) return limited;
  const auth = await requireUser(req);
  if ("error" in auth) return auth.error;
  // Only from the web app: a token cannot mint other tokens.
  if (req.headers.get("authorization")) return NextResponse.json({ error: "Accès refusé" }, { status: 403 });
  if (!mayUseMcp(auth.user)) return NextResponse.json({ error: "L'accès MCP n'est pas activé pour ce compte" }, { status: 403 });

  const body = (await readJson<{ label: string }>(req)) ?? {};
  if (body.label !== undefined && typeof body.label !== "string") return badRequest("Nom invalide");
  const label = (typeof body.label === "string" ? body.label.trim() : "").slice(0, LIMITS.tokenLabel) || "MCP";
  const { raw, connection } = await createPersonalToken(auth.user.id, label);
  return NextResponse.json(
    { raw, connection: { id: connection.id, kind: connection.kind, label: connection.label, prefix: connection.prefix, lastUsedAt: null, createdAt: connection.createdAt } },
    { status: 201, headers: { "Cache-Control": "no-store" } },
  );
}
