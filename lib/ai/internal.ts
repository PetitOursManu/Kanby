/**
 * The agent's tools call Kanby's own API routes, in-process, as the person
 * talking to it: the request carries their session cookie (or API token), so
 * every check (board membership, owner-only actions, admin rights, field
 * validation, notifications) is exactly the one of the interface. The agent
 * can never do something the user could not do themselves.
 */
import { NextRequest } from "next/server";
import type { User } from "@prisma/client";
import { signSession } from "@/lib/auth/jwt";
import { SESSION_COOKIE } from "@/lib/constants";
import * as boards from "@/app/api/boards/route";
import * as board from "@/app/api/boards/[id]/route";
import * as members from "@/app/api/boards/[id]/members/route";
import * as calendar from "@/app/api/boards/[id]/calendar/route";
import * as history from "@/app/api/boards/[id]/history/route";
import * as reschedule from "@/app/api/boards/[id]/reschedule/route";
import * as boardTransfer from "@/app/api/boards/[id]/transfer/route";
import * as cardTransfer from "@/app/api/cards/[id]/transfer/route";
import * as columns from "@/app/api/columns/route";
import * as column from "@/app/api/columns/[id]/route";
import * as cards from "@/app/api/cards/route";
import * as card from "@/app/api/cards/[id]/route";
import * as cardMove from "@/app/api/cards/[id]/move/route";
import * as cardAssign from "@/app/api/cards/[id]/assign/route";
import * as cardLabels from "@/app/api/cards/[id]/labels/route";
import * as labels from "@/app/api/labels/route";
import * as label from "@/app/api/labels/[id]/route";
import * as checklist from "@/app/api/checklist/route";
import * as checklistItem from "@/app/api/checklist/[id]/route";
import * as comments from "@/app/api/comments/route";
import * as comment from "@/app/api/comments/[id]/route";
import * as usersSearch from "@/app/api/users/search/route";
import * as notifications from "@/app/api/notifications/route";
import * as profile from "@/app/api/me/profile/route";
import * as adminStats from "@/app/api/admin/stats/route";
import * as adminUsers from "@/app/api/admin/users/route";
import * as adminUser from "@/app/api/admin/users/[id]/route";
import * as adminBoards from "@/app/api/admin/boards/route";
import * as adminSettings from "@/app/api/admin/settings/route";

type Handler = (req: NextRequest, ctx: { params: Record<string, string> }) => Promise<Response>;
type Module = Partial<Record<"GET" | "POST" | "PATCH" | "PUT" | "DELETE", unknown>>;

/** Route table: path pattern (`:name` = parameter) → module. */
const ROUTES: [string, Module][] = [
  ["/api/boards", boards],
  ["/api/boards/:id", board],
  ["/api/boards/:id/members", members],
  ["/api/boards/:id/calendar", calendar],
  ["/api/boards/:id/history", history],
  ["/api/boards/:id/reschedule", reschedule],
  ["/api/boards/:id/transfer", boardTransfer],
  ["/api/cards/:id/transfer", cardTransfer],
  ["/api/columns", columns],
  ["/api/columns/:id", column],
  ["/api/cards", cards],
  ["/api/cards/:id", card],
  ["/api/cards/:id/move", cardMove],
  ["/api/cards/:id/assign", cardAssign],
  ["/api/cards/:id/labels", cardLabels],
  ["/api/labels", labels],
  ["/api/labels/:id", label],
  ["/api/checklist", checklist],
  ["/api/checklist/:id", checklistItem],
  ["/api/comments", comments],
  ["/api/comments/:id", comment],
  ["/api/users/search", usersSearch],
  ["/api/notifications", notifications],
  ["/api/me/profile", profile],
  ["/api/admin/stats", adminStats],
  ["/api/admin/users", adminUsers],
  ["/api/admin/users/:id", adminUser],
  ["/api/admin/boards", adminBoards],
  ["/api/admin/settings", adminSettings],
];

function match(path: string): { mod: Module; params: Record<string, string> } | null {
  const parts = path.split("/").filter(Boolean);
  for (const [pattern, mod] of ROUTES) {
    const want = pattern.split("/").filter(Boolean);
    if (want.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < want.length; i++) {
      if (want[i].startsWith(":")) params[want[i].slice(1)] = decodeURIComponent(parts[i]);
      else if (want[i] !== parts[i]) ok = false;
    }
    if (ok) return { mod, params };
  }
  return null;
}

/** Headers carried over from the person's request: who they are and their language. */
const FORWARDED = ["cookie", "authorization", "accept-language", "x-forwarded-for", "user-agent"];

export class RouteError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export type CallRoute = <T = any>(
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  opts?: { query?: Record<string, string | undefined>; body?: unknown },
) => Promise<T>;

/** A `callRoute` bound to the person's request. Errors throw `RouteError` with the API's (French) message. */
export function routeCaller(origin: NextRequest): CallRoute {
  const headers = new Headers();
  for (const h of FORWARDED) {
    const v = origin.headers.get(h);
    if (v) headers.set(h, v);
  }
  return callerWith(origin.nextUrl.origin, headers);
}

/** Lifetime of the in-process session minted by `routeCallerAs`. */
const INTERNAL_SESSION_SECONDS = 300;

/**
 * A `callRoute` acting as `user`, for callers that are not the user's browser
 * (the MCP server): the routes see a short-lived session of that user, minted
 * here and never sent outside the process, so their checks are exactly the
 * ones of the interface.
 */
export function routeCallerAs(user: Pick<User, "id" | "globalRole" | "locale">, origin: { url: string; ip?: string | null }): CallRoute {
  const headers = new Headers();
  headers.set("cookie", `${SESSION_COOKIE}=${signSession({ sub: user.id, role: user.globalRole }, INTERNAL_SESSION_SECONDS)}`);
  headers.set("accept-language", user.locale === "en" ? "en" : "fr");
  if (origin.ip) headers.set("x-forwarded-for", origin.ip);
  return callerWith(new URL(origin.url).origin, headers);
}

function callerWith(originUrl: string, baseHeaders: Headers): CallRoute {
  return async (method, path, opts = {}) => {
    const found = match(path);
    const handler = found?.mod[method] as Handler | undefined;
    if (!found || typeof handler !== "function") throw new RouteError(404, `Route inconnue : ${method} ${path}`);

    const url = new URL(path, originUrl);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, v);
    const headers = new Headers(baseHeaders);
    if (opts.body !== undefined) headers.set("content-type", "application/json");

    const req = new NextRequest(url, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const res = await handler(req, { params: found.params });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new RouteError(res.status, typeof data?.error === "string" ? data.error : `HTTP ${res.status}`);
    return data;
  };
}
