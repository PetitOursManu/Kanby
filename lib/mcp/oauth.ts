/**
 * Kanby as an OAuth 2.1 authorization server for its own MCP server.
 *
 * - Clients register themselves (RFC 7591 dynamic client registration), as
 *   claude.ai connectors do. Public clients only: no secret, PKCE S256 required.
 * - The person signs in to Kanby and approves the client on /oauth/authorize;
 *   only accounts an administrator allowed to use MCP can approve.
 * - Codes last 5 minutes and work once. Refresh tokens rotate at each use.
 * Tokens and codes are stored as SHA-256 hashes only.
 */
import crypto from "node:crypto";
import { prisma } from "@/lib/prisma";
import { mayUseMcp } from "@/lib/mcp/access";
import { MCP_SCOPE } from "@/lib/mcp/urls";
import {
  ACCESS_PREFIX,
  ACCESS_TTL_SECONDS,
  CODE_PREFIX,
  REFRESH_PREFIX,
  REFRESH_TTL_SECONDS,
  createOAuthConnection,
  randomToken,
  sha256,
} from "@/lib/mcp/tokens";

export class OAuthError extends Error {
  constructor(
    public code: string,
    public description: string,
    public status = 400,
  ) {
    super(description);
  }
}

const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_REDIRECT_URIS = 10;
const MAX_URI_LENGTH = 2000;
/** Registered clients that never got a connection are dropped after a day. */
const UNUSED_CLIENT_MS = 24 * 60 * 60 * 1000;

/* ---------- Redirect URIs ---------- */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** https, or http on a loopback address (native apps, Claude Code). No fragment, no credentials. */
export function isAcceptableRedirectUri(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length > MAX_URI_LENGTH) return false;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && LOOPBACK.has(u.hostname);
}

/**
 * Exact match, except that the port of a loopback address may differ
 * (RFC 8252 §7.3: native apps listen on a port chosen at run time).
 */
export function redirectUriMatches(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" || !LOOPBACK.has(u.hostname)) return false;
  return registered.some((r) => {
    try {
      const x = new URL(r);
      return x.protocol === "http:" && x.hostname === u.hostname && x.pathname === u.pathname && x.search === u.search;
    } catch {
      return false;
    }
  });
}

/* ---------- Dynamic client registration (RFC 7591) ---------- */

const cleanName = (v: unknown) =>
  (typeof v === "string" ? v : "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);

export async function registerClient(body: Record<string, unknown> | null, now = new Date()) {
  if (!body) throw new OAuthError("invalid_client_metadata", "The body must be a JSON object.");
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
    throw new OAuthError("invalid_redirect_uri", `Give 1 to ${MAX_REDIRECT_URIS} redirect_uris.`);
  }
  if (!uris.every(isAcceptableRedirectUri)) {
    throw new OAuthError("invalid_redirect_uri", "Each redirect URI must be https, or http on localhost / 127.0.0.1, without fragment.");
  }
  const method = body.token_endpoint_auth_method ?? "none";
  if (method !== "none") throw new OAuthError("invalid_client_metadata", 'Only public clients are supported: token_endpoint_auth_method "none".');
  const grants = body.grant_types ?? ["authorization_code", "refresh_token"];
  if (!Array.isArray(grants) || grants.some((g) => g !== "authorization_code" && g !== "refresh_token")) {
    throw new OAuthError("invalid_client_metadata", "Supported grant_types: authorization_code, refresh_token.");
  }
  const responses = body.response_types ?? ["code"];
  if (!Array.isArray(responses) || responses.some((r) => r !== "code")) {
    throw new OAuthError("invalid_client_metadata", 'Supported response_types: "code".');
  }

  // Housekeeping: registrations that never led to a connection, and dead codes.
  await prisma.mcpClient.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - UNUSED_CLIENT_MS) }, connections: { none: {} } } }).catch(() => {});
  await prisma.mcpAuthCode.deleteMany({ where: { expiresAt: { lt: now } } }).catch(() => {});

  const client = await prisma.mcpClient.create({
    data: { id: `kbc_${crypto.randomBytes(16).toString("base64url")}`, name: cleanName(body.client_name) || "MCP client", redirectUris: uris as string[] },
  });
  return {
    client_id: client.id,
    client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
    client_name: client.name,
    redirect_uris: client.redirectUris,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    scope: MCP_SCOPE,
  };
}

/* ---------- Authorization request ---------- */

export const AUTHORIZE_PARAMS = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"] as const;

export type AuthorizeParams = {
  response_type?: string;
  client_id?: string;
  redirect_uri?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  state?: string;
  scope?: string;
  resource?: string;
};

export type ValidAuthorize = {
  client: { id: string; name: string };
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  resource: string | null;
};

/**
 * Check an authorization request.
 *  - `fatal`: the client or redirect URI cannot be trusted: show the error, never redirect.
 *  - `redirect`: report the error to the client's redirect URI.
 */
export async function validateAuthorize(
  p: AuthorizeParams,
  mcpUrl: string,
): Promise<{ ok: true; value: ValidAuthorize } | { ok: false; fatal: true; error: string } | { ok: false; fatal: false; redirectUri: string; error: string; description: string; state: string | null }> {
  const client = p.client_id ? await prisma.mcpClient.findUnique({ where: { id: p.client_id } }) : null;
  if (!client) return { ok: false, fatal: true, error: "unknown_client" };
  const redirectUri = p.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : "");
  if (!redirectUri || !redirectUriMatches(client.redirectUris, redirectUri)) return { ok: false, fatal: true, error: "bad_redirect_uri" };

  const state = typeof p.state === "string" ? p.state : null;
  const fail = (error: string, description: string) => ({ ok: false as const, fatal: false as const, redirectUri, error, description, state });
  if (p.response_type !== "code") return fail("unsupported_response_type", 'response_type must be "code".');
  if (!p.code_challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge)) return fail("invalid_request", "PKCE code_challenge is required.");
  if (p.code_challenge_method !== "S256") return fail("invalid_request", 'code_challenge_method must be "S256".');
  if (p.resource && !sameResource(p.resource, mcpUrl)) return fail("invalid_target", "Unknown resource.");
  return {
    ok: true,
    value: { client: { id: client.id, name: client.name }, redirectUri, codeChallenge: p.code_challenge, state, resource: p.resource || null },
  };
}

/** The resource indicator (RFC 8707) must name this MCP server (or the instance). */
export function sameResource(resource: string, mcpUrl: string): boolean {
  const norm = (s: string) => s.replace(/\/+$/, "");
  return norm(resource) === norm(mcpUrl) || norm(resource) === norm(new URL(mcpUrl).origin);
}

/** The person approved: a one-time code, bound to the client, redirect URI, PKCE challenge and user. */
export async function issueCode(userId: string, a: ValidAuthorize, now = new Date()): Promise<string> {
  const code = randomToken(CODE_PREFIX);
  await prisma.mcpAuthCode.create({
    data: {
      codeHash: sha256(code),
      clientId: a.client.id,
      userId,
      redirectUri: a.redirectUri,
      codeChallenge: a.codeChallenge,
      resource: a.resource,
      expiresAt: new Date(now.getTime() + CODE_TTL_MS),
    },
  });
  return code;
}

export function redirectWith(redirectUri: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  return u.toString();
}

/* ---------- Token endpoint ---------- */

export type TokenResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
};

/** PKCE S256 (RFC 7636): BASE64URL(SHA256(verifier)) must equal the challenge. */
export function pkceOk(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const a = Buffer.from(crypto.createHash("sha256").update(verifier).digest("base64url"));
  const b = Buffer.from(challenge);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function exchangeToken(form: URLSearchParams, mcpUrl: string, now = new Date()): Promise<TokenResponse> {
  const grant = form.get("grant_type");
  if (grant === "authorization_code") return exchangeCode(form, mcpUrl, now);
  if (grant === "refresh_token") return refresh(form, mcpUrl, now);
  throw new OAuthError("unsupported_grant_type", "Supported: authorization_code, refresh_token.");
}

async function exchangeCode(form: URLSearchParams, mcpUrl: string, now: Date): Promise<TokenResponse> {
  const code = form.get("code") ?? "";
  const clientId = form.get("client_id") ?? "";
  const verifier = form.get("code_verifier") ?? "";
  if (!code || !clientId || !verifier) throw new OAuthError("invalid_request", "code, client_id and code_verifier are required.");
  const resource = form.get("resource");
  if (resource && !sameResource(resource, mcpUrl)) throw new OAuthError("invalid_target", "Unknown resource.");

  const codeHash = sha256(code);
  const row = await prisma.mcpAuthCode.findUnique({ where: { codeHash }, include: { client: true, user: true } });
  if (!row || row.usedAt || row.expiresAt <= now) throw new OAuthError("invalid_grant", "The code is invalid, expired or already used.");
  // Use it now, once, whatever happens next.
  const used = await prisma.mcpAuthCode.updateMany({ where: { codeHash, usedAt: null }, data: { usedAt: now } });
  if (used.count !== 1) throw new OAuthError("invalid_grant", "The code is invalid, expired or already used.");

  if (row.clientId !== clientId) throw new OAuthError("invalid_grant", "The code was issued to another client.");
  const redirectUri = form.get("redirect_uri");
  if (redirectUri !== null && redirectUri !== row.redirectUri) throw new OAuthError("invalid_grant", "redirect_uri does not match.");
  if (!pkceOk(verifier, row.codeChallenge)) throw new OAuthError("invalid_grant", "PKCE verification failed.");
  if (!mayUseMcp(row.user)) throw new OAuthError("invalid_grant", "This Kanby account may not use MCP.");

  const { access, refresh: refreshToken } = await createOAuthConnection(row.userId, row.client, now);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_SECONDS, refresh_token: refreshToken, scope: MCP_SCOPE };
}

async function refresh(form: URLSearchParams, mcpUrl: string, now: Date): Promise<TokenResponse> {
  const token = form.get("refresh_token") ?? "";
  const clientId = form.get("client_id");
  if (!token.startsWith(REFRESH_PREFIX)) throw new OAuthError("invalid_grant", "Invalid refresh token.");
  const resource = form.get("resource");
  if (resource && !sameResource(resource, mcpUrl)) throw new OAuthError("invalid_target", "Unknown resource.");

  const hash = sha256(token);
  const conn = await prisma.mcpConnection.findUnique({ where: { refreshTokenHash: hash }, include: { user: true } });
  if (!conn || conn.revokedAt || !conn.refreshExpiresAt || conn.refreshExpiresAt <= now) throw new OAuthError("invalid_grant", "Invalid refresh token.");
  if (clientId && conn.clientId !== clientId) throw new OAuthError("invalid_grant", "The token was issued to another client.");
  if (!mayUseMcp(conn.user)) throw new OAuthError("invalid_grant", "This Kanby account may not use MCP.");

  // Rotation: the old refresh token stops working in the same write that issues the new one.
  const access = randomToken(ACCESS_PREFIX);
  const next = randomToken(REFRESH_PREFIX);
  const r = await prisma.mcpConnection.updateMany({
    where: { id: conn.id, refreshTokenHash: hash, revokedAt: null },
    data: {
      accessTokenHash: sha256(access),
      accessExpiresAt: new Date(now.getTime() + ACCESS_TTL_SECONDS * 1000),
      refreshTokenHash: sha256(next),
      refreshExpiresAt: new Date(now.getTime() + REFRESH_TTL_SECONDS * 1000),
    },
  });
  if (r.count !== 1) throw new OAuthError("invalid_grant", "Invalid refresh token.");
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_SECONDS, refresh_token: next, scope: MCP_SCOPE };
}

/** Token revocation (RFC 7009): revoke the whole connection. Unknown tokens are ignored. */
export async function revokeToken(token: string, now = new Date()): Promise<void> {
  if (!token) return;
  const hash = sha256(token);
  const where = token.startsWith(REFRESH_PREFIX) ? { refreshTokenHash: hash } : token.startsWith(ACCESS_PREFIX) ? { accessTokenHash: hash } : null;
  if (!where) return;
  await prisma.mcpConnection.updateMany({ where: { ...where, kind: "oauth", revokedAt: null }, data: { revokedAt: now } });
}
