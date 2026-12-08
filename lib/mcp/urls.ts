/** Public addresses of the MCP server and its OAuth endpoints. */
import type { NextRequest } from "next/server";

/** Path of the MCP endpoint (Streamable HTTP). */
export const MCP_PATH = "/api/mcp";

/**
 * Public base URL of the instance: APP_URL when set (recommended behind a
 * reverse proxy), else the forwarded host, else the request's own origin.
 */
export function publicBase(req: Pick<NextRequest, "headers" | "nextUrl">): string {
  return baseFrom(req.headers, req.nextUrl.origin);
}

/** Same, from request headers (server components) and the origin to fall back on. */
export function baseFrom(headers: Pick<Headers, "get">, fallbackOrigin: string): string {
  const fromEnv = (process.env.APP_URL || "").trim().replace(/\/+$/, "");
  if (fromEnv) return fromEnv;
  const host = headers.get("x-forwarded-host") || headers.get("host");
  if (host) {
    const proto = (headers.get("x-forwarded-proto") || new URL(fallbackOrigin).protocol.replace(":", "")).split(",")[0].trim();
    return `${proto}://${host.split(",")[0].trim()}`;
  }
  return fallbackOrigin.replace(/\/+$/, "");
}

export const mcpUrl = (base: string) => `${base}${MCP_PATH}`;
export const resourceMetadataUrl = (base: string) => `${base}/.well-known/oauth-protected-resource${MCP_PATH}`;

/** Protected resource metadata (RFC 9728). */
export function protectedResourceMetadata(base: string) {
  return {
    resource: mcpUrl(base),
    authorization_servers: [base],
    bearer_methods_supported: ["header"],
    scopes_supported: [MCP_SCOPE],
    resource_name: "Kanby",
    resource_documentation: `${base}/help`,
  };
}

export const MCP_SCOPE = "kanby";

/** Authorization server metadata (RFC 8414). Public clients with PKCE only. */
export function authorizationServerMetadata(base: string) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/api/oauth/token`,
    registration_endpoint: `${base}/api/oauth/register`,
    revocation_endpoint: `${base}/api/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [MCP_SCOPE],
    authorization_response_iss_parameter_supported: true,
  };
}
