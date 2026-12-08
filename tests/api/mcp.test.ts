/**
 * MCP server against a live Kanby and its database (see helpers.ts):
 * per-account switch, isolation between users, two-step deletions, and the
 * whole OAuth flow a claude.ai connector goes through.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { BASE, api, createBoard, createCard, createUser, fakeIp, prisma, type TestUser } from "./helpers";

const ip = fakeIp();
let admin: TestUser;
let ada: TestUser;
let bob: TestUser;
let adaBoard: { board: any; columns: any[] };

async function setMcp(user: TestUser, on: boolean) {
  const r = await api("/api/admin/users", { method: "PATCH", as: admin, body: { userId: user.id, mcpAccess: on } });
  expect(r.status).toBe(200);
  expect(r.json.user.mcpAccess).toBe(on);
}

async function personalToken(user: TestUser) {
  const r = await api("/api/me/mcp", { as: user, body: { label: "Claude Code" }, headers: { "x-forwarded-for": ip } });
  expect(r.status).toBe(201);
  return r.json as { raw: string; connection: { id: string } };
}

async function mcp(token: string, method: string, params?: unknown) {
  const res = await fetch(`${BASE}/api/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "x-forwarded-for": ip },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
}
const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await mcp(token, "tools/call", { name, arguments: args });
  return { status: r.status, isError: r.json?.result?.isError as boolean, text: r.json?.result?.content?.[0]?.text as string };
};

beforeAll(async () => {
  admin = await createUser({ role: "ADMIN" });
  ada = await createUser({ name: "Ada" });
  bob = await createUser({ name: "Bob" });
  adaBoard = await createBoard(ada, "PERSONAL", "Ada's secrets");
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: { in: [admin.id, ada.id, bob.id] } } });
  await prisma.$disconnect();
});

describe("per-account switch", () => {
  it("is off by default: no token, and the profile says so", async () => {
    const me = await api("/api/me/mcp", { as: ada });
    expect(me.status).toBe(200);
    expect(me.json.enabled).toBe(false);
    expect(me.json.url).toMatch(/\/api\/mcp$/);
    const r = await api("/api/me/mcp", { as: ada, body: { label: "x" } });
    expect(r.status).toBe(403);
  });

  it("only an administrator can switch it", async () => {
    const r = await api("/api/admin/users", { method: "PATCH", as: ada, body: { userId: ada.id, mcpAccess: true } });
    expect(r.status).toBe(403);
  });

  it("switched on, the token works; cut off, the same token is refused at once", async () => {
    await setMcp(ada, true);
    const { raw } = await personalToken(ada);
    expect(await prisma.mcpConnection.count({ where: { accessTokenHash: raw } })).toBe(0); // never stored in clear
    expect((await mcp(raw, "tools/list")).status).toBe(200);

    await setMcp(ada, false);
    expect((await mcp(raw, "tools/list")).status).toBe(403);
    await setMcp(ada, true);
    expect((await mcp(raw, "tools/list")).status).toBe(200);
  });

  it("the user revokes a connection from their profile", async () => {
    const { raw, connection } = await personalToken(ada);
    const list = await api("/api/me/mcp", { as: ada });
    expect(list.json.connections.map((c: any) => c.id)).toContain(connection.id);
    expect((await api(`/api/me/mcp/${connection.id}`, { method: "DELETE", as: bob })).status).toBe(404);
    expect((await api(`/api/me/mcp/${connection.id}`, { method: "DELETE", as: ada })).status).toBe(200);
    expect((await mcp(raw, "tools/list")).status).toBe(401);
  });
});

describe("isolation", () => {
  it("a user never sees another user's boards", async () => {
    await setMcp(bob, true);
    const { raw } = await personalToken(bob);
    const list = JSON.parse((await tool(raw, "list_boards")).text);
    expect([...list.owned, ...list.memberOf].map((b: any) => b.id)).not.toContain(adaBoard.board.id);

    const read = await tool(raw, "get_board", { boardId: adaBoard.board.id });
    expect(read.isError).toBe(true);
    expect(read.text).toMatch(/^Error 403/);

    const write = await tool(raw, "create_card", { columnId: adaBoard.columns[0].id, title: "intrusion" });
    expect(write.isError).toBe(true);
    expect(await prisma.card.count({ where: { boardId: adaBoard.board.id, title: "intrusion" } })).toBe(0);
  });
});

describe("deletions", () => {
  it("are refused without the preparation step, then done with it", async () => {
    await setMcp(ada, true);
    const { raw } = await personalToken(ada);
    const card = await createCard(ada, adaBoard.columns[0].id, "À supprimer");

    const direct = await tool(raw, "confirm_deletion", { kind: "card", id: card.id, confirmationCode: "del_guessed_guessed_" });
    expect(direct.isError).toBe(true);
    expect(await prisma.card.count({ where: { id: card.id } })).toBe(1);

    const prep = await tool(raw, "prepare_deletion", { kind: "card", id: card.id });
    expect(prep.isError).toBe(false);
    const p = JSON.parse(prep.text);
    expect(p.deletes.title).toBe("À supprimer");
    expect(await prisma.card.count({ where: { id: card.id } })).toBe(1);

    const done = await tool(raw, "confirm_deletion", { kind: "card", id: card.id, confirmationCode: p.confirmationCode });
    expect(done.isError).toBe(false);
    expect(await prisma.card.count({ where: { id: card.id } })).toBe(0);
  });
});

describe("OAuth flow of a claude.ai connector", () => {
  const redirectUri = "https://claude.ai/api/mcp/auth_callback";
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");

  it("discovery: 401 pointer, protected resource and authorization server metadata", async () => {
    const res = await fetch(`${BASE}/api/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    const pointer = /resource_metadata="([^"]+)"/.exec(res.headers.get("www-authenticate") || "")?.[1];
    expect(pointer).toMatch(/\/\.well-known\/oauth-protected-resource\/api\/mcp$/);
    const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/api/mcp`)).json();
    expect(prm.resource).toMatch(/\/api\/mcp$/);
    const as = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
    expect(as).toMatchObject({ code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
    expect(as.registration_endpoint).toMatch(/\/api\/oauth\/register$/);
  });

  it("register → sign in → allow → code → tokens → MCP", async () => {
    await setMcp(ada, true);
    const reg = await api("/api/oauth/register", { body: { client_name: "Claude", redirect_uris: [redirectUri] }, headers: { "x-forwarded-for": ip } });
    expect(reg.status).toBe(201);
    const clientId = reg.json.client_id;
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state: "xyz" });

    // Not signed in: sent to the login page, then back here.
    const anon = await api(`/oauth/authorize?${q}`);
    expect(anon.status).toBe(307);
    expect(anon.headers.get("location")).toContain("/login?next=");

    const page = await api(`/oauth/authorize?${q}`, { as: ada });
    expect(page.status).toBe(200);
    expect(page.json).toContain("Claude");

    const decide = async (user: TestUser, decision: string) =>
      fetch(`${BASE}/api/oauth/authorize`, {
        method: "POST",
        headers: { cookie: user.cookie, "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": ip },
        body: new URLSearchParams({ ...Object.fromEntries(q), decision }),
        redirect: "manual",
      });

    const denied = new URL((await decide(ada, "deny")).headers.get("location")!);
    expect(denied.searchParams.get("error")).toBe("access_denied");

    const res = await decide(ada, "allow");
    expect(res.status).toBe(303);
    const back = new URL(res.headers.get("location")!);
    expect(`${back.origin}${back.pathname}`).toBe(redirectUri);
    expect(back.searchParams.get("state")).toBe("xyz");
    const code = back.searchParams.get("code")!;

    const token = async (form: Record<string, string>) => {
      const r = await fetch(`${BASE}/api/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": ip }, body: new URLSearchParams(form) });
      return { status: r.status, json: await r.json() };
    };
    const bad = await token({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri, code_verifier: crypto.randomBytes(32).toString("base64url") });
    expect(bad.json.error).toBe("invalid_grant"); // and the code is now spent

    // A fresh code, the right verifier.
    const code2 = new URL((await decide(ada, "allow")).headers.get("location")!).searchParams.get("code")!;
    const ok = await token({ grant_type: "authorization_code", code: code2, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    expect((await tool(ok.json.access_token, "get_board", { boardId: adaBoard.board.id })).isError).toBe(false);

    const refreshed = await token({ grant_type: "refresh_token", refresh_token: ok.json.refresh_token });
    expect(refreshed.status).toBe(200);
    expect((await token({ grant_type: "refresh_token", refresh_token: ok.json.refresh_token })).json.error).toBe("invalid_grant");

    // Cut off by the admin: the access token and the refresh token stop.
    await setMcp(ada, false);
    expect((await mcp(refreshed.json.access_token, "tools/list")).status).toBe(403);
    expect((await token({ grant_type: "refresh_token", refresh_token: refreshed.json.refresh_token })).json.error).toBe("invalid_grant");
    await setMcp(ada, true);
  });

  it("an account without MCP access cannot allow a client", async () => {
    await setMcp(bob, false);
    const reg = await api("/api/oauth/register", { body: { redirect_uris: [redirectUri] }, headers: { "x-forwarded-for": ip } });
    const q = new URLSearchParams({ response_type: "code", client_id: reg.json.client_id, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256" });
    const res = await fetch(`${BASE}/api/oauth/authorize`, {
      method: "POST",
      headers: { cookie: bob.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...Object.fromEntries(q), decision: "allow" }),
      redirect: "manual",
    });
    expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
  });
});
