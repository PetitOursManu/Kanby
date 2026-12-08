import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth-guard";
import { revokeConnection } from "@/lib/mcp/tokens";

export const runtime = "nodejs";

/** DELETE /api/me/mcp/:id — revoke one of the account's MCP connections (it stops working at once). */
export async function DELETE(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = await requireUser(req);
  if ("error" in auth) return auth.error;
  if (!(await revokeConnection(auth.user.id, params.id))) return NextResponse.json({ error: "Connexion introuvable" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
