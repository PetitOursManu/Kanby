/**
 * The agent's tools. Each one calls Kanby's API routes as the user
 * (`lib/ai/internal.ts`), so rights and validation are those of the interface.
 *
 * - Deletions never run directly: they prepare a request that waits for the
 *   user's "Confirm" click (`lib/ai/confirmations.ts`).
 * - Admin tools exist only for administrators, when the admin allows them.
 * - Temporary passwords are shown to the user in the chat window and never
 *   sent back to the model.
 */
import crypto from "node:crypto";
import type { User } from "@prisma/client";
import type { Translator } from "@/lib/i18n";
import { prisma } from "@/lib/prisma";
import { LABEL_COLORS } from "@/lib/constants";
import { buildWidgetSummary } from "@/lib/widget-summary";
import type { CallRoute, RouteError } from "@/lib/ai/internal";
import { addPending, type PendingRequest } from "@/lib/ai/confirmations";
import type { ToolSpec } from "@/lib/ai/providers";
import type { AiSettingsData } from "@/lib/ai/settings";

/* ---------- What a turn collects for the chat window ---------- */

export type Confirmation = { id: string; title: string; detail: string };
export type Reveal = { label: string; value: string };
export type TurnState = {
  /** What was done, in the user's language. */
  actions: string[];
  confirmations: Confirmation[];
  reveals: Reveal[];
  /** Page to open (`/boards/…`), set by open_page. */
  navigate: string | null;
};

export type ToolContext = {
  call: CallRoute;
  user: User;
  t: Translator;
  turn: TurnState;
};

type Args = Record<string, unknown>;
type ToolDef = ToolSpec & {
  run(args: Args, ctx: ToolContext): Promise<string>;
  /** Only for administrators (and when the admin allows admin tools). */
  admin?: boolean;
  /** Prepares a deletion (only when the admin allows deletions). */
  deletes?: boolean;
};

/** A tool input problem, reported to the model so it can correct itself. */
export class ToolInputError extends Error {}

/* ---------- Schema helpers ---------- */

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const id = (what: string) => ({ type: "string", description: `Identifier of the ${what} (from another tool's result).` });
const COLOR_KEYS = LABEL_COLORS.map((c) => c.key);
const color = { type: "string", enum: COLOR_KEYS, description: "Color name." };
const FORMAT_HINT = "Plain text. It may use **bold**, *italic* and __underline__ (shown formatted to the user); write \\* for a literal star.";
const dueDate = { type: ["string", "null"], description: "Due date YYYY-MM-DD, or null to clear it." };
const priority = { type: "integer", minimum: 0, maximum: 4, description: "Importance: 0 none, 1 low, 2 medium, 3 high, 4 urgent." };
const date = { type: "string", description: "A day, YYYY-MM-DD." };

/* ---------- Value helpers ---------- */

const str = (a: Args, k: string, required = true): string => {
  const v = a[k];
  if (typeof v === "string" && v.trim()) return v.trim();
  if (required) throw new ToolInputError(`"${k}" is required.`);
  return "";
};
const optStr = (a: Args, k: string): string | undefined => (typeof a[k] === "string" ? (a[k] as string) : undefined);
const optBool = (a: Args, k: string): boolean | undefined => (typeof a[k] === "boolean" ? (a[k] as boolean) : undefined);
const optInt = (a: Args, k: string): number | undefined =>
  typeof a[k] === "number" && Number.isFinite(a[k]) ? Math.max(0, Math.floor(a[k] as number)) : undefined;
const strList = (a: Args, k: string): string[] =>
  Array.isArray(a[k]) ? (a[k] as unknown[]).filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : [];

const colorValue = (key: string | undefined): string | undefined => {
  if (!key) return undefined;
  const c = LABEL_COLORS.find((x) => x.key === key || x.value.toLowerCase() === key.toLowerCase());
  if (!c) throw new ToolInputError(`Unknown color "${key}". Use one of: ${COLOR_KEYS.join(", ")}.`);
  return c.value;
};
const colorKey = (value: string | null | undefined) => LABEL_COLORS.find((c) => c.value === value)?.key ?? value ?? null;
const day = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null);

const MAX_RESULT = 40_000;
const json = (value: unknown) => {
  const s = JSON.stringify(value);
  return s.length > MAX_RESULT ? `${s.slice(0, MAX_RESULT)}… [truncated]` : s;
};

/* ---------- Shapes sent to the model ---------- */

type ApiCard = {
  id: string;
  title: string;
  description?: string | null;
  dueDate: string | null;
  priority?: number;
  completedAt: string | null;
  assignee: { id: string; displayName: string } | null;
  labels: { label: { id: string; name: string } }[];
  checklist: { done: boolean }[];
  _count?: { comments: number };
};

const cardSummary = (c: ApiCard) => ({
  id: c.id,
  title: c.title,
  due: day(c.dueDate),
  priority: c.priority || undefined,
  done: Boolean(c.completedAt),
  assignee: c.assignee ? { id: c.assignee.id, name: c.assignee.displayName } : null,
  labels: c.labels.map((l) => l.label.name),
  checklist: c.checklist.length ? `${c.checklist.filter((x) => x.done).length}/${c.checklist.length}` : undefined,
  comments: c._count?.comments || undefined,
});

const MAX_CARDS = 400;

/* ---------- Visibility (for confirmation texts) ---------- */

/** Can the user see this board? (Owner, member, or admin.) The deletion itself is checked again by the route. */
async function canSeeBoard(boardId: string, user: User): Promise<boolean> {
  if (user.globalRole === "ADMIN") return true;
  const b = await prisma.board.findFirst({
    where: { id: boardId, OR: [{ ownerId: user.id }, { members: { some: { userId: user.id } } }] },
    select: { id: true },
  });
  return b !== null;
}

function confirmDeletion(
  ctx: ToolContext,
  request: PendingRequest,
  title: string,
  detail: string,
  done: { key: string; vars: Record<string, string> },
): string {
  const pid = addPending(ctx.user.id, request, done);
  ctx.turn.confirmations.push({ id: pid, title, detail });
  return "A Confirm button is now shown to the user. Nothing is deleted until they click it; do not ask again.";
}

const tempPassword = () => crypto.randomBytes(12).toString("base64url");

/* ---------- The tools ---------- */

const TOOLS: ToolDef[] = [
  /* ----- Reading ----- */
  {
    name: "list_boards",
    description: "List the boards the user owns or is a member of (id, name, type, role, number of cards).",
    parameters: obj({}),
    async run(_a, { call }) {
      const r = await call<{ owned: any[]; member: any[] }>("GET", "/api/boards");
      const map = (b: any) => ({ id: b.id, name: b.name, type: b.type, role: b.role, cards: b._count?.cards ?? 0 });
      return json({ owned: r.owned.map(map), memberOf: r.member.map(map) });
    },
  },
  {
    name: "get_board",
    description:
      "Read a board: its columns (in order) with their cards, its labels and its members. Use it to find column, card, label and member identifiers. A board can also hold a calendar of day / week boards (see list_calendar).",
    parameters: obj({ boardId: id("board") }, ["boardId"]),
    async run(a, { call, user }) {
      const { board: b } = await call<{ board: any }>("GET", `/api/boards/${encodeURIComponent(str(a, "boardId"))}`);
      let count = 0;
      const columns = b.columns.map((col: any) => ({
        id: col.id,
        name: col.name,
        kind: col.kind,
        color: colorKey(col.color),
        cards: col.cards.filter(() => ++count <= MAX_CARDS).map(cardSummary),
      }));
      const isOwner = b.ownerId === user.id;
      const isMember = isOwner || b.members.some((m: any) => m.userId === user.id);
      return json({
        id: b.id,
        name: b.name,
        type: b.type,
        owner: { id: b.owner.id, name: b.owner.displayName },
        yourRole: isOwner ? "OWNER" : isMember ? "MEMBER" : "ADMIN_READ_ONLY",
        ...(b.parentId ? { calendarOf: b.parentId, period: b.period, periodStart: day(b.periodStart) } : {}),
        columns,
        labels: b.labels.map((l: any) => ({ id: l.id, name: l.name, color: colorKey(l.color) })),
        members: b.members.map((m: any) => ({ userId: m.userId, name: m.user.displayName, email: m.user.email, role: m.role })),
        ...(count > MAX_CARDS ? { note: `Only the first ${MAX_CARDS} of ${count} cards are listed.` } : {}),
      });
    },
  },
  {
    name: "get_card",
    description: "Read a card in full: description, due date, column, assignee, labels, checklist items and comments.",
    parameters: obj({ cardId: id("card") }, ["cardId"]),
    async run(a, { call }) {
      const { card: c } = await call<{ card: any }>("GET", `/api/cards/${encodeURIComponent(str(a, "cardId"))}`);
      return json({
        id: c.id,
        boardId: c.boardId,
        title: c.title,
        description: c.description,
        due: day(c.dueDate),
        priority: c.priority ?? 0,
        done: Boolean(c.completedAt),
        column: c.column ? { id: c.column.id, name: c.column.name, kind: c.column.kind } : null,
        assignee: c.assignee ? { id: c.assignee.id, name: c.assignee.displayName } : null,
        labels: c.labels.map((l: any) => ({ id: l.label.id, name: l.label.name })),
        checklist: c.checklist.map((i: any) => ({ id: i.id, text: i.text, done: i.done })),
        comments: c.comments.map((m: any) => ({ id: m.id, author: m.author.displayName, authorId: m.author.id, text: m.text, at: m.createdAt })),
      });
    },
  },
  {
    name: "my_tasks",
    description: "The user's open cards that are overdue, due today or due in the next 7 days, across all their boards.",
    parameters: obj({}),
    async run(_a, { user }) {
      const s = await buildWidgetSummary(user);
      const map = (i: (typeof s.dueToday)[number]) => ({ id: i.id, title: i.title, due: day(i.dueDate), boardId: i.boardId, board: i.boardName });
      return json({ overdue: s.overdue.map(map), dueToday: s.dueToday.map(map), upcoming: s.upcoming.map(map), counts: s.counts });
    },
  },
  {
    name: "search_users",
    description: "Find active users by name or email (at least 2 characters), e.g. to invite them to a team board.",
    parameters: obj({ query: { type: "string" } }, ["query"]),
    async run(a, { call }) {
      const r = await call<{ users: any[] }>("GET", "/api/users/search", { query: { q: str(a, "query") } });
      return json(r.users.map((u) => ({ id: u.id, name: u.displayName, email: u.email })));
    },
  },
  {
    name: "list_notifications",
    description: "The user's latest notifications (most recent first).",
    parameters: obj({ unreadOnly: { type: "boolean" } }),
    async run(a, { call }) {
      const r = await call<{ notifications: any[]; unreadCount: number }>("GET", "/api/notifications", {
        query: { unreadOnly: optBool(a, "unreadOnly") ? "true" : undefined },
      });
      return json({
        unread: r.unreadCount,
        notifications: r.notifications.map((n) => ({ message: n.message, read: n.read, at: n.createdAt, boardId: n.board?.id, cardId: n.card?.id })),
      });
    },
  },
  {
    name: "open_page",
    description:
      "Open a page of Kanby in the user's window: /boards, /boards/<boardId>, /boards/<boardId>?card=<cardId> (opens the card), /profile, /help, /admin (admins).",
    parameters: obj({ path: { type: "string" } }, ["path"]),
    async run(a, { turn, user }) {
      const path = str(a, "path");
      const ok =
        /^\/(boards|profile|help)$/.test(path) ||
        /^\/boards\/[\w-]{1,64}(\?card=[\w-]{1,64})?$/.test(path) ||
        (path === "/admin" && user.globalRole === "ADMIN");
      if (!ok) throw new ToolInputError("This page cannot be opened.");
      turn.navigate = path;
      return "The page opens in the user's window.";
    },
  },

  /* ----- Boards ----- */
  {
    name: "create_board",
    description: 'Create a board with three default columns (to do, in progress, done). type: "PERSONAL" (private) or "TEAM" (can be shared).',
    parameters: obj({ name: { type: "string" }, type: { type: "string", enum: ["PERSONAL", "TEAM"] } }, ["name"]),
    async run(a, { call, t, turn }) {
      const { board: b } = await call<{ board: any }>("POST", "/api/boards", { body: { name: str(a, "name"), type: a.type === "TEAM" ? "TEAM" : "PERSONAL" } });
      turn.actions.push(t("ai.act.boardCreated", { name: b.name }));
      return json({ id: b.id, name: b.name, type: b.type, columns: b.columns.map((c: any) => ({ id: c.id, name: c.name, kind: c.kind })) });
    },
  },
  {
    name: "update_board",
    description: "Rename a board, or change its type (owner only). Making a team board personal removes its other members.",
    parameters: obj({ boardId: id("board"), name: { type: "string" }, type: { type: "string", enum: ["PERSONAL", "TEAM"] } }, ["boardId"]),
    async run(a, { call, t, turn }) {
      const body: Args = {};
      if (optStr(a, "name")) body.name = optStr(a, "name");
      if (a.type === "PERSONAL" || a.type === "TEAM") body.type = a.type;
      if (!Object.keys(body).length) throw new ToolInputError("Give a name or a type.");
      const { board: b } = await call<{ board: any }>("PATCH", `/api/boards/${encodeURIComponent(str(a, "boardId"))}`, { body });
      turn.actions.push(t("ai.act.boardUpdated", { name: b.name }));
      return json({ id: b.id, name: b.name, type: b.type });
    },
  },
  {
    name: "delete_board",
    deletes: true,
    description: "Delete a board with all its columns and cards (owner only). The user must confirm.",
    parameters: obj({ boardId: id("board") }, ["boardId"]),
    async run(a, ctx) {
      const boardId = str(a, "boardId");
      const b = await prisma.board.findUnique({ where: { id: boardId }, select: { id: true, name: true, _count: { select: { cards: true } } } });
      if (!b || !(await canSeeBoard(b.id, ctx.user))) throw new ToolInputError("Board not found.");
      return confirmDeletion(
        ctx,
        { method: "DELETE", path: `/api/boards/${b.id}` },
        ctx.t("ai.confirm.deleteBoard"),
        ctx.t("ai.confirm.deleteBoardDetail", { name: b.name, count: b._count.cards }),
        { key: "ai.done.boardDeleted", vars: { name: b.name } },
      );
    },
  },

  /* ----- Columns ----- */
  {
    name: "create_column",
    description: 'Add a column at the end of a board. kind: "TODO", "DOING" or "DONE" (cards in a DONE column count as completed).',
    parameters: obj({ boardId: id("board"), name: { type: "string" }, kind: { type: "string", enum: ["TODO", "DOING", "DONE"] }, color }, ["boardId", "name"]),
    async run(a, { call, t, turn }) {
      const { column: c } = await call<{ column: any }>("POST", "/api/columns", {
        body: { boardId: str(a, "boardId"), name: str(a, "name"), kind: optStr(a, "kind") ?? "TODO", color: colorValue(optStr(a, "color")) ?? null },
      });
      turn.actions.push(t("ai.act.columnCreated", { name: c.name }));
      return json({ id: c.id, name: c.name, kind: c.kind, position: c.order });
    },
  },
  {
    name: "update_column",
    description: "Rename a column, change its kind or color, or move it (position: 0 = first).",
    parameters: obj(
      {
        columnId: id("column"),
        name: { type: "string" },
        kind: { type: "string", enum: ["TODO", "DOING", "DONE"] },
        color: { type: ["string", "null"], enum: [...COLOR_KEYS, null], description: "Color name, or null to remove it." },
        position: { type: "integer", minimum: 0 },
      },
      ["columnId"],
    ),
    async run(a, { call, t, turn }) {
      const body: Args = {};
      if (optStr(a, "name")) body.name = optStr(a, "name");
      if (optStr(a, "kind")) body.kind = optStr(a, "kind");
      if (a.color === null) body.color = null;
      else if (optStr(a, "color")) body.color = colorValue(optStr(a, "color"));
      if (optInt(a, "position") !== undefined) body.order = optInt(a, "position");
      if (!Object.keys(body).length) throw new ToolInputError("Nothing to change.");
      const { column: c } = await call<{ column: any }>("PATCH", `/api/columns/${encodeURIComponent(str(a, "columnId"))}`, { body });
      turn.actions.push(t("ai.act.columnUpdated", { name: c.name }));
      return json({ id: c.id, name: c.name, kind: c.kind, position: c.order, color: colorKey(c.color) });
    },
  },
  {
    name: "delete_column",
    deletes: true,
    description: "Delete a column and the cards in it (board owner only). The user must confirm.",
    parameters: obj({ columnId: id("column") }, ["columnId"]),
    async run(a, ctx) {
      const c = await prisma.column.findUnique({ where: { id: str(a, "columnId") }, select: { id: true, name: true, boardId: true, _count: { select: { cards: true } } } });
      if (!c || !(await canSeeBoard(c.boardId, ctx.user))) throw new ToolInputError("Column not found.");
      return confirmDeletion(
        ctx,
        { method: "DELETE", path: `/api/columns/${c.id}` },
        ctx.t("ai.confirm.deleteColumn"),
        ctx.t("ai.confirm.deleteColumnDetail", { name: c.name, count: c._count.cards }),
        { key: "ai.done.columnDeleted", vars: { name: c.name } },
      );
    },
  },

  /* ----- Cards ----- */
  {
    name: "create_card",
    description: "Create a card at the bottom of a column, optionally with a description, due date, assignee (a board member), labels and checklist items.",
    parameters: obj(
      {
        columnId: id("column"),
        title: { type: "string" },
        description: { type: "string", description: FORMAT_HINT },
        dueDate,
        priority,
        assigneeId: { type: "string", description: "User id of a board member." },
        labelIds: { type: "array", items: { type: "string" }, description: "Ids of labels of the same board." },
        checklist: { type: "array", items: { type: "string" }, description: "Checklist items to add." },
      },
      ["columnId", "title"],
    ),
    async run(a, { call, t, turn }) {
      const { card: c } = await call<{ card: any }>("POST", "/api/cards", {
        body: { columnId: str(a, "columnId"), title: str(a, "title"), ...(optInt(a, "priority") !== undefined ? { priority: optInt(a, "priority") } : {}) },
      });
      turn.actions.push(t("ai.act.cardCreated", { title: c.title }));
      const problems: string[] = [];
      const attempt = async (what: string, fn: () => Promise<unknown>) => {
        try {
          await fn();
        } catch (e) {
          problems.push(`${what}: ${(e as Error).message}`);
        }
      };
      const extra: Args = {};
      if (optStr(a, "description")) extra.description = optStr(a, "description");
      if (a.dueDate !== undefined) extra.dueDate = a.dueDate;
      if (Object.keys(extra).length) await attempt("description/due date", () => call("PATCH", `/api/cards/${c.id}`, { body: extra }));
      if (optStr(a, "assigneeId")) await attempt("assignee", () => call("POST", `/api/cards/${c.id}/assign`, { body: { userId: optStr(a, "assigneeId") } }));
      for (const labelId of strList(a, "labelIds")) await attempt(`label ${labelId}`, () => call("POST", `/api/cards/${c.id}/labels`, { body: { labelId } }));
      for (const text of strList(a, "checklist").slice(0, 50)) await attempt("checklist", () => call("POST", "/api/checklist", { body: { cardId: c.id, text } }));
      return json({ id: c.id, title: c.title, ...(problems.length ? { notDone: problems } : {}) });
    },
  },
  {
    name: "update_card",
    description: "Change a card's title, description, due date or importance. Only give the fields that change.",
    parameters: obj({ cardId: id("card"), title: { type: "string" }, description: { type: ["string", "null"], description: FORMAT_HINT }, dueDate, priority }, ["cardId"]),
    async run(a, { call, t, turn }) {
      const body: Args = {};
      if (optStr(a, "title")) body.title = optStr(a, "title");
      if (a.description !== undefined) body.description = a.description;
      if (a.dueDate !== undefined) body.dueDate = a.dueDate;
      if (optInt(a, "priority") !== undefined) body.priority = optInt(a, "priority");
      if (!Object.keys(body).length) throw new ToolInputError("Nothing to change.");
      const { card: c } = await call<{ card: ApiCard }>("PATCH", `/api/cards/${encodeURIComponent(str(a, "cardId"))}`, { body });
      turn.actions.push(t("ai.act.cardUpdated", { title: c.title }));
      return json(cardSummary(c));
    },
  },
  {
    name: "move_card",
    description: "Move a card to a column of the same board (position: 0 = top; default: bottom). Moving it to a DONE column completes it.",
    parameters: obj({ cardId: id("card"), columnId: id("target column"), position: { type: "integer", minimum: 0 } }, ["cardId", "columnId"]),
    async run(a, { call, t, turn }) {
      const { card: c } = await call<{ card: ApiCard & { columnId: string } }>("POST", `/api/cards/${encodeURIComponent(str(a, "cardId"))}/move`, {
        body: { columnId: str(a, "columnId"), index: optInt(a, "position") ?? 1e9 },
      });
      const col = await prisma.column.findUnique({ where: { id: c.columnId }, select: { name: true } });
      turn.actions.push(t("ai.act.cardMoved", { title: c.title, column: col?.name ?? "" }));
      return json(cardSummary(c));
    },
  },
  {
    name: "delete_card",
    deletes: true,
    description: "Delete a card. The user must confirm.",
    parameters: obj({ cardId: id("card") }, ["cardId"]),
    async run(a, ctx) {
      const c = await prisma.card.findUnique({ where: { id: str(a, "cardId") }, select: { id: true, title: true, boardId: true } });
      if (!c || !(await canSeeBoard(c.boardId, ctx.user))) throw new ToolInputError("Card not found.");
      return confirmDeletion(
        ctx,
        { method: "DELETE", path: `/api/cards/${c.id}` },
        ctx.t("ai.confirm.deleteCard"),
        `« ${c.title} »`,
        { key: "ai.done.cardDeleted", vars: { title: c.title } },
      );
    },
  },
  {
    name: "assign_card",
    description: "Assign a card to a member of its board, or unassign it (userId null).",
    parameters: obj({ cardId: id("card"), userId: { type: ["string", "null"] } }, ["cardId", "userId"]),
    async run(a, { call, t, turn }) {
      const userId = typeof a.userId === "string" && a.userId ? a.userId : null;
      const cardId = str(a, "cardId");
      const r = await call<{ card: { assignee: { displayName: string } | null } }>("POST", `/api/cards/${encodeURIComponent(cardId)}/assign`, { body: { userId } });
      const c = await prisma.card.findUnique({ where: { id: cardId }, select: { title: true } });
      turn.actions.push(
        r.card.assignee
          ? t("ai.act.cardAssigned", { title: c?.title ?? "", name: r.card.assignee.displayName })
          : t("ai.act.cardUnassigned", { title: c?.title ?? "" }),
      );
      return json({ assignee: r.card.assignee?.displayName ?? null });
    },
  },
  {
    name: "set_card_labels",
    description: "Add and/or remove labels on a card (labels of the same board).",
    parameters: obj(
      { cardId: id("card"), add: { type: "array", items: { type: "string" }, description: "Label ids to add." }, remove: { type: "array", items: { type: "string" }, description: "Label ids to remove." } },
      ["cardId"],
    ),
    async run(a, { call, t, turn }) {
      const cardId = str(a, "cardId");
      const { card } = await call<{ card: any }>("GET", `/api/cards/${encodeURIComponent(cardId)}`);
      const current = new Set<string>(card.labels.map((l: any) => l.label.id));
      const toggles = [...strList(a, "add").filter((x) => !current.has(x)), ...strList(a, "remove").filter((x) => current.has(x))];
      for (const labelId of toggles) await call("POST", `/api/cards/${encodeURIComponent(cardId)}/labels`, { body: { labelId } });
      if (toggles.length) turn.actions.push(t("ai.act.cardLabels", { title: card.title }));
      const { card: after } = await call<{ card: any }>("GET", `/api/cards/${encodeURIComponent(cardId)}`);
      return json({ labels: after.labels.map((l: any) => ({ id: l.label.id, name: l.label.name })) });
    },
  },

  /* ----- Labels ----- */
  {
    name: "create_label",
    description: "Create a label on a board.",
    parameters: obj({ boardId: id("board"), name: { type: "string" }, color }, ["boardId", "name", "color"]),
    async run(a, { call, t, turn }) {
      const { label: l } = await call<{ label: any }>("POST", "/api/labels", { body: { boardId: str(a, "boardId"), name: str(a, "name"), color: colorValue(str(a, "color")) } });
      turn.actions.push(t("ai.act.labelCreated", { name: l.name }));
      return json({ id: l.id, name: l.name, color: colorKey(l.color) });
    },
  },
  {
    name: "update_label",
    description: "Rename a label or change its color.",
    parameters: obj({ labelId: id("label"), name: { type: "string" }, color }, ["labelId"]),
    async run(a, { call, t, turn }) {
      const body: Args = {};
      if (optStr(a, "name")) body.name = optStr(a, "name");
      if (optStr(a, "color")) body.color = colorValue(optStr(a, "color"));
      if (!Object.keys(body).length) throw new ToolInputError("Nothing to change.");
      const { label: l } = await call<{ label: any }>("PATCH", `/api/labels/${encodeURIComponent(str(a, "labelId"))}`, { body });
      turn.actions.push(t("ai.act.labelUpdated", { name: l.name }));
      return json({ id: l.id, name: l.name, color: colorKey(l.color) });
    },
  },
  {
    name: "delete_label",
    deletes: true,
    description: "Delete a label from its board (board owner only); it is removed from every card. The user must confirm.",
    parameters: obj({ labelId: id("label") }, ["labelId"]),
    async run(a, ctx) {
      const l = await prisma.label.findUnique({ where: { id: str(a, "labelId") }, select: { id: true, name: true, boardId: true } });
      if (!l || !(await canSeeBoard(l.boardId, ctx.user))) throw new ToolInputError("Label not found.");
      return confirmDeletion(ctx, { method: "DELETE", path: `/api/labels/${l.id}` }, ctx.t("ai.confirm.deleteLabel"), `« ${l.name} »`, {
        key: "ai.done.labelDeleted",
        vars: { name: l.name },
      });
    },
  },

  /* ----- Calendar (one board per day / per week inside a board) ----- */
  {
    name: "list_calendar",
    description:
      "List the day and week boards of a board's calendar between two dates (default: the weeks of the current month). Give the main board's id. Each has its own columns and cards: read one with get_board.",
    parameters: obj({ boardId: id("main board"), from: date, to: date }, ["boardId"]),
    async run(a, { call }) {
      const r = await call<{ boards: any[] }>("GET", `/api/boards/${encodeURIComponent(str(a, "boardId"))}/calendar`, {
        query: { from: optStr(a, "from"), to: optStr(a, "to") },
      });
      return json(r.boards.map((b) => ({ id: b.id, name: b.name, period: b.period, start: day(b.periodStart), cards: b._count?.cards })));
    },
  },
  {
    name: "open_calendar_board",
    description:
      'Get the board of a day (period "DAY") or of a week (period "WEEK", any day of that week) in a board\'s calendar, creating it if it does not exist yet (same columns, labels and members as the main board). Returns its id and columns.',
    parameters: obj({ boardId: id("main board"), period: { type: "string", enum: ["DAY", "WEEK"] }, date }, ["boardId", "period", "date"]),
    async run(a, { call, t, turn }) {
      const r = await call<{ board: any; created: boolean }>("POST", `/api/boards/${encodeURIComponent(str(a, "boardId"))}/calendar`, {
        body: { period: a.period === "WEEK" ? "WEEK" : "DAY", date: str(a, "date") },
      });
      if (r.created) turn.actions.push(t("ai.act.calendarBoardCreated", { name: r.board.name }));
      const columns = Array.isArray(r.board.columns) ? r.board.columns.map((c: any) => ({ id: c.id, name: c.name, kind: c.kind })) : undefined;
      return json({ id: r.board.id, name: r.board.name, created: r.created, ...(columns ? { columns } : {}) });
    },
  },
  {
    name: "transfer_card",
    description: "Move a task of a day (or week) board to the board of another day (or week) of the same calendar, creating that board if needed.",
    parameters: obj({ cardId: id("card"), date }, ["cardId", "date"]),
    async run(a, { call, t, turn }) {
      const r = await call<{ card: any; board: { id: string; name: string } }>("POST", `/api/cards/${encodeURIComponent(str(a, "cardId"))}/transfer`, {
        body: { date: str(a, "date") },
      });
      turn.actions.push(t("ai.act.cardTransferred", { title: r.card.title, board: r.board.name }));
      return json({ cardId: r.card.id, board: r.board });
    },
  },
  {
    name: "transfer_board_tasks",
    description:
      "Move tasks of a day (or week) board to the board of another day (or week) of the same calendar. Without cardIds: every unfinished task (not in a DONE column), e.g. yesterday's leftovers to today.",
    parameters: obj({ boardId: id("day or week board"), date, cardIds: { type: "array", items: { type: "string" } } }, ["boardId", "date"]),
    async run(a, { call, t, turn }) {
      const cardIds = strList(a, "cardIds");
      const r = await call<{ board: { id: string; name: string }; moved: string[] }>("POST", `/api/boards/${encodeURIComponent(str(a, "boardId"))}/transfer`, {
        body: { date: str(a, "date"), ...(cardIds.length ? { cardIds } : {}) },
      });
      if (r.moved.length) turn.actions.push(t("ai.act.tasksTransferred", { count: r.moved.length, board: r.board.name }));
      return json({ board: r.board, moved: r.moved.length });
    },
  },
  {
    name: "move_calendar_board",
    description:
      "Move a day (or week) board of a calendar, with its tasks, to another day (or week). If that day already has a board, the move is refused unless swap is true (the two boards trade places).",
    parameters: obj({ boardId: id("day or week board"), date, swap: { type: "boolean" } }, ["boardId", "date"]),
    async run(a, { call, t, turn }) {
      const r = await call<{ board: any; swapped: boolean }>("POST", `/api/boards/${encodeURIComponent(str(a, "boardId"))}/reschedule`, {
        body: { date: str(a, "date"), swap: a.swap === true },
      });
      turn.actions.push(t("ai.act.calendarBoardMoved", { name: r.board.name }));
      return json({ id: r.board.id, name: r.board.name, start: day(r.board.periodStart), swapped: r.swapped });
    },
  },
  {
    name: "date_history",
    description:
      "History of date changes of a calendar (tasks transferred, day boards moved, due dates changed), newest first. On a main board: the whole calendar; with cardId: that task only.",
    parameters: obj({ boardId: id("board"), cardId: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 100 } }, ["boardId"]),
    async run(a, { call }) {
      const r = await call<{ items: any[] }>("GET", `/api/boards/${encodeURIComponent(str(a, "boardId"))}/history`, {
        query: { cardId: optStr(a, "cardId"), limit: optInt(a, "limit") !== undefined ? String(optInt(a, "limit")) : undefined },
      });
      return json(
        r.items.map((i) => ({ kind: i.kind, period: i.period, title: i.title, cardId: i.cardId, from: day(i.fromDate), to: day(i.toDate), by: i.actor?.displayName, at: i.createdAt })),
      );
    },
  },

  /* ----- Checklists & comments ----- */
  {
    name: "add_checklist_items",
    description: "Add items to a card's checklist.",
    parameters: obj({ cardId: id("card"), items: { type: "array", items: { type: "string" } } }, ["cardId", "items"]),
    async run(a, { call, t, turn }) {
      const cardId = str(a, "cardId");
      const items = strList(a, "items").slice(0, 50);
      if (!items.length) throw new ToolInputError("Give at least one item.");
      const created = [];
      for (const text of items) created.push((await call<{ item: any }>("POST", "/api/checklist", { body: { cardId, text } })).item);
      turn.actions.push(t("ai.act.checklistAdded", { count: created.length }));
      return json(created.map((i) => ({ id: i.id, text: i.text })));
    },
  },
  {
    name: "update_checklist_item",
    description: "Check or uncheck a checklist item, or change its text.",
    parameters: obj({ itemId: id("checklist item"), text: { type: "string" }, done: { type: "boolean" } }, ["itemId"]),
    async run(a, { call, t, turn }) {
      const body: Args = {};
      if (optStr(a, "text")) body.text = optStr(a, "text");
      if (optBool(a, "done") !== undefined) body.done = optBool(a, "done");
      if (!Object.keys(body).length) throw new ToolInputError("Nothing to change.");
      const { item } = await call<{ item: any }>("PATCH", `/api/checklist/${encodeURIComponent(str(a, "itemId"))}`, { body });
      turn.actions.push(t(item.done ? "ai.act.checklistChecked" : "ai.act.checklistUpdated", { text: item.text }));
      return json({ id: item.id, text: item.text, done: item.done });
    },
  },
  {
    name: "delete_checklist_item",
    deletes: true,
    description: "Delete a checklist item. The user must confirm.",
    parameters: obj({ itemId: id("checklist item") }, ["itemId"]),
    async run(a, ctx) {
      const i = await prisma.checklistItem.findUnique({ where: { id: str(a, "itemId") }, select: { id: true, text: true, card: { select: { boardId: true } } } });
      if (!i || !(await canSeeBoard(i.card.boardId, ctx.user))) throw new ToolInputError("Checklist item not found.");
      return confirmDeletion(ctx, { method: "DELETE", path: `/api/checklist/${i.id}` }, ctx.t("ai.confirm.deleteChecklistItem"), `« ${i.text} »`, {
        key: "ai.done.checklistItemDeleted",
        vars: { text: i.text },
      });
    },
  },
  {
    name: "add_comment",
    description: "Post a comment on a card, signed with the user's name. Write it only when the user asks for a comment.",
    parameters: obj({ cardId: id("card"), text: { type: "string", description: FORMAT_HINT } }, ["cardId", "text"]),
    async run(a, { call, t, turn }) {
      const { comment } = await call<{ comment: any }>("POST", "/api/comments", { body: { cardId: str(a, "cardId"), text: str(a, "text") } });
      turn.actions.push(t("ai.act.commentAdded"));
      return json({ id: comment.id });
    },
  },
  {
    name: "delete_comment",
    deletes: true,
    description: "Delete a comment (its author, the board owner or an admin). The user must confirm.",
    parameters: obj({ commentId: id("comment") }, ["commentId"]),
    async run(a, ctx) {
      const c = await prisma.comment.findUnique({ where: { id: str(a, "commentId") }, select: { id: true, text: true, card: { select: { boardId: true } } } });
      if (!c || !(await canSeeBoard(c.card.boardId, ctx.user))) throw new ToolInputError("Comment not found.");
      const excerpt = c.text.length > 120 ? `${c.text.slice(0, 120)}…` : c.text;
      return confirmDeletion(ctx, { method: "DELETE", path: `/api/comments/${c.id}` }, ctx.t("ai.confirm.deleteComment"), `« ${excerpt} »`, {
        key: "ai.done.commentDeleted",
        vars: {},
      });
    },
  },

  /* ----- Members ----- */
  {
    name: "add_board_member",
    description: "Invite a user to a team board, by email or user id (board owner only).",
    parameters: obj({ boardId: id("board"), email: { type: "string" }, userId: { type: "string" } }, ["boardId"]),
    async run(a, { call, t, turn }) {
      const body = optStr(a, "userId") ? { userId: optStr(a, "userId") } : { email: str(a, "email") };
      const { member } = await call<{ member: any }>("POST", `/api/boards/${encodeURIComponent(str(a, "boardId"))}/members`, { body });
      turn.actions.push(t("ai.act.memberAdded", { name: member.user.displayName }));
      return json({ userId: member.userId, name: member.user.displayName });
    },
  },
  {
    name: "remove_board_member",
    deletes: true,
    description: "Remove a member from a team board (owner), or leave a board (the user's own id). Their cards on it are unassigned. The user must confirm.",
    parameters: obj({ boardId: id("board"), userId: { type: "string" } }, ["boardId", "userId"]),
    async run(a, ctx) {
      const boardId = str(a, "boardId");
      const userId = str(a, "userId");
      const m = await prisma.boardMember.findUnique({
        where: { boardId_userId: { boardId, userId } },
        select: { user: { select: { displayName: true } }, board: { select: { name: true } } },
      });
      if (!m || !(await canSeeBoard(boardId, ctx.user))) throw new ToolInputError("Member not found on this board.");
      const self = userId === ctx.user.id;
      return confirmDeletion(
        ctx,
        { method: "DELETE", path: `/api/boards/${boardId}/members`, query: { userId } },
        ctx.t(self ? "ai.confirm.leaveBoard" : "ai.confirm.removeMember"),
        self ? `« ${m.board.name} »` : ctx.t("ai.confirm.removeMemberDetail", { name: m.user.displayName, board: m.board.name }),
        { key: self ? "ai.done.boardLeft" : "ai.done.memberRemoved", vars: { name: m.user.displayName, board: m.board.name } },
      );
    },
  },

  /* ----- Profile ----- */
  {
    name: "update_profile",
    description: "Change the user's display name.",
    parameters: obj({ displayName: { type: "string" } }, ["displayName"]),
    async run(a, { call, t, turn }) {
      const u = await call<{ displayName: string }>("PATCH", "/api/me/profile", { body: { displayName: str(a, "displayName") } });
      turn.actions.push(t("ai.act.profileUpdated", { name: u.displayName }));
      return json({ displayName: u.displayName });
    },
  },
  {
    name: "mark_notifications_read",
    description: "Mark all the user's notifications as read.",
    parameters: obj({}),
    async run(_a, { call, t, turn }) {
      await call("POST", "/api/notifications", { body: {} });
      turn.actions.push(t("ai.act.notificationsRead"));
      return "Done.";
    },
  },

  /* ----- Administration ----- */
  {
    name: "admin_overview",
    admin: true,
    description: "Instance figures: number of users, boards, open and completed tasks, and whether public sign-up is open.",
    parameters: obj({}),
    async run(_a, { call }) {
      const [stats, settings] = await Promise.all([call("GET", "/api/admin/stats"), call<{ settings: any }>("GET", "/api/admin/settings")]);
      return json({ ...stats, signupOpen: settings.settings.allowRegistration });
    },
  },
  {
    name: "admin_list_users",
    admin: true,
    description: "Every account: id, name, email, role, active, AI agent access, MCP access, number of boards.",
    parameters: obj({}),
    async run(_a, { call }) {
      const { users } = await call<{ users: any[] }>("GET", "/api/admin/users");
      return json(
        users.map((u) => ({ id: u.id, name: u.displayName, email: u.email, role: u.globalRole, active: u.active, aiAccess: u.aiAccess, mcpAccess: u.mcpAccess, boards: u._count?.ownedBoards })),
      );
    },
  },
  {
    name: "admin_list_boards",
    admin: true,
    description: "Every board of the instance with its owner. Administrators can read any board, but only members can change one.",
    parameters: obj({}),
    async run(_a, { call }) {
      const { boards } = await call<{ boards: any[] }>("GET", "/api/admin/boards");
      return json(boards.map((b) => ({ id: b.id, name: b.name, type: b.type, owner: b.owner.displayName, cards: b._count.cards, members: b._count.members })));
    },
  },
  {
    name: "admin_create_user",
    admin: true,
    description:
      "Create an account. Kanby generates a temporary password, shown to the administrator in the chat window (you never see it); the user must change it at first sign-in.",
    parameters: obj({ email: { type: "string" }, displayName: { type: "string" }, admin: { type: "boolean" } }, ["email", "displayName"]),
    async run(a, { call, t, turn }) {
      const password = tempPassword();
      const { user: u } = await call<{ user: any }>("POST", "/api/admin/users", {
        body: { email: str(a, "email"), displayName: str(a, "displayName"), password, globalRole: a.admin === true ? "ADMIN" : "USER" },
      });
      turn.actions.push(t("ai.act.userCreated", { name: u.displayName }));
      turn.reveals.push({ label: t("ai.reveal.tempPassword", { email: u.email }), value: password });
      return "Account created. The temporary password is shown to the administrator in the chat window, not to you: do not write one.";
    },
  },
  {
    name: "admin_update_user",
    admin: true,
    description:
      "Change an account: activate/deactivate, give/remove administrator rights, give/remove access to the AI agent, enable/cut off MCP access (connecting Claude or another MCP client). You cannot deactivate or demote the current user.",
    parameters: obj({ userId: { type: "string" }, active: { type: "boolean" }, admin: { type: "boolean" }, aiAccess: { type: "boolean" }, mcpAccess: { type: "boolean" } }, ["userId"]),
    async run(a, { call, t, turn }) {
      const body: Args = { userId: str(a, "userId") };
      if (optBool(a, "active") !== undefined) body.active = optBool(a, "active");
      if (optBool(a, "admin") !== undefined) body.globalRole = optBool(a, "admin") ? "ADMIN" : "USER";
      if (optBool(a, "aiAccess") !== undefined) body.aiAccess = optBool(a, "aiAccess");
      if (optBool(a, "mcpAccess") !== undefined) body.mcpAccess = optBool(a, "mcpAccess");
      if (Object.keys(body).length === 1) throw new ToolInputError("Nothing to change.");
      const { user: u } = await call<{ user: any }>("PATCH", "/api/admin/users", { body });
      turn.actions.push(t("ai.act.userUpdated", { name: u.displayName }));
      return json({ id: u.id, name: u.displayName, role: u.globalRole, active: u.active, aiAccess: u.aiAccess, mcpAccess: u.mcpAccess });
    },
  },
  {
    name: "admin_reset_password",
    admin: true,
    description: "Give an account a new temporary password, shown to the administrator in the chat window (you never see it).",
    parameters: obj({ userId: { type: "string" } }, ["userId"]),
    async run(a, { call, t, turn }) {
      const password = tempPassword();
      const { user: u } = await call<{ user: any }>("PATCH", "/api/admin/users", { body: { userId: str(a, "userId"), password } });
      turn.actions.push(t("ai.act.passwordReset", { name: u.displayName }));
      turn.reveals.push({ label: t("ai.reveal.tempPassword", { email: u.email }), value: password });
      return "Password reset. The temporary password is shown to the administrator in the chat window, not to you.";
    },
  },
  {
    name: "admin_delete_user",
    admin: true,
    deletes: true,
    description: "Delete an account and everything it owns (its boards, comments, tokens). Never the current user. The user must confirm.",
    parameters: obj({ userId: { type: "string" } }, ["userId"]),
    async run(a, ctx) {
      const u = await prisma.user.findUnique({ where: { id: str(a, "userId") }, select: { id: true, displayName: true, email: true, _count: { select: { ownedBoards: true } } } });
      if (!u) throw new ToolInputError("User not found.");
      if (u.id === ctx.user.id) throw new ToolInputError("You cannot delete the current user's own account.");
      return confirmDeletion(
        ctx,
        { method: "DELETE", path: `/api/admin/users/${u.id}` },
        ctx.t("ai.confirm.deleteUser"),
        ctx.t("ai.confirm.deleteUserDetail", { name: u.displayName, email: u.email, count: u._count.ownedBoards }),
        { key: "ai.done.userDeleted", vars: { name: u.displayName } },
      );
    },
  },
  {
    name: "admin_set_signup",
    admin: true,
    description: "Open or close public sign-up (administrators can always create accounts).",
    parameters: obj({ open: { type: "boolean" } }, ["open"]),
    async run(a, { call, t, turn }) {
      const open = a.open === true;
      await call("PATCH", "/api/admin/settings", { body: { allowRegistration: open } });
      turn.actions.push(t(open ? "admin.registrationOpened" : "admin.registrationClosed"));
      return open ? "Public sign-up is open." : "Public sign-up is closed.";
    },
  },
];

/** Tools this user may use, given the admin's settings. */
export function toolsFor(user: Pick<User, "globalRole">, s: Pick<AiSettingsData, "allowDelete" | "allowAdmin">): ToolDef[] {
  return TOOLS.filter((tool) => (!tool.deletes || s.allowDelete) && (!tool.admin || (s.allowAdmin && user.globalRole === "ADMIN")));
}

/**
 * The tools Kanby's MCP server offers as they are (`lib/mcp/server.ts`):
 * everything but the admin tools, deletions (MCP has its own two-step
 * deletion) and open_page (there is no Kanby window to open it in).
 */
export function mcpSharedTools(): ToolDef[] {
  return TOOLS.filter((tool) => !tool.admin && !tool.deletes && tool.name !== "open_page");
}

export const toolSpec = (tool: ToolDef): ToolSpec => ({ name: tool.name, description: tool.description, parameters: tool.parameters });

/** Translate a route error (French API message) for the model: kept as is, it is explicit enough. */
export const routeErrorText = (e: RouteError) => `Error ${e.status}: ${e.message}`;

export type { ToolDef };
