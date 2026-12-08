import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/session";
import { getServerLocale } from "@/lib/i18n/server";
import { I18nProvider } from "@/lib/i18n/client";
import { mayUseMcp } from "@/lib/mcp/access";
import { AUTHORIZE_PARAMS, validateAuthorize, type AuthorizeParams } from "@/lib/mcp/oauth";
import { baseFrom, mcpUrl } from "@/lib/mcp/urls";
import { ConsentForm } from "./ConsentForm";

export const dynamic = "force-dynamic";

/**
 * OAuth authorization page of the MCP server: the person signs in to Kanby,
 * then allows (or refuses) the MCP client to act on their account.
 */
export default async function AuthorizePage({ searchParams }: { searchParams: Record<string, string | string[] | undefined> }) {
  const params: AuthorizeParams = {};
  for (const k of AUTHORIZE_PARAMS) {
    const v = searchParams[k];
    if (typeof v === "string") params[k] = v;
  }
  const h = headers();
  const base = baseFrom(h, `http://${h.get("host") || "localhost:3000"}`);
  const locale = getServerLocale();

  const check = await validateAuthorize(params, mcpUrl(base));
  // Any client can register itself: an invalid request is shown here, never
  // redirected automatically (no open redirect through Kanby).
  if (!check.ok) {
    return (
      <I18nProvider locale={locale}>
        <ConsentForm mode="invalid" error={check.error} />
      </I18nProvider>
    );
  }

  const user = await getSessionUser();
  if (!user) {
    const here = `/oauth/authorize?${new URLSearchParams(params as Record<string, string>).toString()}`;
    redirect(`/login?next=${encodeURIComponent(here)}`);
  }
  if (user.mustChangePwd) redirect("/profile?mustChange=1");

  const { value } = check;
  return (
    <I18nProvider locale={locale}>
      <ConsentForm
        mode={mayUseMcp(user) ? "consent" : "disabled"}
        params={params}
        client={{ name: value.client.name, host: new URL(value.redirectUri).host }}
        account={{ name: user.displayName, email: user.email }}
      />
    </I18nProvider>
  );
}
