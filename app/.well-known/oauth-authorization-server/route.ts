import { NextRequest, NextResponse } from "next/server";
import { authorizationServerMetadata, publicBase } from "@/lib/mcp/urls";

export const dynamic = "force-dynamic";

/** OAuth authorization server metadata (RFC 8414), used by MCP clients. */
export function GET(req: NextRequest) {
  return NextResponse.json(authorizationServerMetadata(publicBase(req)), { headers: { "Cache-Control": "public, max-age=300" } });
}
