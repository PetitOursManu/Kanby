/**
 * Deletions through MCP happen in two calls.
 *
 * 1. `prepare_deletion` deletes nothing. It says exactly what would go (with
 *    what goes along: the cards of a column, the day boards of a calendar…)
 *    and returns a one-time code, valid 5 minutes, bound to the user, the MCP
 *    connection and that exact target.
 * 2. `confirm_deletion` with the same target and the code deletes it through
 *    Kanby's API route, as the user: their rights are checked again then. If
 *    what would be deleted changed in between (a card was added to the
 *    column…), nothing is deleted and a new preparation is needed.
 *
 * Like KanbyAI's confirmations (`lib/ai/confirmations.ts`), pending deletions
 * are kept in this server process's memory.
 */
import crypto from "node:crypto";
import type { User } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { PendingRequest } from "@/lib/ai/confirmations";

export const DELETION_KINDS = ["board", "column", "card", "label", "checklist_item", "comment", "board_member"] as const;
export type DeletionKind = (typeof DELETION_KINDS)[number];
export type DeletionTarget = { kind: DeletionKind; id: string; boardId?: string };

export const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING = 500;
const LIST_MAX = 20;

export class DeletionError extends Error {}

export type DeletionPreview = {
  /** What is deleted, and what goes with it. */
  summary: Record<string, unknown>;
  request: PendingRequest;
};

/* ---------- Visibility ---------- */

/** Can the user see this board (owner, member, or administrator — as in the interface)? */
async function canSeeBoard(boardId: string, user: Pick<User, "id" | "globalRole">): Promise<boolean> {
  if (user.globalRole === "ADMIN") return true;
  const b = await prisma.board.findFirst({
    where: { id: boardId, OR: [{ ownerId: user.id }, { members: { some: { userId: user.id } } }] },
    select: { id: true },
  });
  return b !== null;
}

const notFound = (what: string) => new DeletionError(`${what} not found.`);
const titles = (rows: { title: string }[], total: number) => ({
  titles: rows.map((r) => r.title),
  ...(total > rows.length ? { andMore: total - rows.length } : {}),
});

/* ---------- What a deletion takes away ---------- */

export async function previewDeletion(target: DeletionTarget, user: Pick<User, "id" | "globalRole">): Promise<DeletionPreview> {
  const id = target.id;
  switch (target.kind) {
    case "board": {
      const b = await prisma.board.findUnique({
        where: { id },
        select: { id: true, name: true, type: true, parentId: true, _count: { select: { columns: true, cards: true, labels: true, members: true, children: true } } },
      });
      if (!b || !(await canSeeBoard(b.id, user))) throw notFound("Board");
      const [cards, comments, checklist, calendarCards] = await Promise.all([
        prisma.card.findMany({ where: { boardId: id }, select: { title: true }, orderBy: { createdAt: "asc" }, take: LIST_MAX }),
        prisma.comment.count({ where: { card: { boardId: id } } }),
        prisma.checklistItem.count({ where: { card: { boardId: id } } }),
        prisma.card.count({ where: { board: { parentId: id } } }),
      ]);
      return {
        request: { method: "DELETE", path: `/api/boards/${b.id}` },
        summary: {
          deletes: { kind: "board", id: b.id, name: b.name, type: b.type, ...(b.parentId ? { calendarBoardOf: b.parentId } : {}) },
          alsoDeleted: {
            columns: b._count.columns,
            cards: { count: b._count.cards, ...titles(cards, b._count.cards) },
            checklistItems: checklist,
            comments,
            labels: b._count.labels,
            memberships: b._count.members,
            calendarDayAndWeekBoards: { count: b._count.children, cards: calendarCards },
          },
          rule: "Only the board owner can delete it.",
        },
      };
    }
    case "column": {
      const c = await prisma.column.findUnique({
        where: { id },
        select: { id: true, name: true, boardId: true, board: { select: { name: true } }, _count: { select: { cards: true } } },
      });
      if (!c || !(await canSeeBoard(c.boardId, user))) throw notFound("Column");
      const [cards, comments, checklist] = await Promise.all([
        prisma.card.findMany({ where: { columnId: id }, select: { title: true }, orderBy: { order: "asc" }, take: LIST_MAX }),
        prisma.comment.count({ where: { card: { columnId: id } } }),
        prisma.checklistItem.count({ where: { card: { columnId: id } } }),
      ]);
      return {
        request: { method: "DELETE", path: `/api/columns/${c.id}` },
        summary: {
          deletes: { kind: "column", id: c.id, name: c.name, board: c.board.name },
          alsoDeleted: { cards: { count: c._count.cards, ...titles(cards, c._count.cards) }, checklistItems: checklist, comments },
          rule: "Only the board owner can delete a column.",
        },
      };
    }
    case "card": {
      const c = await prisma.card.findUnique({
        where: { id },
        select: {
          id: true,
          title: true,
          boardId: true,
          board: { select: { name: true } },
          column: { select: { name: true } },
          _count: { select: { checklist: true, comments: true } },
        },
      });
      if (!c || !(await canSeeBoard(c.boardId, user))) throw notFound("Card");
      return {
        request: { method: "DELETE", path: `/api/cards/${c.id}` },
        summary: {
          deletes: { kind: "card", id: c.id, title: c.title, board: c.board.name, column: c.column.name },
          alsoDeleted: { checklistItems: c._count.checklist, comments: c._count.comments },
        },
      };
    }
    case "label": {
      const l = await prisma.label.findUnique({
        where: { id },
        select: { id: true, name: true, boardId: true, board: { select: { name: true } }, _count: { select: { cards: true } } },
      });
      if (!l || !(await canSeeBoard(l.boardId, user))) throw notFound("Label");
      return {
        request: { method: "DELETE", path: `/api/labels/${l.id}` },
        summary: {
          deletes: { kind: "label", id: l.id, name: l.name, board: l.board.name },
          alsoRemoved: { fromCards: l._count.cards },
          notDeleted: "The cards themselves stay.",
          rule: "Only the board owner can delete a label.",
        },
      };
    }
    case "checklist_item": {
      const i = await prisma.checklistItem.findUnique({
        where: { id },
        select: { id: true, text: true, done: true, card: { select: { title: true, boardId: true } } },
      });
      if (!i || !(await canSeeBoard(i.card.boardId, user))) throw notFound("Checklist item");
      return {
        request: { method: "DELETE", path: `/api/checklist/${i.id}` },
        summary: { deletes: { kind: "checklist_item", id: i.id, text: i.text, done: i.done, card: i.card.title } },
      };
    }
    case "comment": {
      const c = await prisma.comment.findUnique({
        where: { id },
        select: { id: true, text: true, author: { select: { displayName: true } }, card: { select: { title: true, boardId: true } } },
      });
      if (!c || !(await canSeeBoard(c.card.boardId, user))) throw notFound("Comment");
      return {
        request: { method: "DELETE", path: `/api/comments/${c.id}` },
        summary: {
          deletes: { kind: "comment", id: c.id, author: c.author.displayName, card: c.card.title, text: c.text.length > 200 ? `${c.text.slice(0, 200)}…` : c.text },
          rule: "Its author (still on the board), the board owner or an administrator can delete a comment.",
        },
      };
    }
    case "board_member": {
      if (!target.boardId) throw new DeletionError('"boardId" is required to remove a member (id = the member\'s user id).');
      const boardId = target.boardId;
      const m = await prisma.boardMember.findUnique({
        where: { boardId_userId: { boardId, userId: id } },
        select: { userId: true, user: { select: { displayName: true } }, board: { select: { name: true } } },
      });
      if (!m || !(await canSeeBoard(boardId, user))) throw notFound("Member");
      const assigned = await prisma.card.count({ where: { boardId, assigneeId: id } });
      const self = id === user.id;
      return {
        request: { method: "DELETE", path: `/api/boards/${boardId}/members`, query: { userId: id } },
        summary: {
          deletes: { kind: "board_member", userId: id, name: m.user.displayName, board: m.board.name, ...(self ? { leaving: true } : {}) },
          alsoChanged: { cardsUnassigned: assigned },
          notDeleted: "The member's account and their cards stay.",
          rule: "The board owner removes members; any member can leave.",
        },
      };
    }
  }
}

/* ---------- One-time codes ---------- */

type Pending = { userId: string; connectionId: string; target: string; fingerprint: string; request: PendingRequest; expires: number };

/** One store per process (see lib/ai/confirmations.ts for why it lives on globalThis). */
const g = globalThis as unknown as { __kanbyMcpDeletions?: Map<string, Pending> };
const store = (g.__kanbyMcpDeletions ??= new Map<string, Pending>());

const targetKey = (t: DeletionTarget) => `${t.kind}:${t.kind === "board_member" ? (t.boardId ?? "") : ""}:${t.id}`;
const hashCode = (code: string) => crypto.createHash("sha256").update(code).digest("hex");
export const fingerprint = (p: DeletionPreview) => JSON.stringify(p.summary);

function sweep(now: number) {
  for (const [k, p] of store) if (p.expires < now) store.delete(k);
  while (store.size >= MAX_PENDING) store.delete(store.keys().next().value as string);
}

export function addPendingDeletion(owner: { userId: string; connectionId: string }, target: DeletionTarget, preview: DeletionPreview, now = Date.now()): string {
  sweep(now);
  const code = `del_${crypto.randomBytes(12).toString("base64url")}`;
  store.set(hashCode(code), { ...owner, target: targetKey(target), fingerprint: fingerprint(preview), request: preview.request, expires: now + CODE_TTL_MS });
  return code;
}

/**
 * Take the pending deletion of this code: it works once, for the same user,
 * connection and target, within 5 minutes. A code presented with the wrong
 * target is spent anyway.
 */
export function takePendingDeletion(code: unknown, owner: { userId: string; connectionId: string }, target: DeletionTarget, now = Date.now()): Pending | null {
  if (typeof code !== "string" || !code) return null;
  const key = hashCode(code);
  const p = store.get(key);
  if (!p || p.userId !== owner.userId || p.connectionId !== owner.connectionId) return null;
  store.delete(key);
  if (p.expires < now || p.target !== targetKey(target)) return null;
  return p;
}
