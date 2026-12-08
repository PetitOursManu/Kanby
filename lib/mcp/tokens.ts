/**
 * MCP connections and their tokens.
 *
 * A connection is either an OAuth grant (claude.ai connectors, any MCP client
 * that does OAuth) or a personal MCP token created in the profile (Claude Code
 * and clients that take a fixed header). Raw tokens are random 256-bit values,
 * shown once; only their SHA-256 hash is stored, and they are never logged.
 */
import crypto from "node:crypto";
import type { McpConnection, User } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { mayUseMcp } from "@/lib/mcp/access";

export const PERSONAL_PREFIX = "kbm_";
export const ACCESS_PREFIX = "kbma_";
export const REFRESH_PREFIX = "kbmr_";
export const CODE_PREFIX = "kbmc_";

/** OAuth access tokens live one hour, refresh tokens 30 days (renewed at each refresh). */
export const ACCESS_TTL_SECONDS = 60 * 60;
export const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;

export const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
export const randomToken = (prefix: string) => `${prefix}${crypto.randomBytes(32).toString("base64url")}`;

/** Only the shapes our tokens can have; anything else is refused before any lookup. */
const TOKEN_RE = /^kbm(a?)_[A-Za-z0-9_-]{40,64}$/;

export type McpAuth = { user: User; connection: McpConnection };
export type McpAuthFailure = { reason: "missing" | "invalid" | "forbidden" };

/** Create a personal MCP token. The raw value is returned once. */
export async function createPersonalToken(userId: string, label: string) {
  const raw = randomToken(PERSONAL_PREFIX);
  const connection = await prisma.mcpConnection.create({
    data: { userId, kind: "token", label, prefix: raw.slice(PERSONAL_PREFIX.length, PERSONAL_PREFIX.length + 6), accessTokenHash: sha256(raw) },
  });
  return { raw, connection };
}

/** Issue the tokens of a new OAuth grant. */
export async function createOAuthConnection(userId: string, client: { id: string; name: string }, now = new Date()) {
  const access = randomToken(ACCESS_PREFIX);
  const refresh = randomToken(REFRESH_PREFIX);
  const connection = await prisma.mcpConnection.create({
    data: {
      userId,
      kind: "oauth",
      label: client.name,
      clientId: client.id,
      accessTokenHash: sha256(access),
      accessExpiresAt: new Date(now.getTime() + ACCESS_TTL_SECONDS * 1000),
      refreshTokenHash: sha256(refresh),
      refreshExpiresAt: new Date(now.getTime() + REFRESH_TTL_SECONDS * 1000),
    },
  });
  return { access, refresh, connection };
}

/**
 * Resolve the `Authorization: Bearer …` header of an MCP request.
 *  - missing / invalid (unknown, revoked, expired token) → the client must authenticate again (401);
 *  - forbidden: the token is valid but the account may not use MCP (switched off by an
 *    administrator, account deactivated, API access removed) → 403.
 */
export async function authenticateMcp(authorization: string | null, now = new Date()): Promise<McpAuth | McpAuthFailure> {
  if (!authorization?.startsWith("Bearer ")) return { reason: "missing" };
  const raw = authorization.slice("Bearer ".length).trim();
  if (!TOKEN_RE.test(raw)) return { reason: "invalid" };
  const connection = await prisma.mcpConnection.findUnique({ where: { accessTokenHash: sha256(raw) }, include: { user: true } });
  if (!connection || connection.revokedAt) return { reason: "invalid" };
  if (connection.accessExpiresAt && connection.accessExpiresAt <= now) return { reason: "invalid" };
  const { user, ...conn } = connection;
  if (!mayUseMcp(user)) return { reason: "forbidden" };

  // lastUsedAt, at most once a minute (best effort).
  if (!conn.lastUsedAt || now.getTime() - conn.lastUsedAt.getTime() > 60_000) {
    prisma.mcpConnection.update({ where: { id: conn.id }, data: { lastUsedAt: now } }).catch(() => {});
  }
  return { user, connection: conn };
}

/** Connections the user can see in their profile (revoked and dead grants are hidden). */
export async function listConnections(userId: string, now = new Date()) {
  const rows = await prisma.mcpConnection.findMany({
    where: { userId, revokedAt: null, OR: [{ kind: "token" }, { refreshExpiresAt: { gt: now } }] },
    orderBy: { createdAt: "desc" },
    select: { id: true, kind: true, label: true, prefix: true, lastUsedAt: true, createdAt: true },
  });
  return rows;
}

/** Revoke one of the user's connections. False when it is not theirs. */
export async function revokeConnection(userId: string, id: string, now = new Date()): Promise<boolean> {
  const r = await prisma.mcpConnection.updateMany({ where: { id, userId, revokedAt: null }, data: { revokedAt: now } });
  return r.count > 0;
}
