"use client";

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { AnimatePresence, motion } from "framer-motion";
import { Check, CheckCircle2, Copy, Loader2, SendHorizontal, Sparkles, SquarePen, Trash2, X } from "lucide-react";
import { ApiError, apiPost } from "@/lib/client-api";
import { cn } from "@/lib/utils";
import { useI18n } from "@/lib/i18n/client";
import { KANBY_REFRESH_EVENT } from "@/lib/ai/events";

type Confirmation = { id: string; title: string; detail: string; state?: "pending" | "busy" | "done" | "cancelled" | "error"; result?: string };
type Reveal = { label: string; value: string };
type Msg = {
  role: "user" | "assistant";
  content: string;
  actions?: string[];
  confirmations?: Confirmation[];
  reveals?: Reveal[];
  /** Error shown in the thread, never sent back to the model. */
  error?: boolean;
};
type ChatReply = {
  reply: string;
  actions: string[];
  confirmations: Confirmation[];
  reveals: Reveal[];
  navigate: string | null;
  changed: boolean;
};

const MAX_SENT = 30;

/** The page the user is on, so "this board" / "this card" mean something to the agent. */
function pageContext() {
  const path = window.location.pathname;
  const board = /^\/boards\/([\w-]+)/.exec(path)?.[1];
  const card = new URLSearchParams(window.location.search).get("card") ?? undefined;
  return { path, boardId: board, cardId: board ? card : undefined };
}

/** Bold (**text**) inside a line. */
function inline(text: string) {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    /^\*\*[^*]+\*\*$/.test(part) ? <strong key={i} className="font-semibold">{part.slice(2, -2)}</strong> : <Fragment key={i}>{part}</Fragment>,
  );
}

/** A tiny, safe Markdown subset: paragraphs, "- " lists, **bold**. */
function Rich({ text }: { text: string }) {
  const blocks: React.ReactNode[] = [];
  let list: string[] = [];
  const flush = () => {
    if (!list.length) return;
    blocks.push(
      <ul key={`l${blocks.length}`} className="ml-4 list-disc space-y-0.5">
        {list.map((x, i) => <li key={i}>{inline(x)}</li>)}
      </ul>,
    );
    list = [];
  };
  for (const line of text.split("\n")) {
    const m = /^\s*(?:[-*•]|\d+\.)\s+(.*)$/.exec(line);
    if (m) {
      list.push(m[1]);
      continue;
    }
    flush();
    if (line.trim()) blocks.push(<p key={`p${blocks.length}`}>{inline(line.replace(/^#+\s*/, ""))}</p>);
  }
  flush();
  return <div className="space-y-1.5 break-words">{blocks}</div>;
}

function CopyButton({ value }: { value: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="icon-btn h-7 w-7"
      aria-label={copied ? t("ai.widget.copied") : t("ai.widget.copy")}
      title={copied ? t("ai.widget.copied") : t("ai.widget.copy")}
      onClick={() =>
        navigator.clipboard?.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        })
      }
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

export function AgentWidget({ name, userId }: { name: string; userId: string }) {
  const { t } = useI18n();
  const router = useRouter();
  const pathname = usePathname();
  const storageKey = `kanby.ai.${userId}`;
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const loaded = useRef(false);

  // The conversation survives page changes (this tab only). Temporary passwords are never stored.
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) || "null");
      if (Array.isArray(saved?.messages)) setMessages(saved.messages);
      if (saved?.open) setOpen(true);
    } catch {
      /* nothing saved */
    }
    loaded.current = true;
  }, [storageKey]);

  useEffect(() => {
    if (!loaded.current) return;
    const safe = messages.slice(-60).map(({ reveals, ...m }) => (reveals?.length ? { ...m, reveals: reveals.map((r) => ({ ...r, value: "" })) } : m));
    try {
      sessionStorage.setItem(storageKey, JSON.stringify({ messages: safe, open }));
    } catch {
      /* storage full or disabled */
    }
  }, [messages, open, storageKey]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, busy, open]);

  useEffect(() => {
    if (open) setTimeout(() => inputRef.current?.focus(), 50);
  }, [open]);

  // Escape closes the window when the focus is inside it.
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && panelRef.current?.contains(document.activeElement)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const refresh = useCallback(() => {
    window.dispatchEvent(new Event(KANBY_REFRESH_EVENT));
    router.refresh();
  }, [router]);

  async function send(text: string) {
    const content = text.trim();
    if (!content || busy) return;
    const next: Msg[] = [...messages, { role: "user", content }];
    setMessages(next);
    setInput("");
    setBusy(true);
    try {
      const sent = next.filter((m) => !m.error).slice(-MAX_SENT).map((m) => ({ role: m.role, content: m.content }));
      const r = await apiPost<ChatReply>("/api/ai/chat", { messages: sent, context: pageContext() });
      setMessages((list) => [
        ...list,
        {
          role: "assistant",
          content: r.reply,
          actions: r.actions,
          confirmations: r.confirmations.map((c) => ({ ...c, state: "pending" })),
          reveals: r.reveals,
        },
      ]);
      if (r.changed) refresh();
      if (r.navigate && r.navigate !== window.location.pathname + window.location.search) router.push(r.navigate);
    } catch (e) {
      setMessages((list) => [...list, { role: "assistant", content: e instanceof ApiError ? e.message : t("ai.error.unexpected"), error: true }]);
    } finally {
      setBusy(false);
    }
  }

  async function answer(msgIndex: number, c: Confirmation, accept: boolean) {
    const set = (patch: Partial<Confirmation>) =>
      setMessages((list) =>
        list.map((m, i) => (i === msgIndex ? { ...m, confirmations: m.confirmations?.map((x) => (x.id === c.id ? { ...x, ...patch } : x)) } : m)),
      );
    set({ state: "busy" });
    try {
      const r = await apiPost<{ done: boolean; message: string }>("/api/ai/confirm", { id: c.id, accept });
      set({ state: r.done ? "done" : "cancelled", result: r.message });
      // The open board reloads itself (and goes back to the list if it was the one deleted).
      if (r.done) refresh();
    } catch (e) {
      set({ state: "error", result: e instanceof ApiError ? e.message : t("ai.error.unexpected") });
    }
  }

  function reset() {
    setMessages([]);
    setInput("");
    inputRef.current?.focus();
  }

  const suggestions = [t("ai.widget.suggest1"), t("ai.widget.suggest2"), t("ai.widget.suggest3")];
  // Not on the widget page or the auth pages (the shell isn't there anyway).
  if (pathname?.startsWith("/widget")) return null;

  return (
    <>
      <AnimatePresence>
        {open && (
          <motion.div
            ref={panelRef}
            role="dialog"
            aria-label={name}
            initial={{ opacity: 0, y: 12, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 12, scale: 0.98 }}
            transition={{ duration: 0.16 }}
            className="fixed inset-x-2 bottom-2 top-16 z-40 flex flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-pop sm:inset-auto sm:bottom-20 sm:right-5 sm:h-[min(620px,calc(100dvh-7rem))] sm:w-[400px]"
          >
            <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-3">
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-accent-soft text-accent-fg">
                <Sparkles size={15} />
              </span>
              <p className="min-w-0 flex-1 truncate text-sm font-semibold text-fg">{name}</p>
              <button type="button" className="icon-btn" onClick={reset} disabled={busy || !messages.length} aria-label={t("ai.widget.newChat")} title={t("ai.widget.newChat")}>
                <SquarePen size={16} />
              </button>
              <button type="button" className="icon-btn" onClick={() => setOpen(false)} aria-label={t("common.close")} title={t("common.close")}>
                <X size={17} />
              </button>
            </header>

            <div ref={listRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3 text-[13.5px] leading-relaxed" aria-live="polite">
              {messages.length === 0 && (
                <div className="space-y-3 pt-2">
                  <p className="text-muted">{t("ai.widget.hello", { name })}</p>
                  <div className="flex flex-col items-start gap-1.5">
                    {suggestions.map((s) => (
                      <button key={s} type="button" onClick={() => send(s)} className="rounded-lg border border-line px-2.5 py-1.5 text-left text-[13px] text-fg hover:bg-hover">
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {messages.map((m, i) =>
                m.role === "user" ? (
                  <div key={i} className="flex justify-end">
                    <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-accent px-3 py-2 text-on-accent">{m.content}</div>
                  </div>
                ) : (
                  <div key={i} className="max-w-[92%] space-y-2">
                    <div className={cn("rounded-2xl rounded-bl-md px-3 py-2", m.error ? "bg-danger-soft text-danger" : "bg-sunken text-fg")}>
                      <Rich text={m.content} />
                    </div>

                    {!!m.actions?.length && (
                      <ul className="space-y-0.5 pl-1 text-[12.5px] text-muted">
                        {m.actions.map((a, j) => (
                          <li key={j} className="flex items-start gap-1.5">
                            <CheckCircle2 size={13} className="mt-[3px] shrink-0 text-accent" />
                            <span>{a}</span>
                          </li>
                        ))}
                      </ul>
                    )}

                    {m.confirmations?.map((c) => (
                      <div key={c.id} className="rounded-xl border border-danger/30 bg-surface p-3">
                        <p className="flex items-center gap-1.5 text-[13px] font-semibold text-fg">
                          <Trash2 size={14} className="text-danger" /> {c.title}
                        </p>
                        <p className="mt-1 text-[12.5px] text-muted">{c.detail}</p>
                        {c.state === "pending" || c.state === "busy" ? (
                          <div className="mt-2.5 flex gap-2">
                            <button type="button" className="btn-danger btn-sm" disabled={c.state === "busy"} onClick={() => answer(i, c, true)}>
                              {c.state === "busy" ? <Loader2 size={14} className="animate-spin" /> : null}
                              {t("ai.widget.confirm")}
                            </button>
                            <button type="button" className="btn-ghost btn-sm" disabled={c.state === "busy"} onClick={() => answer(i, c, false)}>
                              {t("common.cancel")}
                            </button>
                          </div>
                        ) : (
                          <p className={cn("mt-2 text-[12.5px] font-medium", c.state === "done" ? "text-accent-fg" : c.state === "error" ? "text-danger" : "text-muted")}>
                            {c.result}
                          </p>
                        )}
                      </div>
                    ))}

                    {m.reveals?.map((r, j) => (
                      <div key={j} className="rounded-xl border border-line bg-surface p-3">
                        <p className="text-[12.5px] font-medium text-fg">{r.label}</p>
                        {r.value ? (
                          <>
                            <div className="mt-1.5 flex items-center gap-1.5">
                              <code className="flex-1 break-all rounded-lg bg-sunken px-2.5 py-1.5 font-mono text-[12.5px] text-fg">{r.value}</code>
                              <CopyButton value={r.value} />
                            </div>
                            <p className="mt-1 text-[11.5px] text-faint">{t("ai.widget.revealHint")}</p>
                          </>
                        ) : (
                          <p className="mt-1 text-[11.5px] text-faint">{t("ai.widget.revealGone")}</p>
                        )}
                      </div>
                    ))}
                  </div>
                ),
              )}

              {busy && (
                <div className="flex items-center gap-2 text-[13px] text-muted">
                  <Loader2 size={14} className="animate-spin" /> {t("ai.widget.thinking")}
                </div>
              )}
            </div>

            <form
              className="flex shrink-0 items-end gap-2 border-t border-line p-2.5"
              onSubmit={(e) => {
                e.preventDefault();
                send(input);
              }}
            >
              <textarea
                ref={inputRef}
                rows={1}
                value={input}
                maxLength={12000}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    send(input);
                  }
                }}
                placeholder={t("ai.widget.placeholder")}
                aria-label={t("ai.widget.placeholder")}
                className="input max-h-32 min-h-[38px] resize-none py-2"
                style={{ height: Math.min(128, 38 + Math.max(0, input.split("\n").length - 1) * 20) }}
              />
              <button type="submit" className="btn-primary h-[38px] w-[38px] shrink-0 px-0" disabled={busy || !input.trim()} aria-label={t("ai.widget.send")} title={t("ai.widget.send")}>
                <SendHorizontal size={16} />
              </button>
            </form>
          </motion.div>
        )}
      </AnimatePresence>

      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label={open ? t("ai.widget.close") : t("ai.widget.open", { name })}
        title={open ? t("ai.widget.close") : name}
        className={cn(
          "fixed bottom-4 right-4 z-40 flex h-12 w-12 items-center justify-center rounded-full bg-accent text-on-accent shadow-pop transition-transform hover:scale-105 hover:bg-accent-hover sm:bottom-5 sm:right-5",
          open && "max-sm:hidden",
        )}
      >
        {open ? <X size={20} /> : <Sparkles size={20} />}
      </button>
    </>
  );
}
