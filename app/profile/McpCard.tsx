"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Plug, Plus } from "lucide-react";
import { useConfirm } from "@/components/Confirm";
import { useToast } from "@/components/Toast";
import { api, apiDelete, apiPost } from "@/lib/client-api";
import { useI18n } from "@/lib/i18n/client";
import { timeAgo } from "@/lib/format";

type Connection = { id: string; kind: "oauth" | "token"; label: string; prefix: string | null; lastUsedAt: string | null; createdAt: string };
type State = { enabled: boolean; url: string; connections: Connection[] };

/** Connect Claude (or another MCP client) to this account, see the connections, revoke them. */
export function McpCard() {
  const { t, locale } = useI18n();
  const toast = useToast();
  const confirm = useConfirm();
  const [state, setState] = useState<State | null>(null);
  const [label, setLabel] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setState(await api<State>("/api/me/mcp"));
    } catch (e) {
      toast.error(e);
    }
  }, [toast]);

  useEffect(() => {
    load();
  }, [load]);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const { raw } = await apiPost<{ raw: string }>("/api/me/mcp", { label: label.trim() || "Claude Code" });
      setCreated(raw);
      setLabel("");
      await load();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(c: Connection) {
    const ok = await confirm({ title: t("mcp.profile.revokeConfirm", { name: c.label }), message: t("mcp.profile.revokeHint"), danger: true, confirm: t("mcp.profile.revoke") });
    if (!ok) return;
    try {
      await apiDelete(`/api/me/mcp/${c.id}`);
      setState((s) => (s ? { ...s, connections: s.connections.filter((x) => x.id !== c.id) } : s));
    } catch (err) {
      toast.error(err);
    }
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
    } catch {
      /* clipboard blocked (http): the text stays selectable */
    }
  }

  const CopyButton = ({ text }: { text: string }) => (
    <button type="button" className="btn-secondary btn-sm shrink-0" onClick={() => copy(text)} aria-label={t("profile.copy")}>
      {copied === text ? <Check size={14} /> : <Copy size={14} />} {copied === text ? t("profile.copied") : t("profile.copy")}
    </button>
  );
  const Code = ({ text }: { text: string }) => (
    <div className="flex items-start gap-2">
      <code className="block min-w-0 flex-1 select-all break-all rounded-lg bg-sunken px-2.5 py-2 font-mono text-[12.5px] text-fg">{text}</code>
      <CopyButton text={text} />
    </div>
  );

  return (
    <section className="panel p-5 md:p-6">
      <div className="mb-5 flex items-start gap-3">
        <span className="mt-0.5 text-muted">
          <Plug size={18} />
        </span>
        <div>
          <h3 className="text-[15px] font-semibold text-fg">{t("mcp.profile.title")}</h3>
          <p className="mt-0.5 text-sm text-muted">{t("mcp.profile.desc")}</p>
        </div>
      </div>

      {state === null ? (
        <p className="text-sm text-muted">{t("card.loading")}</p>
      ) : (
        <div className="space-y-5">
          {!state.enabled ? (
            <p className="rounded-xl border border-line bg-sunken px-3 py-2.5 text-sm text-muted">{t("mcp.profile.disabled")}</p>
          ) : (
            <>
              <div className="space-y-2">
                <p className="label">{t("mcp.profile.url")}</p>
                <Code text={state.url} />
                <p className="text-xs text-muted">{t("mcp.profile.claudeAi")}</p>
              </div>
              <div className="space-y-2">
                <p className="text-xs text-muted">{t("mcp.profile.claudeCodeOauth")}</p>
                <Code text={`claude mcp add --transport http kanby ${state.url}`} />
                <p className="text-xs text-muted">{t("mcp.profile.claudeCodeToken")}</p>
                <Code text={`claude mcp add --transport http kanby ${state.url} --header "Authorization: Bearer ${created ?? "kbm_…"}"`} />
              </div>

              <form onSubmit={create} className="flex flex-col gap-2 sm:flex-row">
                <input
                  className="input"
                  maxLength={80}
                  placeholder={t("mcp.profile.tokenPlaceholder")}
                  aria-label={t("mcp.profile.tokenPlaceholder")}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                />
                <button type="submit" disabled={busy} className="btn-primary shrink-0">
                  <Plus size={16} /> {t("mcp.profile.generate")}
                </button>
              </form>

              {created && (
                <div className="rounded-xl border border-accent/30 bg-accent-soft p-3">
                  <p className="text-sm font-medium text-accent-fg">{t("mcp.profile.copyNow")}</p>
                  <div className="mt-2">
                    <Code text={created} />
                  </div>
                  <button type="button" className="btn-ghost btn-sm mt-2" onClick={() => setCreated(null)}>
                    {t("profile.close")}
                  </button>
                </div>
              )}
            </>
          )}

          <div className="space-y-2">
            <p className="label">{t("mcp.profile.connections")}</p>
            <ul className="divide-y divide-line rounded-xl border border-line">
              {state.connections.length === 0 ? (
                <li className="px-3 py-4 text-sm text-muted">{t("mcp.profile.noConnections")}</li>
              ) : (
                state.connections.map((c) => (
                  <li key={c.id} className="flex items-center justify-between gap-3 px-3 py-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-fg">{c.label}</p>
                      <p className="text-xs text-muted">
                        {c.kind === "token" ? (
                          <>
                            {t("mcp.profile.kind.token")} · <code className="font-mono">kbm_{c.prefix}…</code>
                          </>
                        ) : (
                          t("mcp.profile.kind.oauth")
                        )}{" "}
                        · {t("mcp.profile.created", { when: timeAgo(c.createdAt, locale) })} · {t("profile.used")}{" "}
                        {c.lastUsedAt ? timeAgo(c.lastUsedAt, locale) : t("profile.never")}
                      </p>
                    </div>
                    <button type="button" onClick={() => revoke(c)} className="btn-danger btn-sm">
                      {t("mcp.profile.revoke")}
                    </button>
                  </li>
                ))
              )}
            </ul>
          </div>
        </div>
      )}
    </section>
  );
}
