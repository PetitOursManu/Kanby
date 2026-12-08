import { NextRequest, NextResponse } from "next/server";
import { protectedResourceMetadata, publicBase } from "@/lib/mcp/urls";

export const dynamic = "force-dynamic";

/** OAuth protected resource metadata of the MCP server (RFC 9728). */
export function GET(req: NextRequest) {
  return NextResponse.json(protectedResourceMetadata(publicBase(req)), { headers: { "Cache-Control": "public, max-age=300" } });
}
