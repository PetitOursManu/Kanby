/**
 * Kanby's AI agent, without a database or a real provider: Prisma is a small
 * in-memory fake, the API routes are replaced by a recording fake
 * (`routeCaller`), and the providers by scripted models — except in the
 * "OpenAI-compatible" block, where `fetch` is stubbed to check the real wire format.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { User } from "@prisma/client";

type Row = Record<string, any>;

const { db, fakePrisma, routes, script } = vi.hoisted(() => {
  const db = { ai: null as Row | null, boards: [] as Row[], cards: [] as Row[], columns: [] as Row[] };
  const fakePrisma = {
    aiSettings: {
      findUnique: async () => db.ai,
      upsert: async ({ create, update }: Row) => {
        db.ai = db.ai ? { ...db.ai, ...update } : { ...create };
      },
    },
    board: {
      findFirst: async ({ where }: Row) => db.boards.find((b) => b.id === where.id) ?? null,
      findUnique: async ({ where }: Row) => {
        const b = db.boards.find((x) => x.id === where.id);
        return b ? { ...b, _count: { cards: db.cards.filter((c) => c.boardId === b.id).length } } : null;
      },
    },
    card: {
      findFirst: async ({ where }: Row) => db.cards.find((c) => c.id === where.id && c.boardId === where.boardId) ?? null,
      findUnique: async ({ where }: Row) => db.cards.find((c) => c.id === where.id) ?? null,
    },
    column: { findUnique: async ({ where }: Row) => db.columns.find((c) => c.id === where.id) ?? null },
  };
  /** Calls the tools made to Kanby's API routes, and the answers to give. */
  const routes = { calls: [] as { method: string; path: string; body?: unknown; query?: unknown; cookie: string | null }[], answers: {} as Record<string, unknown> };
  /** Scripted models: `turns[model]` is the list of answers, `fail[model]` throws. */
  const script = { turns: {} as Record<string, any[]>, fail: {} as Record<string, boolean>, seen: [] as { model: string; tools: string[]; system: any }[] };
  return { db, fakePrisma, routes, script };
});

vi.mock("@/lib/prisma", () => ({ prisma: fakePrisma }));

vi.mock("@/lib/ai/internal", () => {
  class RouteError extends Error {
    constructor(
      public status: number,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    RouteError,
    routeCaller: (req: NextRequest) => async (method: string, path: string, opts: Row = {}) => {
      routes.calls.push({ method, path, body: opts.body, query: opts.query, cookie: req.headers.get("cookie") });
      const answer = routes.answers[`${method} ${path}`];
      if (answer instanceof Error) throw new RouteError(403, answer.message);
      return answer ?? { ok: true };
    },
  };
});

vi.mock("@/lib/ai/providers", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/ai/providers")>();
  return {
    ...real,
    openSession: (cfg: Row, system: unknown, tools: { name: string }[]) => ({
      async turn() {
        script.seen.push({ model: cfg.model, tools: tools.map((t) => t.name), system });
        if (script.fail[cfg.model]) throw new real.AiError(424, "ai.error.rateLimited", { provider: "Anthropic", detail: "busy" });
        const next = script.turns[cfg.model]?.shift();
        if (!next) throw new Error(`no scripted turn for ${cfg.model}`);
        return { text: "", calls: [], stop: "end", raw: { provider: cfg.provider, model: cfg.model, content: [] }, ...next };
      },
    }),
  };
});

import { canUseAgent, defaultAiSettings, getAiSettings, isAiReady, modelChain, publicAiSettings, saveAiSettings } from "@/lib/ai/settings";
import { chat, cleanContext, cleanMessages, confirmAction } from "@/lib/ai/agent";

const user = (o: Partial<User> = {}): User =>
  ({ id: "u1", email: "ada@example.com", displayName: "Ada", globalRole: "USER", active: true, aiAccess: true, locale: "fr", ...o }) as User;

const req = (cookie = "kanby_session=abc") => new NextRequest("https://kanby.example.com/api/ai/chat", { method: "POST", headers: { cookie } });

const ready = (o: Row = {}) => ({
  id: 1,
  ...defaultAiSettings(),
  keys: { anthropic: "sk-ant-saved" },
  models: { anthropic: "claude-opus-5-5" },
  ...o,
});

beforeEach(() => {
  db.ai = null;
  db.boards = [{ id: "b1", name: "Roadmap", ownerId: "u1" }];
  db.cards = [
    {
      id: "c1",
      title: "Write the README",
      boardId: "b1",
      description: "Explain **install** and the API.",
      dueDate: new Date("2026-12-12T00:00:00Z"),
      priority: 3,
      completedAt: null,
      column: { name: "En cours", kind: "IN_PROGRESS" },
      assignee: { displayName: "Léa" },
      labels: [{ label: { name: "Docs" } }],
      checklist: [{ text: "Install", done: true }, { text: "API", done: false }],
      comments: [{ text: "Plus court", createdAt: new Date("2026-12-09T10:00:00Z"), author: { displayName: "Marc" } }],
      _count: { comments: 1 },
    },
  ];
  db.columns = [{ id: "col-done", name: "Done", boardId: "b1" }];
  routes.calls = [];
  routes.answers = {};
  script.turns = {};
  script.fail = {};
  script.seen = [];
  for (const k of ["ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY", "MISTRAL_API_KEY", "OLLAMA_API_KEY", "OLLAMA_BASE_URL"]) delete process.env[k];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/* ---------------------------------------------------------------- */

describe("settings and access", () => {
  it("who may use the agent", () => {
    const s = defaultAiSettings();
    expect(canUseAgent(user({ aiAccess: false }), s)).toBe(false); // "selected" by default, nobody ticked
    expect(canUseAgent(user({ aiAccess: true }), s)).toBe(true);
    expect(canUseAgent(user({ aiAccess: false }), { ...s, access: "all" })).toBe(true);
    expect(canUseAgent(user({ aiAccess: true }), { ...s, access: "none" })).toBe(false);
    expect(canUseAgent(user({ aiAccess: true, active: false }), { ...s, access: "all" })).toBe(false);
    expect(canUseAgent(user({ aiAccess: true }), { ...s, enabled: false })).toBe(false);
    // Administrators follow the same rule.
    expect(canUseAgent(user({ globalRole: "ADMIN", aiAccess: false }), s)).toBe(false);
  });

  it("is ready with a key and a model; Ollama needs no key", () => {
    expect(isAiReady(defaultAiSettings())).toBe(false);
    expect(isAiReady({ ...defaultAiSettings(), keys: { ...defaultAiSettings().keys, anthropic: "k" } })).toBe(true);
    expect(isAiReady({ ...defaultAiSettings(), provider: "ollama", models: { ...defaultAiSettings().models, ollama: "qwen3" } })).toBe(true);
    process.env.ANTHROPIC_API_KEY = "from-env";
    expect(isAiReady(defaultAiSettings())).toBe(true);
  });

  it("never shows a key to the browser, and says where it comes from", async () => {
    db.ai = ready();
    process.env.OPENAI_API_KEY = "sk-env-openai";
    const view = publicAiSettings(await getAiSettings());
    const text = JSON.stringify(view);
    expect(text).not.toContain("sk-ant-saved");
    expect(text).not.toContain("sk-env-openai");
    expect(view.keys.anthropic).toEqual({ set: true, source: "settings", variable: "ANTHROPIC_API_KEY" });
    expect(view.keys.openai).toEqual({ set: true, source: "env", variable: "OPENAI_API_KEY" });
    expect(view.keys.mistral.set).toBe(false);
  });

  it("saves and validates; an absent key is kept, null removes it", async () => {
    db.ai = ready();
    expect((await saveAiSettings({ access: "friends" })).ok).toBe(false);
    expect((await saveAiSettings({ models: { openai: "bad model name" } })).ok).toBe(false);
    expect((await saveAiSettings({ keys: { openai: "has space" } })).ok).toBe(false);
    expect((await saveAiSettings({ ollamaUrl: "ftp://x" })).ok).toBe(false);

    const r = await saveAiSettings({ provider: "openai", models: { openai: "gpt-x" }, keys: { openai: "sk-o" } });
    expect(r.ok).toBe(true);
    expect(db.ai!.keys).toMatchObject({ anthropic: "sk-ant-saved", openai: "sk-o" });
    await saveAiSettings({ keys: { anthropic: null } });
    expect(db.ai!.keys.anthropic).toBe("");
  });

  it("model chain: the fallback only when complete and different", () => {
    const s = { ...defaultAiSettings(), keys: { ...defaultAiSettings().keys, anthropic: "k" } };
    expect(modelChain(s).map((c) => c.model)).toEqual(["claude-opus-5-5"]);
    expect(modelChain({ ...s, fallbackProvider: "anthropic", fallbackModel: "claude-opus-5-5" })).toHaveLength(1);
    // OpenRouter without a key: no fallback.
    expect(modelChain({ ...s, fallbackProvider: "openrouter", fallbackModel: "x/y" })).toHaveLength(1);
    const chain = modelChain({ ...s, fallbackProvider: "ollama", fallbackModel: "qwen3", ollamaUrl: "http://gpu:11434" });
    expect(chain.map((c) => [c.provider, c.model, c.baseUrl])).toEqual([
      ["anthropic", "claude-opus-5-5", ""],
      ["ollama", "qwen3", "http://gpu:11434/v1"],
    ]);
  });
});

/* ---------------------------------------------------------------- */

describe("input cleaning", () => {
  it("keeps the last messages, starting with the user and ending with them", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` }));
    many.push({ role: "user", content: "last" });
    const out = cleanMessages(many);
    expect(out.length).toBeLessThanOrEqual(30);
    expect(out[0].role).toBe("user");
    expect(out.at(-1)).toEqual({ role: "user", content: "last" });
    expect(() => cleanMessages([{ role: "assistant", content: "hi" }])).toThrow();
    expect(() => cleanMessages("nope")).toThrow();
  });

  it("drops malformed context", () => {
    expect(cleanContext({ path: "/boards/b1", boardId: "b1", cardId: "c1" })).toEqual({ path: "/boards/b1", boardId: "b1", cardId: "c1" });
    expect(cleanContext({ path: "javascript:alert(1)", boardId: "../x", cardId: 3 })).toEqual({ path: undefined, boardId: undefined, cardId: undefined });
  });
});

/* ---------------------------------------------------------------- */

describe("chat", () => {
  const ask = (text: string, u = user(), context: unknown = {}) => chat({ req: req(), user: u, locale: "fr", messages: [{ role: "user", content: text }], context });

  it("refuses people without access, and an agent that is not configured", async () => {
    db.ai = ready();
    await expect(ask("hello", user({ aiAccess: false }))).rejects.toMatchObject({ status: 403, key: "ai.error.noAccess" });
    db.ai = ready({ keys: {} });
    await expect(ask("hello")).rejects.toMatchObject({ key: "ai.error.notConfigured" });
  });

  it("runs tools through the API as the user, then answers", async () => {
    db.ai = ready();
    routes.answers["POST /api/boards"] = { board: { id: "b2", name: "Courses", type: "PERSONAL", columns: [{ id: "k1", name: "À faire", kind: "TODO" }] } };
    script.turns["claude-opus-5-5"] = [
      { calls: [{ id: "t1", name: "create_board", args: { name: "Courses" } }] },
      { text: "Le tableau **Courses** est prêt." },
    ];
    const r = await ask("Crée un tableau Courses");
    expect(r.reply).toBe("Le tableau **Courses** est prêt.");
    expect(r.actions).toEqual(["Tableau « Courses » créé"]);
    expect(r.changed).toBe(true);
    expect(routes.calls).toEqual([{ method: "POST", path: "/api/boards", body: { name: "Courses", type: "PERSONAL" }, query: undefined, cookie: "kanby_session=abc" }]);
  });

  it("gives the model the open board and card, and today's date", async () => {
    db.ai = ready();
    script.turns["claude-opus-5-5"] = [{ text: "ok" }];
    await ask("résume", user(), { path: "/boards/b1", boardId: "b1", cardId: "c1" });
    const dyn = script.seen[0].system.dynamic as string;
    expect(dyn).toMatch(/^Today is \w+ \d{4}-\d{2}-\d{2}\./);
    expect(dyn).toContain('board "Roadmap" open (boardId b1)');
    expect(dyn).toContain('card "Write the README"');
    // The open card's content is in the prompt, so the agent can answer without asking which task.
    const open = JSON.parse(/<open_card>(.*)<\/open_card>/s.exec(dyn)![1]);
    expect(open).toMatchObject({
      id: "c1",
      column: "En cours (IN_PROGRESS)",
      due: "2026-12-12",
      priority: 3,
      assignee: "Léa",
      labels: ["Docs"],
      description: "Explain **install** and the API.",
      checklist: ["[x] Install", "[ ] API"],
      comments: [{ author: "Marc", at: "2026-12-09", text: "Plus court" }],
    });
    expect(open.olderComments).toBeUndefined();
    expect(script.seen[0].system.stable).toContain("reply in French");
  });

  it("route errors go back to the model, which explains them", async () => {
    db.ai = ready();
    routes.answers["DELETE /api/columns/col-done"] = new Error("never called");
    routes.answers["PATCH /api/boards/b1"] = new Error("Seul le propriétaire peut effectuer cette action");
    script.turns["claude-opus-5-5"] = [
      { calls: [{ id: "t1", name: "update_board", args: { boardId: "b1", name: "X" } }] },
      { text: "Seul le propriétaire peut renommer ce tableau." },
    ];
    const r = await ask("renomme");
    expect(r.reply).toMatch(/propriétaire/);
    expect(r.changed).toBe(false);
  });

  it("deletions wait for the user's confirmation, and only theirs", async () => {
    db.ai = ready();
    script.turns["claude-opus-5-5"] = [{ calls: [{ id: "t1", name: "delete_card", args: { cardId: "c1" } }] }, { text: "Confirmez la suppression." }];
    const r = await ask("supprime la carte README");
    expect(routes.calls).toEqual([]); // nothing deleted yet
    expect(r.confirmations).toHaveLength(1);
    expect(r.confirmations[0]).toMatchObject({ title: "Supprimer cette carte ?", detail: "« Write the README »" });

    const id = r.confirmations[0].id;
    // Someone else can't confirm it.
    await expect(confirmAction({ req: req("kanby_session=eve"), user: user({ id: "eve" }), locale: "fr", id, accept: true })).rejects.toMatchObject({ status: 410 });
    const done = await confirmAction({ req: req(), user: user(), locale: "fr", id, accept: true });
    expect(done).toEqual({ done: true, message: "Carte « Write the README » supprimée." });
    expect(routes.calls).toEqual([{ method: "DELETE", path: "/api/cards/c1", body: undefined, query: undefined, cookie: "kanby_session=abc" }]);
    // Only once.
    await expect(confirmAction({ req: req(), user: user(), locale: "fr", id, accept: true })).rejects.toMatchObject({ status: 410 });
  });

  it("without the delete permission, deletion tools don't exist", async () => {
    db.ai = ready({ allowDelete: false });
    script.turns["claude-opus-5-5"] = [{ calls: [{ id: "t1", name: "delete_card", args: { cardId: "c1" } }] }, { text: "Je ne peux pas supprimer." }];
    const r = await ask("supprime");
    expect(script.seen[0].tools).not.toContain("delete_card");
    expect(r.confirmations).toEqual([]);
    expect(script.seen[0].system.stable).toContain("You cannot delete anything");
  });

  it("admin tools only for administrators, when allowed", async () => {
    db.ai = ready();
    script.turns["claude-opus-5-5"] = [{ text: "a" }, { text: "b" }];
    await ask("x", user());
    await ask("x", user({ globalRole: "ADMIN" }));
    expect(script.seen[0].tools.some((t) => t.startsWith("admin_"))).toBe(false);
    expect(script.seen[1].tools).toContain("admin_create_user");

    db.ai = ready({ allowAdmin: false });
    script.turns["claude-opus-5-5"] = [{ text: "c" }];
    await ask("x", user({ globalRole: "ADMIN" }));
    expect(script.seen[2].tools.some((t) => t.startsWith("admin_"))).toBe(false);
  });

  it("temporary passwords are shown to the user, never sent back to the model", async () => {
    db.ai = ready();
    routes.answers["POST /api/admin/users"] = { user: { id: "u9", email: "lea@example.com", displayName: "Léa" } };
    script.turns["claude-opus-5-5"] = [{ calls: [{ id: "t1", name: "admin_create_user", args: { email: "lea@example.com", displayName: "Léa" } }] }, { text: "Compte créé." }];
    const r = await ask("crée un compte pour Léa", user({ globalRole: "ADMIN" }));
    const sent = (routes.calls[0].body as Row).password as string;
    expect(sent).toMatch(/^[\w-]{16}$/);
    expect(r.reveals).toEqual([{ label: "Mot de passe temporaire de lea@example.com", value: sent }]);
  });

  it("switches to the fallback model when the main one fails", async () => {
    db.ai = ready({ fallbackProvider: "anthropic", fallbackModel: "claude-haiku-5-5" });
    script.fail["claude-opus-5-5"] = true;
    script.turns["claude-haiku-5-5"] = [{ text: "Réponse de secours." }];
    const r = await ask("bonjour");
    expect(r.fallback).toEqual({ model: "claude-haiku-5-5", main: "claude-opus-5-5" });
    expect(r.reply).toMatch(/^Réponse de secours\.\n\n\(Réponse du modèle de secours claude-haiku-5-5/);
  });

  it("reports a provider error in the user's language", async () => {
    db.ai = ready();
    script.fail["claude-opus-5-5"] = true;
    await expect(ask("bonjour")).rejects.toMatchObject({ status: 424, key: "ai.error.rateLimited" });
  });

  it("unknown tools and unreadable arguments are errors for the model, not crashes", async () => {
    db.ai = ready();
    script.turns["claude-opus-5-5"] = [
      { calls: [{ id: "t1", name: "drop_database", args: {} }, { id: "t2", name: "get_board", args: null }] },
      { text: "Désolé." },
    ];
    const r = await ask("x");
    expect(r.reply).toBe("Désolé.");
    expect(routes.calls).toEqual([]);
  });

  it("calendar and importance: transfers yesterday's leftovers, creates an urgent card", async () => {
    db.ai = ready();
    routes.answers["POST /api/boards/d1/transfer"] = { board: { id: "d2", name: "Roadmap — Mardi" }, moved: ["c1", "c2"] };
    routes.answers["POST /api/cards"] = { card: { id: "c3", title: "Appeler Léa" } };
    script.turns["claude-opus-5-5"] = [
      {
        calls: [
          { id: "t1", name: "transfer_board_tasks", args: { boardId: "d1", date: "2026-12-01" } },
          { id: "t2", name: "create_card", args: { columnId: "k1", title: "Appeler Léa", priority: 4 } },
        ],
      },
      { text: "C'est fait." },
    ];
    const r = await ask("reporte les tâches d'hier à aujourd'hui et ajoute un appel urgent à Léa");
    expect(script.seen[0].tools).toEqual(expect.arrayContaining(["list_calendar", "open_calendar_board", "transfer_card", "move_calendar_board", "date_history"]));
    expect(routes.calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ["POST", "/api/boards/d1/transfer", { date: "2026-12-01" }],
      ["POST", "/api/cards", { columnId: "k1", title: "Appeler Léa", priority: 4 }],
    ]);
    expect(r.actions).toEqual(["2 tâches transférées vers « Roadmap — Mardi »", "Carte « Appeler Léa » créée"]);
  });

  it("open_page only accepts Kanby's own pages", async () => {
    db.ai = ready();
    script.turns["claude-opus-5-5"] = [
      { calls: [{ id: "t1", name: "open_page", args: { path: "https://evil.example" } }, { id: "t2", name: "open_page", args: { path: "/boards/b1?card=c1" } }] },
      { text: "Voilà." },
    ];
    const r = await ask("ouvre la carte");
    expect(r.navigate).toBe("/boards/b1?card=c1");
  });
});

/* ---------------------------------------------------------------- */

describe("OpenAI-compatible providers (wire format)", () => {
  it("Mistral: tool call ids of 9 letters/digits, results matched, max_tokens", async () => {
    const { openSession } = await vi.importActual<typeof import("@/lib/ai/providers")>("@/lib/ai/providers");
    const bodies: Row[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(url).toBe("https://api.mistral.ai/v1/chat/completions");
      expect((init.headers as Row).Authorization).toBe("Bearer mk");
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] }), { status: 200 });
    });
    const s = openSession({ provider: "mistral", model: "mistral-large-latest", key: "mk", baseUrl: "https://api.mistral.ai/v1", effort: "medium" }, { stable: "S", dynamic: "D" }, [
      { name: "list_boards", description: "d", parameters: { type: "object", properties: {} } },
    ]);
    const r = await s.turn([
      { kind: "message", role: "user", content: "hi" },
      // A turn made by Claude (fallback switch): its ids must be rewritten for Mistral.
      { kind: "turn", text: "", calls: [{ id: "toolu_01ABCdef", name: "list_boards", args: {} }] },
      { kind: "results", results: [{ id: "toolu_01ABCdef", text: "[]" }] },
    ]);
    expect(r.text).toBe("ok");
    const b = bodies[0];
    expect(b.max_tokens).toBe(8000);
    expect(b.messages[0]).toEqual({ role: "system", content: "S\n\nD" });
    const callIdSent = b.messages[2].tool_calls[0].id;
    expect(callIdSent).toMatch(/^[a-zA-Z0-9]{9}$/);
    expect(b.messages[3]).toEqual({ role: "tool", tool_call_id: callIdSent, content: "[]" });
    expect(b.tools[0]).toEqual({ type: "function", function: { name: "list_boards", description: "d", parameters: { type: "object", properties: {} } } });
  });

  it("OpenAI uses max_completion_tokens; tool calls are parsed; bad JSON is flagged", async () => {
    const { openSession } = await vi.importActual<typeof import("@/lib/ai/providers")>("@/lib/ai/providers");
    let body: Row = {};
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { id: "call_1", type: "function", function: { name: "get_board", arguments: '{"boardId":"b1"}' } },
                  { id: "call_2", type: "function", function: { name: "get_board", arguments: "{oops" } },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    });
    const r = await openSession({ provider: "openai", model: "gpt-x", key: "k", baseUrl: "https://api.openai.com/v1", effort: "medium" }, { stable: "S", dynamic: "" }, []).turn([
      { kind: "message", role: "user", content: "hi" },
    ]);
    expect(body.max_completion_tokens).toBe(16000);
    expect(body.max_tokens).toBeUndefined();
    expect(r.calls).toEqual([
      { id: "call_1", name: "get_board", args: { boardId: "b1" } },
      { id: "call_2", name: "get_board", args: null },
    ]);
  });

  it("maps HTTP errors to messages: 401 key refused, 429 rate limit, Ollama unreachable", async () => {
    const { openSession } = await vi.importActual<typeof import("@/lib/ai/providers")>("@/lib/ai/providers");
    const cfg = { provider: "openrouter" as const, model: "m", key: "k", baseUrl: "https://openrouter.ai/api/v1", effort: "medium" as const };
    const run = (c = cfg) => openSession(c, { stable: "S", dynamic: "" }, []).turn([{ kind: "message", role: "user", content: "hi" }]);

    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: "No auth" } }), { status: 401 }));
    await expect(run()).rejects.toMatchObject({ key: "ai.error.keyRefused", vars: { provider: "OpenRouter" } });

    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: "Rate limit", metadata: { raw: "free-models-per-day" } } }), { status: 429 }));
    await expect(run()).rejects.toMatchObject({ key: "ai.error.rateLimited", vars: { detail: "Rate limit – free-models-per-day" } });

    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    await expect(run({ ...cfg, provider: "ollama" as never, baseUrl: "http://gpu:11434/v1", key: "" })).rejects.toMatchObject({ key: "ai.error.ollamaUnreachable", vars: { url: "http://gpu:11434/v1" } });
  });

  it("Claude turns replay their own blocks on the same model, and are rebuilt for another one", async () => {
    const { toAnthropic } = await vi.importActual<typeof import("@/lib/ai/providers")>("@/lib/ai/providers");
    const raw = [{ type: "thinking", thinking: "", signature: "sig" }, { type: "tool_use", id: "toolu_1", name: "list_boards", input: {} }];
    const thread = [
      { kind: "message" as const, role: "user" as const, content: "hi" },
      { kind: "turn" as const, text: "", calls: [{ id: "toolu_1", name: "list_boards", args: {} }], raw: { provider: "anthropic" as const, model: "claude-opus-5-5", content: raw as never } },
      { kind: "results" as const, results: [{ id: "toolu_1", text: "[]", error: true }] },
    ];
    const same = toAnthropic(thread, { provider: "anthropic", model: "claude-opus-5-5", key: "", baseUrl: "", effort: "medium" });
    expect(same[1].content).toBe(raw);
    expect(same[2].content).toEqual([{ type: "tool_result", tool_use_id: "toolu_1", content: "[]", is_error: true }]);
    const other = toAnthropic(thread, { provider: "anthropic", model: "claude-haiku-5-5", key: "", baseUrl: "", effort: "medium" });
    expect(other[1].content).toEqual([{ type: "tool_use", id: "toolu_1", name: "list_boards", input: {} }]);
  });
});
