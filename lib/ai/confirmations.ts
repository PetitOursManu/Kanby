/**
 * Deletions asked of the agent wait for the user's click on "Confirm".
 *
 * The agent only prepares the request; it is kept here, in memory, tied to
 * the user who asked, for 30 minutes. Confirming runs it with the confirming
 * request's own session, so the usual rights apply at that moment.
 */
import crypto from "node:crypto";

export type PendingRequest = {
  method: "DELETE" | "POST" | "PATCH";
  path: string;
  query?: Record<string, string>;
  body?: unknown;
};

type Pending = {
  userId: string;
  request: PendingRequest;
  /** i18n key + vars of the message shown once done. */
  done: { key: string; vars: Record<string, string> };
  expires: number;
};

const TTL_MS = 30 * 60 * 1000;
const MAX_PENDING = 500;
/**
 * One store per server process. Next.js bundles each API route on its own, so
 * a plain module-level Map would give /api/ai/chat and /api/ai/confirm two
 * different stores: it lives on globalThis instead.
 */
const globalStore = globalThis as unknown as { __kanbyAiPending?: Map<string, Pending> };
const store = (globalStore.__kanbyAiPending ??= new Map<string, Pending>());

function sweep(now: number) {
  for (const [id, p] of store) if (p.expires < now) store.delete(id);
  // Bounded: drop the oldest when a flood of requests piles up.
  while (store.size >= MAX_PENDING) store.delete(store.keys().next().value as string);
}

export function addPending(userId: string, request: PendingRequest, done: Pending["done"], now = Date.now()): string {
  sweep(now);
  const id = crypto.randomUUID();
  store.set(id, { userId, request, done, expires: now + TTL_MS });
  return id;
}

/** Take a pending request (once). Null when unknown, expired or asked by someone else. */
export function takePending(id: string, userId: string, now = Date.now()): Pending | null {
  const p = store.get(id);
  if (!p) return null;
  if (p.userId !== userId) return null;
  store.delete(id);
  return p.expires < now ? null : p;
}
