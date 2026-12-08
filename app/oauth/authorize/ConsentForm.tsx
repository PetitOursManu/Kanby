"use client";

import { Check, ShieldAlert, X } from "lucide-react";
import { AuthShell, FormError } from "@/components/AuthShell";
import { useI18n } from "@/lib/i18n/client";

type Props =
  | { mode: "invalid"; error: string }
  | {
      mode: "consent" | "disabled";
      params: Record<string, string | undefined>;
      client: { name: string; host: string };
      account: { name: string; email: string };
    };

/** Allow / refuse an MCP client. A real form post: the server answers with a redirect to the client. */
export function ConsentForm(props: Props) {
  const { t } = useI18n();
  if (props.mode === "invalid") {
    return (
      <AuthShell title={t("mcp.consent.title")} subtitle={t("mcp.consent.invalidSubtitle")}>
        <FormError
          message={t(props.error === "unknown_client" ? "mcp.consent.unknownClient" : props.error === "bad_redirect_uri" ? "mcp.consent.badRedirect" : "mcp.consent.badRequest")}
        />
      </AuthShell>
    );
  }
  const hidden = Object.entries(props.params).map(([k, v]) => (v === undefined ? null : <input key={k} type="hidden" name={k} value={v} />));
  return (
    <AuthShell title={t("mcp.consent.title")} subtitle={t("mcp.consent.subtitle", { name: props.account.name, email: props.account.email })}>
      <form method="post" action="/api/oauth/authorize" className="space-y-4">
        {hidden}
        <div className="space-y-1">
          <p className="text-sm text-fg">{t("mcp.consent.client", { name: props.client.name })}</p>
          <p className="text-xs text-muted">{t("mcp.consent.host", { host: props.client.host })}</p>
        </div>
        {props.mode === "disabled" ? (
          <>
            <FormError message={t("mcp.consent.disabled")} />
            <button type="submit" name="decision" value="deny" className="btn-secondary w-full">
              <X size={16} /> {t("mcp.consent.back")}
            </button>
          </>
        ) : (
          <>
            <ul className="space-y-1.5 text-sm text-muted">
              <li>• {t("mcp.consent.canRead")}</li>
              <li>• {t("mcp.consent.canWrite")}</li>
              <li>• {t("mcp.consent.deletions")}</li>
              <li>• {t("mcp.consent.revoke")}</li>
            </ul>
            <p className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn-soft px-3 py-2 text-xs text-warn">
              <ShieldAlert size={14} className="mt-0.5 shrink-0" />
              {t("mcp.consent.trust")}
            </p>
            <div className="flex gap-2">
              <button type="submit" name="decision" value="deny" className="btn-secondary flex-1">
                <X size={16} /> {t("mcp.consent.deny")}
              </button>
              <button type="submit" name="decision" value="allow" className="btn-primary flex-1">
                <Check size={16} /> {t("mcp.consent.allow")}
              </button>
            </div>
          </>
        )}
      </form>
    </AuthShell>
  );
}
