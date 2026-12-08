/**
 * Who may use Kanby's MCP server.
 *
 * An administrator switches MCP on per account (`User.mcpAccess`, off by
 * default). The check runs on every MCP request and every token refresh, so
 * switching it off, deactivating the account or removing its API access
 * (`canUseApi`, Kosmy Board restriction) cuts connections already open at
 * once. Administrators are not exempt: they switch it on for themselves.
 */
import type { User } from "@prisma/client";
import { mayUseApi } from "@/lib/restrictions";

export function mayUseMcp(user: Pick<User, "active" | "mcpAccess" | "globalRole" | "canUseApi" | "maxBoards">): boolean {
  return user.active && user.mcpAccess && mayUseApi(user);
}
