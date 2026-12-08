/**
 * Kanby's MCP server (Model Context Protocol, Streamable HTTP transport,
 * stateless, JSON responses).
 *
 * Each request acts for one user: the one whose connection authenticated it
 * (`app/api/mcp/route.ts`). Tools call Kanby's own API routes as that user
 * (`routeCallerAs` in lib/ai/internal.ts), so rights and validation are
 * exactly those of the interface — the same tools as KanbyAI's
 * (lib/ai/tools.ts), minus the admin ones. Deletions take two calls
 * (lib/mcp/deletions.ts).
 */
import type { User } from "@prisma/client";
import pkg from "@/package.json";
import { translateApiError, type Translator } from "@/lib/i18n";
import { RouteError, type CallRoute } from "@/lib/ai/internal";
import { ToolInputError, mcpSharedTools, type TurnState } from "@/lib/ai/tools";
import {
  CODE_TTL_MS,
  DELETION_KINDS,
  DeletionError,
  addPendingDeletion,
  fingerprint,
  previewDeletion,
  takePendingDeletion,
  type DeletionKind,
  type DeletionTarget,
} from "@/lib/mcp/deletions";

/** Newest first. A client asking for another version gets the newest one. */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export type McpContext = {
  user: User;
  connectionId: string;
  call: CallRoute;
  t: Translator;
};

type Annotations = { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
type McpTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Annotations;
  run(args: Record<string, unknown>, ctx: McpContext): Promise<string>;
};

/* ---------- Tools ---------- */

const READ_ONLY = new Set(["list_boards", "get_board", "get_card", "my_tasks", "search_users", "list_notifications", "list_calendar", "date_history"]);
/** Changes that can lose information without a deletion: making a team board personal removes its members. */
const DESTRUCTIVE_UPDATES = new Set(["update_board"]);

const emptyTurn = (): TurnState => ({ actions: [], confirmations: [], reveals: [], navigate: null });

function sharedTools(): McpTool[] {
  return mcpSharedTools().map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters as Record<string, unknown>,
    annotations: READ_ONLY.has(tool.name)
      ? { readOnlyHint: true, openWorldHint: false }
      : { readOnlyHint: false, destructiveHint: DESTRUCTIVE_UPDATES.has(tool.name), idempotentHint: false, openWorldHint: false },
    run: (args, ctx) => tool.run(args, { call: ctx.call, user: ctx.user, t: ctx.t, turn: emptyTurn() }),
  }));
}

const targetSchema = {
  kind: { type: "string", enum: [...DELETION_KINDS], description: "What to delete." },
  id: { type: "string", description: "Identifier of the item (for board_member: the member's user id)." },
  boardId: { type: "string", description: "Only for board_member: the board to remove the member from." },
};

function targetOf(a: Record<string, unknown>): DeletionTarget {
  const kind = a.kind;
  if (typeof kind !== "string" || !(DELETION_KINDS as readonly string[]).includes(kind)) {
    throw new ToolInputError(`"kind" must be one of: ${DELETION_KINDS.join(", ")}.`);
  }
  if (typeof a.id !== "string" || !/^[\w-]{1,64}$/.test(a.id)) throw new ToolInputError('"id" is required.');
  const boardId = typeof a.boardId === "string" && /^[\w-]{1,64}$/.test(a.boardId) ? a.boardId : undefined;
  return { kind: kind as DeletionKind, id: a.id, ...(kind === "board_member" && boardId ? { boardId } : {}) };
}

const deletionTools: McpTool[] = [
  {
    name: "prepare_deletion",
    description:
      "Step 1 of 2 of any deletion (board, column, card, label, checklist item, comment, board member). Deletes NOTHING: it describes exactly what would be deleted, including everything deleted with it (e.g. the cards of a column), and returns a one-time confirmationCode valid 5 minutes. Show that description to the user and ask them to confirm explicitly before calling confirm_deletion.",
    inputSchema: { type: "object", properties: targetSchema, required: ["kind", "id"], additionalProperties: false },
    annotations: { title: "Prepare a deletion (deletes nothing)", readOnlyHint: true, openWorldHint: false },
    async run(a, ctx) {
      const target = targetOf(a);
      const preview = await previewDeletion(target, ctx.user);
      const code = addPendingDeletion({ userId: ctx.user.id, connectionId: ctx.connectionId }, target, preview);
      return JSON.stringify({
        ...preview.summary,
        nothingDeletedYet: true,
        confirmationCode: code,
        expiresInSeconds: CODE_TTL_MS / 1000,
        next: "Tell the user exactly what will be deleted and wait for their explicit yes. Then call confirm_deletion with the same kind, id (and boardId) and this confirmationCode. Never confirm on your own.",
      });
    },
  },
  {
    name: "confirm_deletion",
    description:
      "Step 2 of 2: permanently delete what prepare_deletion described, once the user explicitly agreed. Needs the same kind, id (and boardId) and the confirmationCode prepare_deletion returned; the code works once. Refused without it, or if what would be deleted changed in the meantime.",
    inputSchema: {
      type: "object",
      properties: { ...targetSchema, confirmationCode: { type: "string", description: "The code returned by prepare_deletion." } },
      required: ["kind", "id", "confirmationCode"],
      additionalProperties: false,
    },
    annotations: { title: "Delete (after confirmation)", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async run(a, ctx) {
      const target = targetOf(a);
      const pending = takePendingDeletion(a.confirmationCode, { userId: ctx.user.id, connectionId: ctx.connectionId }, target);
      if (!pending) {
        throw new ToolInputError(
          "Nothing was deleted: no valid confirmation for this item. Call prepare_deletion first, show the user what will be deleted, and confirm with the code it returns (valid once, 5 minutes).",
        );
      }
      // Rights are checked again now: what the user may see, then the API route itself.
      const now = await previewDeletion(target, ctx.user);
      if (fingerprint(now) !== pending.fingerprint) {
        throw new ToolInputError("Nothing was deleted: the item changed since prepare_deletion. Call prepare_deletion again and show the user the new description.");
      }
      await ctx.call(pending.request.method, pending.request.path, { query: pending.request.query, body: pending.request.body });
      return JSON.stringify({ deleted: true, ...now.summary });
    },
  },
];

let cache: McpTool[] | null = null;
export function mcpTools(): McpTool[] {
  return (cache ??= [...sharedTools(), ...deletionTools]);
}

/* ---------- JSON-RPC ---------- */

type JsonRpcId = string | number | null;
type JsonRpcMessage = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
export type JsonRpcResponse = { jsonrpc: "2.0"; id: JsonRpcId; result?: unknown; error?: { code: number; message: string } };

const rpcError = (id: JsonRpcId, code: number, message: string): JsonRpcResponse => ({ jsonrpc: "2.0", id, error: { code, message } });
const ok = (id: JsonRpcId, result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });

export const INSTRUCTIONS =
  "Kanby is a Kanban task manager. You act as the signed-in Kanby user, with exactly their rights: you only see their boards (owned or shared with them). Read with list_boards, get_board and get_card to find identifiers before changing anything. Deleting always takes two calls: prepare_deletion (deletes nothing, describes what would go) then, only after the user explicitly agreed, confirm_deletion with the code it returned.";

function isId(v: unknown): v is JsonRpcId {
  return typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) || v === null;
}

/** Answer one JSON-RPC message. Null for notifications (no answer expected). */
export async function handleMessage(msg: JsonRpcMessage, ctx: McpContext): Promise<JsonRpcResponse | null> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(isId(msg?.id) ? msg.id : null, -32600, "Invalid Request");
  }
  const isNotification = !("id" in msg);
  if (isNotification) return null; // notifications/initialized, notifications/cancelled…
  const id = isId(msg.id) ? msg.id : null;
  const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;

  switch (msg.method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      return ok(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "kanby", title: "Kanby", version: pkg.version },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok(id, {});
    case "tools/list":
      return ok(id, {
        tools: mcpTools().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })),
      });
    case "tools/call": {
      const tool = mcpTools().find((t) => t.name === params.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(params.name)}`);
      const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? (params.arguments as Record<string, unknown>) : {};
      return ok(id, await runTool(tool, args, ctx));
    }
    case "resources/list":
      return ok(id, { resources: [] });
    case "prompts/list":
      return ok(id, { prompts: [] });
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

async function runTool(tool: McpTool, args: Record<string, unknown>, ctx: McpContext) {
  const fail = (text: string) => ({ content: [{ type: "text", text }], isError: true });
  try {
    const text = await tool.run(args, ctx);
    return { content: [{ type: "text", text }], isError: false };
  } catch (e) {
    if (e instanceof ToolInputError || e instanceof DeletionError) return fail(e.message);
    if (e instanceof RouteError) return fail(`Error ${e.status}: ${translateApiError(e.message, ctx.t)}`);
    // Never log arguments: they may hold the user's content.
    console.error(`[mcp] tool ${tool.name} failed:`, e instanceof Error ? e.name : "error");
    return fail("Unexpected error.");
  }
}

/** A request body: one message or a batch (older protocol versions). */
export async function handleBody(body: unknown, ctx: McpContext): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (Array.isArray(body)) {
    if (body.length === 0) return rpcError(null, -32600, "Invalid Request");
    const out: JsonRpcResponse[] = [];
    for (const m of body.slice(0, 50)) {
      const r = await handleMessage(m, ctx);
      if (r) out.push(r);
    }
    return out.length ? out : null;
  }
  return handleMessage(body as JsonRpcMessage, ctx);
}
