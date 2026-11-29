import { getSessionUser } from "@/lib/auth/session";
import { getServerLocale } from "@/lib/i18n/server";
import { I18nProvider } from "@/lib/i18n/client";
import { prisma } from "@/lib/prisma";
import { getTranslator } from "@/lib/i18n";
import { agentName, canUseAgent, getAiSettings, isAiReady } from "@/lib/ai/settings";
import { ShellFrame, type NavKey } from "@/components/ShellFrame";

/**
 * Authenticated app layout: sidebar (desktop) / drawer (mobile) + top bar.
 * `title` is the page heading shown in the top bar, `crumbs` the breadcrumb
 * before it. `wide` removes the max width and padding (board page).
 */
export async function AppShell({
  children,
  active,
  wide,
  title,
  crumbs,
}: {
  children: React.ReactNode;
  active?: NavKey;
  wide?: boolean;
  title?: string;
  crumbs?: { href: string; label: string }[];
}) {
  const user = await getSessionUser();
  if (!user) return null;

  const locale = getServerLocale();
  const [recent, ai] = await Promise.all([
    prisma.board.findMany({
    where: { OR: [{ ownerId: user.id }, { members: { some: { userId: user.id } } }] },
    orderBy: { updatedAt: "desc" },
    take: 5,
    select: { id: true, name: true, type: true },
    }),
    getAiSettings(),
  ]);
  // The AI agent's window, for the people the admin gave access to (once it is configured).
  const agent = canUseAgent(user, ai) && isAiReady(ai) ? { name: agentName(ai, getTranslator(locale)("ai.defaultName")) } : null;

  return (
    <I18nProvider locale={locale}>
      <ShellFrame
        user={{ id: user.id, displayName: user.displayName, avatarUrl: user.avatarUrl, isAdmin: user.globalRole === "ADMIN" }}
        agent={agent}
        recent={recent}
        active={active}
        wide={wide}
        title={title}
        crumbs={crumbs}
      >
        {children}
      </ShellFrame>
    </I18nProvider>
  );
}
