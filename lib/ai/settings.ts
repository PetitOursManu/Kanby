/**
 * AI agent settings (admin page and admin in Kosmy Board) and access rules.
 *
 * One row in `AiSettings`. API keys stay on the server: the browser only
 * learns whether a key exists and where it comes from. A key set in the
 * environment (ANTHROPIC_API_KEY…) wins over the one saved from the admin page.
 */
import type { Prisma, User } from "@prisma/client";
import { prisma } from "@/lib/prisma";

export const PROVIDERS = ["anthropic", "openrouter", "openai", "mistral", "ollama"] as const;
export type Provider = (typeof PROVIDERS)[number];
export const ACCESS_MODES = ["all", "selected", "none"] as const;
export type AccessMode = (typeof ACCESS_MODES)[number];
export const EFFORTS = ["low", "medium", "high"] as const;
export type Effort = (typeof EFFORTS)[number];

export const PROVIDER_LABELS: Record<Provider, string> = {
  anthropic: "Claude (Anthropic)",
  openrouter: "OpenRouter",
  openai: "OpenAI",
  mistral: "Mistral",
  ollama: "Ollama",
};

export const KEY_ENV: Record<Provider, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  openai: "OPENAI_API_KEY",
  mistral: "MISTRAL_API_KEY",
  ollama: "OLLAMA_API_KEY",
};
export const OLLAMA_URL_ENV = "OLLAMA_BASE_URL";
export const DEFAULT_OLLAMA_URL = "http://localhost:11434/v1";

/** Claude models offered in the list (any other model name can be typed). */
export const CLAUDE_MODELS = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
  { id: "claude-fable-5-2", name: "Claude Fable 5.2" },
];

export const DEFAULT_MODELS: Record<Provider, string> = {
  anthropic: "claude-opus-5-5",
  openrouter: "",
  openai: "",
  mistral: "mistral-large-latest",
  ollama: "",
};

export const LIMITS_AI = { name: 60, instructions: 4000, model: 120, key: 500, url: 500 } as const;
const MODEL_RE = /^[\w.:/@-]{1,120}$/;

export type AiSettingsData = {
  enabled: boolean;
  name: string;
  access: AccessMode;
  provider: Provider;
  models: Record<Provider, string>;
  keys: Record<Provider, string>;
  ollamaUrl: string;
  fallbackProvider: Provider | "";
  fallbackModel: string;
  effort: Effort;
  instructions: string;
  allowDelete: boolean;
  allowAdmin: boolean;
};

export function defaultAiSettings(): AiSettingsData {
  return {
    enabled: true,
    name: "",
    access: "selected",
    provider: "anthropic",
    models: { ...DEFAULT_MODELS },
    keys: { anthropic: "", openrouter: "", openai: "", mistral: "", ollama: "" },
    ollamaUrl: "",
    fallbackProvider: "",
    fallbackModel: "",
    effort: "medium",
    instructions: "",
    allowDelete: true,
    allowAdmin: true,
  };
}

const isProvider = (v: unknown): v is Provider => typeof v === "string" && (PROVIDERS as readonly string[]).includes(v);

function strings(json: unknown): Partial<Record<Provider, string>> {
  const out: Partial<Record<Provider, string>> = {};
  if (json && typeof json === "object" && !Array.isArray(json)) {
    for (const [k, v] of Object.entries(json)) if (isProvider(k) && typeof v === "string") out[k] = v;
  }
  return out;
}

/** Saved settings (defaults when nothing was saved, or the table does not exist yet). */
export async function getAiSettings(): Promise<AiSettingsData> {
  const base = defaultAiSettings();
  let row: Awaited<ReturnType<typeof prisma.aiSettings.findUnique>> = null;
  try {
    row = await prisma.aiSettings.findUnique({ where: { id: 1 } });
  } catch {
    /* migration not applied yet */
  }
  if (!row) return base;
  return {
    enabled: row.enabled,
    name: row.name,
    access: (ACCESS_MODES as readonly string[]).includes(row.access) ? (row.access as AccessMode) : "selected",
    provider: isProvider(row.provider) ? row.provider : "anthropic",
    models: { ...base.models, ...strings(row.models) },
    keys: { ...base.keys, ...strings(row.keys) },
    ollamaUrl: row.ollamaUrl,
    fallbackProvider: isProvider(row.fallbackProvider) ? row.fallbackProvider : "",
    fallbackModel: row.fallbackModel,
    effort: (EFFORTS as readonly string[]).includes(row.effort) ? (row.effort as Effort) : "medium",
    instructions: row.instructions,
    allowDelete: row.allowDelete,
    allowAdmin: row.allowAdmin,
  };
}

const envKey = (p: Provider) => (process.env[KEY_ENV[p]] ?? "").trim();
/** The key used for a provider: environment first, then the saved one. */
export const keyFor = (s: AiSettingsData, p: Provider) => envKey(p) || s.keys[p] || "";

/** Base address of the Ollama server, always ending with /v1. */
export function ollamaBaseUrl(s: AiSettingsData): string {
  const raw = ((process.env[OLLAMA_URL_ENV] ?? "").trim() || s.ollamaUrl.trim() || DEFAULT_OLLAMA_URL).replace(/\/+$/, "");
  return /\/v1$/.test(raw) ? raw : `${raw}/v1`;
}

/** Ollama needs no key: an address is enough. */
const hasCredentials = (s: AiSettingsData, p: Provider) => p === "ollama" || Boolean(keyFor(s, p));

/** Enabled, with a key and a model for the main provider. */
export function isAiReady(s: AiSettingsData): boolean {
  return s.enabled && hasCredentials(s, s.provider) && Boolean(s.models[s.provider]);
}

/** Can this user talk to the agent? (Whether it is configured is checked separately.) */
export function canUseAgent(user: Pick<User, "active" | "aiAccess">, s: AiSettingsData): boolean {
  if (!user.active || !s.enabled) return false;
  if (s.access === "all") return true;
  if (s.access === "selected") return user.aiAccess;
  return false;
}

/** The agent's display name (the saved one, else the default of the language). */
export const agentName = (s: AiSettingsData, fallback: string) => s.name.trim() || fallback;

/** What the browser may see: never a key, only whether one exists and where it comes from. */
export function publicAiSettings(s: AiSettingsData) {
  const { keys: _keys, ...rest } = s;
  void _keys;
  const keys = Object.fromEntries(
    PROVIDERS.map((p) => [p, { set: Boolean(keyFor(s, p)), source: envKey(p) ? "env" : s.keys[p] ? "settings" : null, variable: KEY_ENV[p] }]),
  ) as Record<Provider, { set: boolean; source: "env" | "settings" | null; variable: string }>;
  return {
    ...rest,
    keys,
    ollamaUrlEnv: Boolean((process.env[OLLAMA_URL_ENV] ?? "").trim()),
    ollamaUrlEffective: ollamaBaseUrl(s),
    ready: isAiReady(s),
    claudeModels: CLAUDE_MODELS,
  };
}
export type PublicAiSettings = ReturnType<typeof publicAiSettings>;

export type AiSettingsInput = {
  enabled?: unknown;
  name?: unknown;
  access?: unknown;
  provider?: unknown;
  models?: unknown;
  /** A string sets the key, "" or null removes it, absent keeps it. */
  keys?: unknown;
  ollamaUrl?: unknown;
  fallbackProvider?: unknown;
  fallbackModel?: unknown;
  effort?: unknown;
  instructions?: unknown;
  allowDelete?: unknown;
  allowAdmin?: unknown;
};

/** Error codes are i18n keys under `ai.settingsError.`. */
export type SaveAiResult = { ok: true; value: AiSettingsData } | { ok: false; error: string };

export async function saveAiSettings(input: AiSettingsInput): Promise<SaveAiResult> {
  const s = await getAiSettings();
  const fail = (error: string): SaveAiResult => ({ ok: false, error });

  for (const k of ["enabled", "allowDelete", "allowAdmin"] as const) {
    if (input[k] === undefined) continue;
    if (typeof input[k] !== "boolean") return fail("invalid");
    s[k] = input[k] as boolean;
  }
  if (input.name !== undefined) {
    if (typeof input.name !== "string" || input.name.trim().length > LIMITS_AI.name) return fail("name");
    s.name = input.name.trim();
  }
  if (input.access !== undefined) {
    if (!(ACCESS_MODES as readonly unknown[]).includes(input.access)) return fail("access");
    s.access = input.access as AccessMode;
  }
  if (input.provider !== undefined) {
    if (!isProvider(input.provider)) return fail("provider");
    s.provider = input.provider;
  }
  if (input.effort !== undefined) {
    if (!(EFFORTS as readonly unknown[]).includes(input.effort)) return fail("effort");
    s.effort = input.effort as Effort;
  }
  if (input.instructions !== undefined) {
    if (typeof input.instructions !== "string" || input.instructions.length > LIMITS_AI.instructions) return fail("instructions");
    s.instructions = input.instructions.trim();
  }
  if (input.models !== undefined) {
    if (!input.models || typeof input.models !== "object" || Array.isArray(input.models)) return fail("invalid");
    for (const [p, v] of Object.entries(input.models)) {
      if (!isProvider(p)) continue;
      const m = typeof v === "string" ? v.trim() : "";
      if (m && !MODEL_RE.test(m)) return fail("model");
      s.models[p] = m;
    }
  }
  if (input.keys !== undefined) {
    if (!input.keys || typeof input.keys !== "object" || Array.isArray(input.keys)) return fail("invalid");
    for (const [p, v] of Object.entries(input.keys)) {
      if (!isProvider(p) || v === undefined) continue;
      const key = v === null ? "" : typeof v === "string" ? v.trim() : null;
      if (key === null || key.length > LIMITS_AI.key || /\s/.test(key)) return fail("key");
      s.keys[p] = key;
    }
  }
  if (input.ollamaUrl !== undefined) {
    const url = typeof input.ollamaUrl === "string" ? input.ollamaUrl.trim() : null;
    if (url === null || url.length > LIMITS_AI.url) return fail("url");
    if (url) {
      try {
        const u = new URL(url);
        if (u.protocol !== "http:" && u.protocol !== "https:") return fail("url");
      } catch {
        return fail("url");
      }
    }
    s.ollamaUrl = url;
  }
  if (input.fallbackProvider !== undefined) {
    if (input.fallbackProvider !== "" && input.fallbackProvider !== null && !isProvider(input.fallbackProvider)) return fail("provider");
    s.fallbackProvider = (input.fallbackProvider || "") as Provider | "";
  }
  if (input.fallbackModel !== undefined) {
    const m = typeof input.fallbackModel === "string" ? input.fallbackModel.trim() : null;
    if (m === null || (m && !MODEL_RE.test(m))) return fail("model");
    s.fallbackModel = m;
  }

  const data = {
    enabled: s.enabled,
    name: s.name,
    access: s.access,
    provider: s.provider,
    models: s.models as Prisma.InputJsonValue,
    keys: s.keys as Prisma.InputJsonValue,
    ollamaUrl: s.ollamaUrl,
    fallbackProvider: s.fallbackProvider,
    fallbackModel: s.fallbackModel,
    effort: s.effort,
    instructions: s.instructions,
    allowDelete: s.allowDelete,
    allowAdmin: s.allowAdmin,
  };
  await prisma.aiSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
  return { ok: true, value: s };
}

/** Everything needed to call one model. */
export type ModelConfig = {
  provider: Provider;
  model: string;
  key: string;
  /** OpenAI-compatible providers. */
  baseUrl: string;
  effort: Effort;
};

const BASE_URLS: Record<Exclude<Provider, "anthropic" | "ollama">, string> = {
  openrouter: "https://openrouter.ai/api/v1",
  openai: "https://api.openai.com/v1",
  mistral: "https://api.mistral.ai/v1",
};

export function baseUrlFor(s: AiSettingsData, p: Provider): string {
  if (p === "anthropic") return process.env.KANBY_ANTHROPIC_URL || "";
  if (p === "ollama") return ollamaBaseUrl(s);
  return process.env[`KANBY_${p.toUpperCase()}_URL`] || BASE_URLS[p];
}

export function modelConfig(s: AiSettingsData, provider: Provider, model: string): ModelConfig | null {
  if (!model || !hasCredentials(s, provider)) return null;
  return { provider, model, key: keyFor(s, provider), baseUrl: baseUrlFor(s, provider), effort: s.effort };
}

/** Main model, then the fallback when it is complete and different. */
export function modelChain(s: AiSettingsData): ModelConfig[] {
  const main = modelConfig(s, s.provider, s.models[s.provider]);
  if (!main) return [];
  const chain = [main];
  if (s.fallbackProvider && s.fallbackModel && !(s.fallbackProvider === main.provider && s.fallbackModel === main.model)) {
    const fb = modelConfig(s, s.fallbackProvider, s.fallbackModel);
    if (fb) chain.push(fb);
  }
  return chain;
}
