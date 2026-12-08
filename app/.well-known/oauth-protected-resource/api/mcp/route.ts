import { NextRequest, NextResponse } from "next/server";
import { protectedResourceMetadata, publicBase } from "@/lib/mcp/urls";

export const dynamic = "force-dynamic";

/** Same document at the path-specific location (RFC 9728 §3.1): /.well-known/oauth-protected-resource/api/mcp. */
export function GET(req: NextRequest) {
  return NextResponse.json(protectedResourceMetadata(publicBase(req)), { headers: { "Cache-Control": "public, max-age=300" } });
}
