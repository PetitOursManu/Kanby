/**
 * Kanby's MCP server, without a database: Prisma is a small in-memory fake.
 * The MCP endpoint (`app/api/mcp/route.ts`) and Kanby's real API routes run
 * as they are, so "who may do what" is the real chain: token → account
 * switch → tool → API route as that user.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, any>;

const { db, fakePrisma } = vi.hoisted(() => {
  const db = {
    users: [] as Row[],
    boards: [] as Row[],
    members: [] as Row[],
    columns: [] as Row[],
    cards: [] as Row[],
    comments: [] as Row[],
    checklist: [] as Row[],
    connections: [] as Row[],
    clients: [] as Row[],
    codes: [] as Row[],
    seq: 0,
  };
  /** Scalar equality on the keys of `where` (null matches a missing value). Nested filters are handled by the callers. */
  const matches = (row: Row, where: Row = {}) =>
    Object.entries(where).every(([k, v]) => (v !== null && typeof v === "object" && !(v instanceof Date) ? true : (row[k] ?? null) === v));
  const userOf = (id: string) => db.users.find((u) => u.id === id) ?? null;
  const boardOf = (id: string) => db.boards.find((b) => b.id === id) ?? null;
  const cardsWhere = (w: Row) =>
    db.cards.filter(
      (c) =>
        (w.boardId === undefined || c.boardId === w.boardId) &&
        (w.columnId === undefined || c.columnId === w.columnId) &&
        (w.assigneeId === undefined || (c.assigneeId ?? null) === w.assigneeId) &&
        (w.board?.parentId === undefined || boardOf(c.boardId)?.parentId === w.board.parentId),
    );
  const cardIdsWhere = (w: Row = {}) => new Set(cardsWhere(w).map((c) => c.id));
  const fullBoard = (b: Row) => ({
    ...b,
    owner: userOf(b.ownerId),
    columns: db.columns.filter((c) => c.boardId === b.id).map((c) => ({ ...c, cards: [] })),
    labels: [],
    members: db.members.filter((m) => m.boardId === b.id).map((m) => ({ ...m, user: userOf(m.userId) })),
    _count: {
      columns: db.columns.filter((c) => c.boardId === b.id).length,
      cards: db.cards.filter((c) => c.boardId === b.id).length,
      labels: 0,
      members: db.members.filter((m) => m.boardId === b.id).length,
      children: db.boards.filter((x) => x.parentId === b.id).length,
    },
  });
  const withUser = (c: Row | null) => (c ? { ...c, user: userOf(c.userId) } : null);

  const fakePrisma = {
    user: { findUnique: async ({ where }: Row) => userOf(where.id) },
    board: {
      findUnique: async ({ where }: Row) => {
        const b = boardOf(where.id);
        return b ? fullBoard(b) : null;
      },
      findFirst: async ({ where }: Row) => {
        const b = boardOf(where.id);
        if (!b) return null;
        const ok = where.OR.some((c: Row) => (c.ownerId && b.ownerId === c.ownerId) || (c.members && db.members.some((m) => m.boardId === b.id && m.userId === c.members.some.userId)));
        return ok ? b : null;
      },
    },
    boardMember: {
      findUnique: async ({ where }: Row) => {
        const { boardId, userId } = where.boardId_userId;
        const m = db.members.find((x) => x.boardId === boardId && x.userId === userId);
        return m ? { ...m, user: userOf(userId), board: boardOf(boardId) } : null;
      },
    },
    column: {
      findUnique: async ({ where }: Row) => {
        const c = db.columns.find((x) => x.id === where.id);
        return c ? { ...c, board: boardOf(c.boardId), _count: { cards: db.cards.filter((x) => x.columnId === c.id).length } } : null;
      },
    },
    card: {
      findUnique: async ({ where }: Row) => {
        const c = db.cards.find((x) => x.id === where.id);
        if (!c) return null;
        return {
          ...c,
          board: boardOf(c.boardId),
          column: db.columns.find((x) => x.id === c.columnId),
          _count: { checklist: db.checklist.filter((i) => i.cardId === c.id).length, comments: db.comments.filter((i) => i.cardId === c.id).length },
        };
      },
      findMany: async ({ where, take }: Row) => cardsWhere(where).slice(0, take ?? 1e9),
      count: async ({ where }: Row) => cardsWhere(where).length,
    },
    comment: {
      count: async ({ where }: Row) => db.comments.filter((c) => cardIdsWhere(where.card).has(c.cardId)).length,
      findUnique: async () => null,
    },
    checklistItem: {
      count: async ({ where }: Row) => db.checklist.filter((c) => cardIdsWhere(where.card).has(c.cardId)).length,
      findUnique: async () => null,
    },
    label: { findUnique: async () => null },
    mcpConnection: {
      findUnique: async ({ where }: Row) => withUser(db.connections.find((c) => matches(c, where)) ?? null),
      findMany: async ({ where }: Row) => db.connections.filter((c) => c.userId === where.userId && !c.revokedAt),
      create: async ({ data }: Row) => {
        const row = { id: `conn${++db.seq}`, accessExpiresAt: null, refreshTokenHash: null, refreshExpiresAt: null, lastUsedAt: null, revokedAt: null, clientId: null, prefix: null, createdAt: new Date(), ...data };
        db.connections.push(row);
        return row;
      },
      update: async ({ where, data }: Row) => Object.assign(db.connections.find((c) => c.id === where.id)!, data),
      updateMany: async ({ where, data }: Row) => {
        const rows = db.connections.filter((c) => matches(c, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
    },
    mcpClient: {
      create: async ({ data }: Row) => {
        const row = { createdAt: new Date(), ...data };
        db.clients.push(row);
        return row;
      },
      findUnique: async ({ where }: Row) => db.clients.find((c) => c.id === where.id) ?? null,
      deleteMany: async () => ({ count: 0 }),
    },
    mcpAuthCode: {
      create: async ({ data }: Row) => {
        const row = { usedAt: null, createdAt: new Date(), ...data };
        db.codes.push(row);
        return row;
      },
      findUnique: async ({ where }: Row) => {
        const c = db.codes.find((x) => x.codeHash === where.codeHash);
        return c ? { ...c, client: db.clients.find((x) => x.id === c.clientId), user: userOf(c.userId) } : null;
      },
      updateMany: async ({ where, data }: Row) => {
        const rows = db.codes.filter((c) => matches(c, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
      deleteMany: async () => ({ count: 0 }),
    },
  };
  return { db, fakePrisma };
});

vi.mock("@/lib/prisma", () => ({ prisma: fakePrisma }));

process.env.JWT_SECRET = "test-secret-for-mcp";
delete process.env.APP_URL;

import { POST as mcpPost } from "@/app/api/mcp/route";
import { createPersonalToken } from "@/lib/mcp/tokens";
import { mayUseMcp } from "@/lib/mcp/access";
import { handleBody, mcpTools, type McpContext } from "@/lib/mcp/server";
import { exchangeToken, isAcceptableRedirectUri, issueCode, pkceOk, redirectUriMatches, registerClient, validateAuthorize } from "@/lib/mcp/oauth";
import { getTranslator } from "@/lib/i18n";
import crypto from "node:crypto";

const BASE = "https://kanby.example.com";
const MCP = `${BASE}/api/mcp`;

const user = (o: Row) => ({
  email: `${o.id}@example.com`,
  displayName: o.id,
  globalRole: "USER",
  active: true,
  mcpAccess: true,
  canUseApi: true,
  maxBoards: null,
  aiAccess: false,
  locale: "fr",
  mustChangePwd: false,
  ...o,
});

beforeEach(() => {
  db.users = [user({ id: "ada", displayName: "Ada" }), user({ id: "bob", displayName: "Bob" }), user({ id: "eve", displayName: "Eve", mcpAccess: false })];
  db.boards = [{ id: "b-ada", name: "Ada's secrets", type: "PERSONAL", ownerId: "ada", parentId: null }];
  db.members = [];
  db.columns = [{ id: "col-ada", name: "À faire", kind: "TODO", order: 0, boardId: "b-ada" }];
  db.cards = [
    { id: "card-1", title: "Payer les fournisseurs", boardId: "b-ada", columnId: "col-ada", order: 0 },
    { id: "card-2", title: "Relancer la banque", boardId: "b-ada", columnId: "col-ada", order: 1 },
  ];
  db.comments = [{ id: "cm1", cardId: "card-1", text: "ok" }];
  db.checklist = [{ id: "ck1", cardId: "card-2", text: "appeler" }];
  db.connections = [];
  db.clients = [];
  db.codes = [];
});

/** One MCP HTTP request through the real endpoint. */
async function mcp(token: string | null, body: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", "x-forwarded-for": `10.0.0.${Math.floor(Math.random() * 250)}` };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await mcpPost(new NextRequest(MCP, { method: "POST", headers, body: JSON.stringify(body) }));
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
}
const callTool = (token: string, name: string, args: Row = {}) => mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const toolText = (r: { json: any }) => r.json.result.content[0].text as string;

/* ---------------------------------------------------------------- */

describe("access", () => {
  it("without a token: 401 with the pointer to the OAuth metadata", async () => {
    const r = await mcp(null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/api/mcp"`);
  });

  it("an unknown or revoked token: 401 invalid_token", async () => {
    const r = await mcp(`kbm_${"x".repeat(43)}`, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("an account the admin did not allow is refused, even with a valid token", async () => {
    const { raw } = await createPersonalToken("eve", "Claude Code");
    const r = await callTool(raw, "list_boards");
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("L'accès MCP n'est pas activé pour ce compte");
  });

  it("MCP is off by default, and API restrictions or a deactivated account also cut it", () => {
    const base = user({ id: "x" }) as any;
    expect(mayUseMcp({ ...base, mcpAccess: false })).toBe(false);
    expect(mayUseMcp(base)).toBe(true);
    expect(mayUseMcp({ ...base, active: false })).toBe(false);
    expect(mayUseMcp({ ...base, canUseApi: false })).toBe(false);
    expect(mayUseMcp({ ...base, globalRole: "ADMIN", mcpAccess: false })).toBe(false); // admins switch it on for themselves too
  });

  it("the admin cutting access blocks a connection that already works, at the next request", async () => {
    const { raw } = await createPersonalToken("ada", "Claude Code");
    expect((await mcp(raw, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(200);

    db.users.find((u) => u.id === "ada")!.mcpAccess = false;
    const cut = await callTool(raw, "get_board", { boardId: "b-ada" });
    expect(cut.status).toBe(403);

    db.users.find((u) => u.id === "ada")!.mcpAccess = true;
    expect((await callTool(raw, "get_board", { boardId: "b-ada" })).status).toBe(200);
    db.users.find((u) => u.id === "ada")!.active = false; // account deactivated
    expect((await callTool(raw, "get_board", { boardId: "b-ada" })).status).toBe(403);
  });

  it("the admin cutting access also stops OAuth refreshes", async () => {
    const { refresh } = await oauthTokens("ada");
    db.users.find((u) => u.id === "ada")!.mcpAccess = false;
    const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh });
    await expect(exchangeToken(form, MCP)).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("a connection revoked by its owner stops at once", async () => {
    const { raw, connection } = await createPersonalToken("ada", "Claude Code");
    connection.revokedAt = new Date();
    expect((await mcp(raw, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
  });
});

describe("one user, their own boards only", () => {
  it("the owner reads their board through the real API route", async () => {
    const { raw } = await createPersonalToken("ada", "Claude");
    const r = await callTool(raw, "get_board", { boardId: "b-ada" });
    expect(r.json.result.isError).toBe(false);
    expect(JSON.parse(toolText(r))).toMatchObject({ id: "b-ada", name: "Ada's secrets", yourRole: "OWNER" });
  });

  it("another user cannot read it: the API route refuses them", async () => {
    const { raw } = await createPersonalToken("bob", "Claude");
    const r = await callTool(raw, "get_board", { boardId: "b-ada" });
    expect(r.status).toBe(200);
    expect(r.json.result.isError).toBe(true);
    expect(toolText(r)).toBe("Error 403: Accès refusé");
    expect(toolText(r)).not.toContain("secrets");
  });

  it("…nor learn what a deletion would take away", async () => {
    const { raw } = await createPersonalToken("bob", "Claude");
    const r = await callTool(raw, "prepare_deletion", { kind: "column", id: "col-ada" });
    expect(r.json.result.isError).toBe(true);
    expect(toolText(r)).toBe("Column not found.");
    expect(toolText(r)).not.toMatch(/Payer|confirmationCode/);
  });
});

describe("tools", () => {
  it("lists the board, column, card, checklist and comment tools, never the admin ones", () => {
    const names = mcpTools().map((t) => t.name);
    for (const n of ["list_boards", "get_board", "create_board", "update_board", "create_column", "update_column", "create_card", "update_card", "move_card", "add_checklist_items", "update_checklist_item", "add_comment", "prepare_deletion", "confirm_deletion"]) {
      expect(names).toContain(n);
    }
    expect(names.filter((n) => n.startsWith("admin_") || n.startsWith("delete_") || n === "open_page")).toEqual([]);
  });

  it("marks reads read-only and only the confirmed deletion (and type changes) destructive", () => {
    const by = Object.fromEntries(mcpTools().map((t) => [t.name, t.annotations]));
    expect(by.get_board).toMatchObject({ readOnlyHint: true });
    expect(by.prepare_deletion).toMatchObject({ readOnlyHint: true });
    expect(by.confirm_deletion).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(by.create_card).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(by.update_board).toMatchObject({ destructiveHint: true });
  });

  it("initialize answers the version the client asks for when supported, else the newest", async () => {
    const { raw } = await createPersonalToken("ada", "Claude");
    const init = (v: string) => mcp(raw, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: v, capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect((await init("2025-06-18")).json.result.protocolVersion).toBe("2025-06-18");
    const r = await init("2099-01-01");
    expect(r.json.result.protocolVersion).toBe("2025-11-25");
    expect(r.json.result.capabilities).toEqual({ tools: { listChanged: false } });
    expect(r.json.result.serverInfo.name).toBe("kanby");
  });

  it("notifications get 202 and no body; unknown methods a JSON-RPC error", async () => {
    const { raw } = await createPersonalToken("ada", "Claude");
    expect((await mcp(raw, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const r = await mcp(raw, { jsonrpc: "2.0", id: 7, method: "sampling/createMessage" });
    expect(r.json).toEqual({ jsonrpc: "2.0", id: 7, error: { code: -32601, message: "Method not found: sampling/createMessage" } });
  });
});

describe("deletions in two steps", () => {
  /** The MCP handler with a recording fake of Kanby's API routes. */
  function ctx(userId = "ada", connectionId = "conn-a") {
    const calls: { method: string; path: string; query?: unknown }[] = [];
    const c: McpContext = {
      user: db.users.find((u) => u.id === userId) as any,
      connectionId,
      t: getTranslator("fr"),
      call: (async (method: string, path: string, opts: Row = {}) => {
        calls.push({ method, path, query: opts.query });
        return { ok: true };
      }) as any,
    };
    return { c, calls };
  }
  const run = async (c: McpContext, name: string, args: Row) => {
    const r: any = await handleBody({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, c);
    return { isError: r.result.isError as boolean, text: r.result.content[0].text as string };
  };

  it("confirm_deletion without the preparation step deletes nothing", async () => {
    const { c, calls } = ctx();
    const noCode = await handleBody({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "confirm_deletion", arguments: { kind: "card", id: "card-1" } } }, c);
    expect((noCode as any).result.isError).toBe(true);
    const madeUp = await run(c, "confirm_deletion", { kind: "card", id: "card-1", confirmationCode: "del_123456789012345678" });
    expect(madeUp.isError).toBe(true);
    expect(madeUp.text).toMatch(/^Nothing was deleted/);
    expect(calls).toEqual([]);
  });

  it("prepare_deletion deletes nothing and says what goes along", async () => {
    const { c, calls } = ctx();
    const r = await run(c, "prepare_deletion", { kind: "column", id: "col-ada" });
    expect(r.isError).toBe(false);
    const p = JSON.parse(r.text);
    expect(p.nothingDeletedYet).toBe(true);
    expect(p.deletes).toMatchObject({ kind: "column", name: "À faire", board: "Ada's secrets" });
    expect(p.alsoDeleted).toEqual({ cards: { count: 2, titles: ["Payer les fournisseurs", "Relancer la banque"] }, checklistItems: 1, comments: 1 });
    expect(p.confirmationCode).toMatch(/^del_/);
    expect(p.expiresInSeconds).toBe(300);
    expect(calls).toEqual([]);
  });

  it("the code deletes that exact item, once, through the API route", async () => {
    const { c, calls } = ctx();
    const { confirmationCode } = JSON.parse((await run(c, "prepare_deletion", { kind: "column", id: "col-ada" })).text);
    const r = await run(c, "confirm_deletion", { kind: "column", id: "col-ada", confirmationCode });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toMatchObject({ deleted: true, deletes: { name: "À faire" } });
    expect(calls).toEqual([{ method: "DELETE", path: "/api/columns/col-ada", query: undefined }]);
    expect((await run(c, "confirm_deletion", { kind: "column", id: "col-ada", confirmationCode })).isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("a code is bound to its target, its user and its connection", async () => {
    const { c, calls } = ctx();
    const prep = async () => JSON.parse((await run(c, "prepare_deletion", { kind: "card", id: "card-1" })).text).confirmationCode;

    // Another item: refused, and the code is spent.
    let code = await prep();
    expect((await run(c, "confirm_deletion", { kind: "card", id: "card-2", confirmationCode: code })).isError).toBe(true);
    expect((await run(c, "confirm_deletion", { kind: "card", id: "card-1", confirmationCode: code })).isError).toBe(true);

    // Another connection of the same user, or another user.
    code = await prep();
    expect((await run(ctx("ada", "conn-other").c, "confirm_deletion", { kind: "card", id: "card-1", confirmationCode: code })).isError).toBe(true);
    db.members.push({ id: "m1", boardId: "b-ada", userId: "bob", role: "MEMBER" });
    expect((await run(ctx("bob", "conn-a").c, "confirm_deletion", { kind: "card", id: "card-1", confirmationCode: code })).isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it("if the item changed after the preparation, nothing is deleted", async () => {
    const { c, calls } = ctx();
    const { confirmationCode } = JSON.parse((await run(c, "prepare_deletion", { kind: "column", id: "col-ada" })).text);
    db.cards.push({ id: "card-3", title: "Nouvelle tâche", boardId: "b-ada", columnId: "col-ada", order: 2 });
    const r = await run(c, "confirm_deletion", { kind: "column", id: "col-ada", confirmationCode });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/changed since prepare_deletion/);
    expect(calls).toEqual([]);
  });

  it("rights are checked again at confirmation: a member removed in between is refused", async () => {
    db.members.push({ id: "m1", boardId: "b-ada", userId: "bob", role: "MEMBER" });
    const { c, calls } = ctx("bob", "conn-b");
    const { confirmationCode } = JSON.parse((await run(c, "prepare_deletion", { kind: "card", id: "card-1" })).text);
    db.members = [];
    const r = await run(c, "confirm_deletion", { kind: "card", id: "card-1", confirmationCode });
    expect(r.isError).toBe(true);
    expect(calls).toEqual([]);
  });
});

/* ---------- OAuth ---------- */

const verifier = "v".repeat(20) + crypto.randomBytes(24).toString("base64url");
const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");

async function oauthTokens(userId: string) {
  const reg = await registerClient({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
  const check = await validateAuthorize(
    { response_type: "code", client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: challenge, code_challenge_method: "S256", state: "s1", resource: MCP },
    MCP,
  );
  if (!check.ok) throw new Error("authorize refused");
  const code = await issueCode(userId, check.value);
  const t = await exchangeToken(new URLSearchParams({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_verifier: verifier }), MCP);
  return { access: t.access_token, refresh: t.refresh_token, clientId: reg.client_id, code };
}

describe("OAuth (claude.ai connectors)", () => {
  it("registers public clients with https (or loopback) redirect URIs only", async () => {
    await expect(registerClient({ redirect_uris: ["http://evil.example.com/cb"] })).rejects.toMatchObject({ code: "invalid_redirect_uri" });
    await expect(registerClient({ redirect_uris: ["https://claude.ai/cb"], token_endpoint_auth_method: "client_secret_basic" })).rejects.toMatchObject({ code: "invalid_client_metadata" });
    expect(isAcceptableRedirectUri("http://localhost:4567/callback")).toBe(true);
    expect(isAcceptableRedirectUri("https://claude.ai/cb#frag")).toBe(false);
    expect(redirectUriMatches(["http://localhost/callback"], "http://localhost:51234/callback")).toBe(true);
    expect(redirectUriMatches(["https://claude.ai/api/mcp/auth_callback"], "https://claude.ai/api/mcp/auth_callback/x")).toBe(false);
  });

  it("an unknown client or redirect URI is never redirected to", async () => {
    const reg = await registerClient({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
    expect(await validateAuthorize({ client_id: "nope" }, MCP)).toMatchObject({ ok: false, fatal: true });
    expect(await validateAuthorize({ client_id: reg.client_id, redirect_uri: "https://evil.example.com/cb" }, MCP)).toMatchObject({ ok: false, fatal: true });
    expect(await validateAuthorize({ client_id: reg.client_id, response_type: "code", code_challenge: challenge, code_challenge_method: "plain" }, MCP)).toMatchObject({
      ok: false,
      fatal: false,
      error: "invalid_request",
    });
  });

  it("code + PKCE → tokens that work on the MCP endpoint; codes work once", async () => {
    const { access, code, clientId } = await oauthTokens("ada");
    expect(db.connections[0]).toMatchObject({ kind: "oauth", label: "Claude", userId: "ada" });
    expect(JSON.stringify(db.connections)).not.toContain(access); // only hashes are stored
    expect((await callTool(access, "get_board", { boardId: "b-ada" })).json.result.isError).toBe(false);
    const again = new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, code_verifier: verifier });
    await expect(exchangeToken(again, MCP)).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("a wrong PKCE verifier is refused", async () => {
    const reg = await registerClient({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
    const check = await validateAuthorize({ response_type: "code", client_id: reg.client_id, code_challenge: challenge, code_challenge_method: "S256" }, MCP);
    if (!check.ok) throw new Error("refused");
    const code = await issueCode("ada", check.value);
    const form = new URLSearchParams({ grant_type: "authorization_code", code, client_id: reg.client_id, code_verifier: "w".repeat(43) });
    await expect(exchangeToken(form, MCP)).rejects.toMatchObject({ code: "invalid_grant" });
    expect(pkceOk(verifier, challenge)).toBe(true);
  });

  it("refresh tokens rotate: the old one stops working", async () => {
    const { refresh } = await oauthTokens("ada");
    const next = await exchangeToken(new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh }), MCP);
    expect(next.refresh_token).not.toBe(refresh);
    await expect(exchangeToken(new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh }), MCP)).rejects.toMatchObject({ code: "invalid_grant" });
    expect((await mcp(next.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(200);
  });

  it("an account without MCP access cannot get tokens", async () => {
    await expect(oauthTokens("eve")).rejects.toMatchObject({ code: "invalid_grant" });
  });
});
