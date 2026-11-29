"use client";

import { useState } from "react";
import { Loader2, PlugZap, RefreshCw } from "lucide-react";
import { ApiError, api, apiPatch, apiPost } from "@/lib/client-api";
import { cn } from "@/lib/utils";
import { useI18n } from "@/lib/i18n/client";
import type { PublicAiSettings } from "@/lib/ai/settings";

type Provider = PublicAiSettings["provider"];
const PROVIDERS: Provider[] = ["anthropic", "openrouter", "openai", "mistral", "ollama"];
const PROVIDER_LABELS: Record<Provider, string> = {
  anthropic: "Claude (Anthropic)",
  openrouter: "OpenRouter",
  openai: "OpenAI",
  mistral: "Mistral",
  ollama: "Ollama",
};

function Switch({ checked, onChange, labelledBy, disabled }: { checked: boolean; onChange: (v: boolean) => void; labelledBy: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn("relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-60", checked ? "bg-accent" : "bg-line-strong")}
    >
      <span className={cn("inline-block h-5 w-5 rounded-full bg-white shadow transition-transform", checked ? "translate-x-[22px]" : "translate-x-0.5")} />
    </button>
  );
}

/** Model name, with the provider's list as suggestions (loaded on demand). */
function ModelField({ id, provider, value, onChange, claudeModels }: { id: string; provider: Provider; value: string; onChange: (v: string) => void; claudeModels: { id: string; name: string }[] }) {
  const { t } = useI18n();
  const [models, setModels] = useState<{ id: string; name: string }[] | null>(provider === "anthropic" ? claudeModels : null);
  const [loadedFor, setLoadedFor] = useState<Provider>(provider);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = loadedFor === provider ? models : provider === "anthropic" ? claudeModels : null;

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const r = await api<{ models: { id: string; name: string }[] }>(`/api/admin/ai/models?provider=${provider}`);
      setModels(r.models);
      setLoadedFor(provider);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t("ai.error.unexpected"));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div>
      <div className="flex gap-2">
        <input
          id={id}
          className="input font-mono"
          list={`${id}-list`}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={t(`ai.admin.modelPlaceholder.${provider}`)}
          autoComplete="off"
          maxLength={120}
        />
        {provider !== "anthropic" && (
          <button type="button" className="btn-secondary shrink-0" onClick={load} disabled={loading} title={t("ai.admin.loadModels")}>
            {loading ? <Loader2 size={15} className="animate-spin" /> : <RefreshCw size={15} />}
            <span className="hidden sm:inline">{t("ai.admin.loadModels")}</span>
          </button>
        )}
      </div>
      <datalist id={`${id}-list`}>
        {list?.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
      </datalist>
      {error ? (
        <p className="hint text-danger">{error}</p>
      ) : list && provider !== "anthropic" ? (
        <p className="hint">{t("ai.admin.modelsLoaded", { count: list.length })}</p>
      ) : null}
    </div>
  );
}

function KeyField({ provider, info, value, onChange, onRemove }: { provider: Provider; info: PublicAiSettings["keys"][Provider]; value: string; onChange: (v: string) => void; onRemove: () => void }) {
  const { t } = useI18n();
  const id = `ai-key-${provider}`;
  return (
    <div>
      <label className="label" htmlFor={id}>
        {t(provider === "ollama" ? "ai.admin.keyOptional" : "ai.admin.key", { provider: PROVIDER_LABELS[provider] })}
      </label>
      {info.source === "env" ? (
        <p className="rounded-lg border border-line bg-sunken px-3 py-2 text-sm text-muted">{t("ai.admin.keyFromEnv", { variable: info.variable })}</p>
      ) : (
        <div className="flex gap-2">
          <input
            id={id}
            type="password"
            className="input font-mono"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={info.set ? t("ai.admin.keyKeep") : t("ai.admin.keyPlaceholder")}
            autoComplete="new-password"
            maxLength={500}
          />
          {info.set && (
            <button type="button" className="btn-ghost shrink-0" onClick={onRemove}>
              {t("ai.admin.keyRemove")}
            </button>
          )}
        </div>
      )}
      {info.source !== "env" && <p className="hint">{t("ai.admin.keyHint", { variable: info.variable })}</p>}
    </div>
  );
}

export function AiSettingsCard({ initial, onSaved }: { initial: PublicAiSettings; onSaved?: (s: PublicAiSettings) => void }) {
  const { t } = useI18n();
  const [saved, setSaved] = useState(initial);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [name, setName] = useState(initial.name);
  const [access, setAccess] = useState(initial.access);
  const [provider, setProvider] = useState<Provider>(initial.provider);
  const [models, setModels] = useState(initial.models);
  const [keys, setKeys] = useState<Partial<Record<Provider, string | null>>>({});
  const [ollamaUrl, setOllamaUrl] = useState(initial.ollamaUrl);
  const [fallbackProvider, setFallbackProvider] = useState<Provider | "">(initial.fallbackProvider);
  const [fallbackModel, setFallbackModel] = useState(initial.fallbackModel);
  const [effort, setEffort] = useState(initial.effort);
  const [instructions, setInstructions] = useState(initial.instructions);
  const [allowDelete, setAllowDelete] = useState(initial.allowDelete);
  const [allowAdmin, setAllowAdmin] = useState(initial.allowAdmin);
  const [busy, setBusy] = useState<null | "save" | "test">(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const keyProviders = [...new Set([provider, ...(fallbackProvider ? [fallbackProvider] : [])])];
  const usesOllama = provider === "ollama" || fallbackProvider === "ollama";

  async function save(): Promise<boolean> {
    setBusy("save");
    setMsg(null);
    try {
      const { settings } = await apiPatch<{ settings: PublicAiSettings }>("/api/admin/ai", {
        enabled,
        name,
        access,
        provider,
        models,
        ...(Object.keys(keys).length ? { keys } : {}),
        ollamaUrl,
        fallbackProvider,
        fallbackModel: fallbackProvider ? fallbackModel : "",
        effort,
        instructions,
        allowDelete,
        allowAdmin,
      });
      setSaved(settings);
      onSaved?.(settings);
      setKeys({});
      setMsg({ ok: true, text: settings.ready ? t("ai.admin.saved") : t("ai.admin.savedNotReady") });
      return true;
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : t("ai.error.unexpected") });
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function test() {
    if (!(await save())) return;
    setBusy("test");
    try {
      const r = await apiPost<{ message: string }>("/api/admin/ai/test");
      setMsg({ ok: true, text: r.message });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : t("ai.error.unexpected") });
    } finally {
      setBusy(null);
    }
  }

  const status = !saved.enabled ? "off" : saved.ready ? "ready" : "incomplete";

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <section className="panel p-5">
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <h3 id="ai-enabled-title" className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-fg">
              {t("ai.admin.title")}
              <span className={cn("badge", status === "ready" ? "bg-accent-soft text-accent-fg" : status === "off" ? "bg-sunken text-muted" : "bg-warn-soft text-warn")}>
                {t(`ai.admin.status.${status}`)}
              </span>
            </h3>
            <p className="mt-1 text-sm text-muted">{t("ai.admin.desc")}</p>
          </div>
          <Switch checked={enabled} onChange={setEnabled} labelledBy="ai-enabled-title" />
        </div>
      </section>

      <section className="panel space-y-4 p-5">
        <h4 className="text-sm font-semibold text-fg">{t("ai.admin.accessTitle")}</h4>
        <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label={t("ai.admin.accessTitle")}>
          {(["all", "selected", "none"] as const).map((mode) => (
            <label
              key={mode}
              className={cn("flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-sm", access === mode ? "border-accent bg-accent-soft/50" : "border-line hover:bg-hover")}
            >
              <input type="radio" name="ai-access" className="mt-0.5 accent-[rgb(var(--accent))]" checked={access === mode} onChange={() => setAccess(mode)} />
              <span>
                <span className="block font-medium text-fg">{t(`ai.admin.access.${mode}`)}</span>
                <span className="block text-xs text-muted">{t(`ai.admin.access.${mode}Hint`)}</span>
              </span>
            </label>
          ))}
        </div>
        <div className="max-w-sm">
          <label className="label" htmlFor="ai-name">
            {t("ai.admin.name")}
          </label>
          <input id="ai-name" className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder={t("ai.defaultName")} />
        </div>
      </section>

      <section className="panel space-y-4 p-5">
        <h4 className="text-sm font-semibold text-fg">{t("ai.admin.modelTitle")}</h4>
        <div className="grid gap-4 lg:grid-cols-2">
          <div>
            <label className="label" htmlFor="ai-provider">
              {t("ai.admin.provider")}
            </label>
            <select id="ai-provider" className="input" value={provider} onChange={(e) => setProvider(e.target.value as Provider)}>
              {PROVIDERS.map((p) => (
                <option key={p} value={p}>
                  {PROVIDER_LABELS[p]}
                </option>
              ))}
            </select>
            <p className="hint">{t(`ai.admin.providerHint.${provider}`)}</p>
          </div>
          <div>
            <label className="label" htmlFor="ai-model">
              {t("ai.admin.model")}
            </label>
            <ModelField
              key={provider}
              id="ai-model"
              provider={provider}
              value={models[provider] ?? ""}
              onChange={(v) => setModels((m) => ({ ...m, [provider]: v }))}
              claudeModels={initial.claudeModels}
            />
          </div>
          {provider === "anthropic" && (
            <div>
              <label className="label" htmlFor="ai-effort">
                {t("ai.admin.effort")}
              </label>
              <select id="ai-effort" className="input" value={effort} onChange={(e) => setEffort(e.target.value as typeof effort)}>
                {(["low", "medium", "high"] as const).map((x) => (
                  <option key={x} value={x}>
                    {t(`ai.admin.effort.${x}`)}
                  </option>
                ))}
              </select>
              <p className="hint">{t("ai.admin.effortHint")}</p>
            </div>
          )}
        </div>

        <div className="grid gap-4 border-t border-line pt-4 lg:grid-cols-2">
          <div>
            <label className="label" htmlFor="ai-fallback-provider">
              {t("ai.admin.fallback")}
            </label>
            <select id="ai-fallback-provider" className="input" value={fallbackProvider} onChange={(e) => setFallbackProvider(e.target.value as Provider | "")}>
              <option value="">{t("ai.admin.fallbackNone")}</option>
              {PROVIDERS.map((p) => (
                <option key={p} value={p}>
                  {PROVIDER_LABELS[p]}
                </option>
              ))}
            </select>
            <p className="hint">{t("ai.admin.fallbackHint")}</p>
          </div>
          {fallbackProvider && (
            <div>
              <label className="label" htmlFor="ai-fallback-model">
                {t("ai.admin.fallbackModel")}
              </label>
              <ModelField key={`fb-${fallbackProvider}`} id="ai-fallback-model" provider={fallbackProvider} value={fallbackModel} onChange={setFallbackModel} claudeModels={initial.claudeModels} />
            </div>
          )}
        </div>

        <div className="grid gap-4 border-t border-line pt-4 lg:grid-cols-2">
          {keyProviders.map((p) => (
            <KeyField
              key={p}
              provider={p}
              info={saved.keys[p]}
              value={typeof keys[p] === "string" ? (keys[p] as string) : ""}
              onChange={(v) => setKeys((k) => ({ ...k, [p]: v }))}
              onRemove={() => setKeys((k) => ({ ...k, [p]: null }))}
            />
          ))}
          {keyProviders.some((p) => keys[p] === null) && <p className="text-sm text-warn lg:col-span-2">{t("ai.admin.keyWillBeRemoved")}</p>}
          {usesOllama && (
            <div>
              <label className="label" htmlFor="ai-ollama-url">
                {t("ai.admin.ollamaUrl")}
              </label>
              {saved.ollamaUrlEnv ? (
                <p className="rounded-lg border border-line bg-sunken px-3 py-2 font-mono text-sm text-muted">{saved.ollamaUrlEffective}</p>
              ) : (
                <input id="ai-ollama-url" className="input font-mono" value={ollamaUrl} onChange={(e) => setOllamaUrl(e.target.value)} placeholder="http://localhost:11434" maxLength={500} />
              )}
              <p className="hint">{saved.ollamaUrlEnv ? t("ai.admin.ollamaUrlEnv") : t("ai.admin.ollamaUrlHint")}</p>
            </div>
          )}
        </div>
      </section>

      <section className="panel space-y-4 p-5">
        <h4 className="text-sm font-semibold text-fg">{t("ai.admin.behaviorTitle")}</h4>
        <label className="flex items-start gap-2 text-sm text-fg">
          <input type="checkbox" checked={allowDelete} onChange={(e) => setAllowDelete(e.target.checked)} className="mt-0.5 h-4 w-4 accent-[rgb(var(--accent))]" />
          <span>
            {t("ai.admin.allowDelete")}
            <span className="mt-0.5 block text-xs text-muted">{t("ai.admin.allowDeleteHint")}</span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm text-fg">
          <input type="checkbox" checked={allowAdmin} onChange={(e) => setAllowAdmin(e.target.checked)} className="mt-0.5 h-4 w-4 accent-[rgb(var(--accent))]" />
          <span>
            {t("ai.admin.allowAdmin")}
            <span className="mt-0.5 block text-xs text-muted">{t("ai.admin.allowAdminHint")}</span>
          </span>
        </label>
        <div>
          <label className="label" htmlFor="ai-instructions">
            {t("ai.admin.instructions")}
          </label>
          <textarea
            id="ai-instructions"
            className="input min-h-[96px]"
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            maxLength={4000}
            placeholder={t("ai.admin.instructionsPlaceholder")}
          />
          <p className="hint">{t("ai.admin.instructionsHint")}</p>
        </div>
      </section>

      {msg && (
        <p role="status" className={cn("text-sm", msg.ok ? "text-accent-fg" : "text-danger")}>
          {msg.text}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className="btn-primary" disabled={busy !== null}>
          {busy === "save" && <Loader2 size={15} className="animate-spin" />}
          {t("ai.admin.save")}
        </button>
        <button type="button" className="btn-secondary" onClick={test} disabled={busy !== null}>
          {busy === "test" ? <Loader2 size={15} className="animate-spin" /> : <PlugZap size={15} />}
          {t("ai.admin.test")}
        </button>
      </div>
    </form>
  );
}
