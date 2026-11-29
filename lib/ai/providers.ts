/**
 * Talking to the AI providers.
 *
 * Claude goes through the official Anthropic SDK. OpenRouter, OpenAI, Mistral
 * and Ollama all speak the OpenAI "chat completions" format, so one client
 * covers them (only the address, the key and a few details differ).
 *
 * The conversation is kept in a neutral format (`Thread`) and translated for
 * the provider at each turn: that is what lets a message switch to the
 * fallback model halfway through.
 */
import crypto from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { CLAUDE_MODELS, PROVIDER_LABELS, type ModelConfig, type Provider } from "@/lib/ai/settings";

/* ---------- Errors ---------- */

/**
 * An error shown to the user. `key` is an i18n key (`ai.error.*`), translated
 * by the route in the user's language. Provider failures use 424 ("failed
 * dependency"): not 401, and not 502, which a reverse proxy may replace with
 * its own HTML page.
 */
export class AiError extends Error {
  constructor(
    public status: number,
    public key: string,
    public vars: Record<string, string | number> = {},
  ) {
    super(key);
  }
}
export const PROVIDER_ERROR = 424;

/* ---------- Neutral conversation format ---------- */

export type ToolCall = { id: string; name: string; args: Record<string, unknown> | null };
export type ToolResult = { id: string; text: string; error?: boolean };
export type RawTurn =
  | { provider: "anthropic"; model: string; content: Anthropic.ContentBlockParam[] }
  | { provider: Exclude<Provider, "anthropic">; model: string; message: Record<string, unknown> };
export type ThreadItem =
  | { kind: "message"; role: "user" | "assistant"; content: string }
  | { kind: "turn"; text: string; calls: ToolCall[]; raw?: RawTurn }
  | { kind: "results"; results: ToolResult[] };
export type Thread = ThreadItem[];

export type TurnResult = {
  text: string;
  calls: ToolCall[];
  raw: RawTurn;
  stop: "end" | "truncated" | "refusal" | "pause";
};

export type ToolSpec = { name: string; description: string; parameters: Record<string, unknown> };
/** The system prompt: a stable part (cached) and a part that changes with the page. */
export type SystemPrompt = { stable: string; dynamic: string };

export interface ModelSession {
  turn(thread: Thread): Promise<TurnResult>;
}

/* ---------- Tool call identifiers ---------- */

/**
 * A call identifier valid for the provider. Mistral only accepts 9 letters or
 * digits; the others accept letters, digits, "_" and "-". Identifiers that are
 * already valid are kept, so results always match their call.
 */
export function callId(provider: Provider, id: string): string {
  if (provider === "mistral") {
    if (/^[a-zA-Z0-9]{9}$/.test(id)) return id;
    return crypto.createHash("sha256").update(id).digest("base64").replace(/[^a-zA-Z0-9]/g, "").slice(0, 9).padEnd(9, "0");
  }
  const clean = id.replace(/[^\w-]/g, "_").slice(0, 64);
  return clean || "call";
}

/* ---------- Claude (Anthropic SDK) ---------- */

/** Models that accept the server-side fallback when a request is declined by the safety filters. */
const WITH_FALLBACK = /^claude-(fable-5-2|fable-5-1|opus-5-5|opus-5|sonnet-5-5)$/;
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
/** Models that take `output_config.effort`. */
const WITH_EFFORT = /^claude-(fable|mythos|opus-5|opus-4-[5-8]|sonnet-5|sonnet-4-6|haiku-5)/;

export function toAnthropic(thread: Thread, cfg: ModelConfig): Anthropic.MessageParam[] {
  return thread.map((m): Anthropic.MessageParam => {
    if (m.kind === "message") return { role: m.role, content: m.content };
    if (m.kind === "results") {
      return {
        role: "user",
        content: m.results.map((r) => ({
          type: "tool_result" as const,
          tool_use_id: callId("anthropic", r.id),
          content: r.text,
          ...(r.error ? { is_error: true } : {}),
        })),
      };
    }
    // Same model: replay its own blocks untouched (keeps its thinking blocks valid).
    if (m.raw && m.raw.provider === "anthropic" && m.raw.model === cfg.model) return { role: "assistant", content: m.raw.content };
    const content: Anthropic.ContentBlockParam[] = m.text ? [{ type: "text", text: m.text }] : [];
    for (const c of m.calls) content.push({ type: "tool_use", id: callId("anthropic", c.id), name: c.name, input: c.args ?? {} });
    return { role: "assistant", content: content.length ? content : [{ type: "text", text: "…" }] };
  });
}

/** Text of a response: text blocks around tool calls become separate paragraphs. */
function anthropicText(content: { type: string; text?: string }[]): string {
  const parts: string[] = [];
  let current: string | null = null;
  for (const b of content) {
    if (b.type === "text") current = (current ?? "") + (b.text ?? "");
    else if (current !== null) {
      parts.push(current);
      current = null;
    }
  }
  if (current !== null) parts.push(current);
  return parts.map((t) => t.trim()).filter(Boolean).join("\n\n");
}

function anthropicSession(cfg: ModelConfig, system: SystemPrompt, tools: ToolSpec[], quick: boolean): ModelSession {
  // With a fallback configured, don't insist: switching fast beats retrying the same model.
  const client = new Anthropic({ apiKey: cfg.key, baseURL: cfg.baseUrl || undefined, maxRetries: quick ? 1 : 2, timeout: 180_000 });
  const toolDefs: Anthropic.Tool[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters as Anthropic.Tool.InputSchema,
  }));
  const systemBlocks: Anthropic.TextBlockParam[] = [
    { type: "text", text: system.stable, cache_control: { type: "ephemeral" } },
    ...(system.dynamic ? [{ type: "text" as const, text: system.dynamic }] : []),
  ];
  return {
    async turn(thread) {
      const params = {
        model: cfg.model,
        max_tokens: 16000,
        system: systemBlocks,
        messages: toAnthropic(thread, cfg),
        tools: toolDefs,
        cache_control: { type: "ephemeral" as const },
        ...(WITH_EFFORT.test(cfg.model) ? { output_config: { effort: cfg.effort } } : {}),
      };
      const res = WITH_FALLBACK.test(cfg.model)
        ? await client.beta.messages.create({ ...(params as Anthropic.Beta.MessageCreateParamsNonStreaming), betas: [FALLBACK_BETA], fallbacks: "default" })
        : await client.messages.create(params);
      const content = res.content as { type: string; text?: string; id?: string; name?: string; input?: unknown }[];
      return {
        text: anthropicText(content),
        calls: content
          .filter((b) => b.type === "tool_use")
          .map((b) => ({ id: String(b.id), name: String(b.name), args: (b.input as Record<string, unknown>) ?? {} })),
        raw: { provider: "anthropic", model: cfg.model, content: res.content as Anthropic.ContentBlockParam[] },
        stop:
          res.stop_reason === "refusal"
            ? "refusal"
            : res.stop_reason === "max_tokens"
              ? "truncated"
              : res.stop_reason === "pause_turn"
                ? "pause"
                : "end",
      };
    },
  };
}

/** Map an Anthropic SDK error to a message for the user. */
function anthropicError(err: unknown): AiError | null {
  if (err instanceof Anthropic.AuthenticationError) return new AiError(PROVIDER_ERROR, "ai.error.keyRefused", { provider: "Anthropic" });
  if (err instanceof Anthropic.PermissionDeniedError) return new AiError(PROVIDER_ERROR, "ai.error.noModelAccess", { provider: "Anthropic" });
  if (err instanceof Anthropic.NotFoundError) return new AiError(PROVIDER_ERROR, "ai.error.modelNotFound", { provider: "Anthropic" });
  if (err instanceof Anthropic.RateLimitError) {
    console.error("[ai] Anthropic rate limit (429):", err.message);
    return new AiError(PROVIDER_ERROR, "ai.error.rateLimited", { provider: "Anthropic", detail: shortDetail(err.message) });
  }
  if (err instanceof Anthropic.APIConnectionError) return new AiError(PROVIDER_ERROR, "ai.error.unreachable", { provider: "Anthropic" });
  if (err instanceof Anthropic.APIError) {
    console.error("[ai] Anthropic error:", err.status, err.message);
    return new AiError(PROVIDER_ERROR, "ai.error.provider", { provider: "Anthropic", detail: shortDetail(`${err.status ?? ""} ${err.message}`) });
  }
  return null;
}

/* ---------- OpenAI-compatible (OpenRouter, OpenAI, Mistral, Ollama) ---------- */

type OaMessage = Record<string, unknown>;

export function toOpenAI(thread: Thread, system: SystemPrompt, cfg: ModelConfig): OaMessage[] {
  const out: OaMessage[] = [{ role: "system", content: [system.stable, system.dynamic].filter(Boolean).join("\n\n") }];
  for (const m of thread) {
    if (m.kind === "message") out.push({ role: m.role, content: m.content });
    else if (m.kind === "results") {
      for (const r of m.results) out.push({ role: "tool", tool_call_id: callId(cfg.provider, r.id), content: r.text });
    } else if (m.raw && m.raw.provider !== "anthropic" && m.raw.provider === cfg.provider && m.raw.model === cfg.model) {
      out.push(m.raw.message);
    } else {
      const calls = m.calls.map((c) => ({
        id: callId(cfg.provider, c.id),
        type: "function",
        function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
      }));
      out.push({ role: "assistant", content: m.text || "", ...(calls.length ? { tool_calls: calls } : {}) });
    }
  }
  return out;
}

const label = (p: Provider) => PROVIDER_LABELS[p];
const shortDetail = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 300);

async function oaRequest(cfg: Pick<ModelConfig, "provider" | "baseUrl" | "key">, path: string, body?: unknown): Promise<any> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cfg.key) headers.Authorization = `Bearer ${cfg.key}`;
  if (cfg.provider === "openrouter") headers["X-Title"] = "Kanby";
  let res: Response;
  try {
    res = await fetch(`${cfg.baseUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(180_000),
    });
  } catch {
    throw cfg.provider === "ollama"
      ? new AiError(PROVIDER_ERROR, "ai.error.ollamaUnreachable", { url: cfg.baseUrl })
      : new AiError(PROVIDER_ERROR, "ai.error.unreachable", { provider: label(cfg.provider) });
  }
  const data = await res.json().catch(() => null);
  const e = data && typeof data === "object" ? (data.error ?? null) : null;
  const meta = e && typeof e === "object" && e.metadata ? e.metadata : {};
  const detail = shortDetail(
    [typeof e === "string" ? e : e?.message, typeof meta.raw === "string" ? meta.raw : "", typeof data?.detail === "string" ? data.detail : data?.message]
      .filter((x) => typeof x === "string" && x)
      .join(" – "),
  );
  const provider = label(cfg.provider);
  if (res.status === 401 || res.status === 403) throw new AiError(PROVIDER_ERROR, "ai.error.keyRefused", { provider });
  if (res.status === 402) throw new AiError(PROVIDER_ERROR, "ai.error.noCredit", { provider });
  if (res.status === 404) throw new AiError(PROVIDER_ERROR, "ai.error.modelNotFound", { provider });
  if (res.status === 429) {
    console.error(`[ai] ${provider} rate limit (429):`, detail);
    throw new AiError(PROVIDER_ERROR, "ai.error.rateLimited", { provider, detail });
  }
  if (!res.ok || !data || e) {
    console.error(`[ai] ${provider} error:`, res.status, detail);
    throw new AiError(PROVIDER_ERROR, "ai.error.provider", { provider, detail: detail || String(res.status) });
  }
  return data;
}

function openAISession(cfg: ModelConfig, system: SystemPrompt, tools: ToolSpec[]): ModelSession {
  const toolDefs = tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
  return {
    async turn(thread) {
      const data = await oaRequest(cfg, "/chat/completions", {
        model: cfg.model,
        // OpenAI's recent models refuse `max_tokens`.
        ...(cfg.provider === "openai" ? { max_completion_tokens: 16000 } : { max_tokens: 8000 }),
        messages: toOpenAI(thread, system, cfg),
        tools: toolDefs,
      });
      const choice = data.choices?.[0];
      if (!choice?.message) throw new AiError(PROVIDER_ERROR, "ai.error.empty", { provider: label(cfg.provider) });
      const m = choice.message;
      const toolCalls: any[] = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      const calls: ToolCall[] = toolCalls.map((c, i) => {
        let args: Record<string, unknown> | null = null;
        try {
          const parsed = typeof c.function?.arguments === "string" ? JSON.parse(c.function.arguments || "{}") : (c.function?.arguments ?? {});
          args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
        } catch {
          /* reported to the model as an error */
        }
        return { id: String(c.id || `call_${i}`), name: String(c.function?.name ?? ""), args };
      });
      const message: OaMessage = { ...m, role: "assistant", content: m.content ?? "" };
      if (!toolCalls.length) delete message.tool_calls;
      return {
        text: typeof m.content === "string" ? m.content.trim() : "",
        calls,
        raw: { provider: cfg.provider as Exclude<Provider, "anthropic">, model: cfg.model, message },
        stop: choice.finish_reason === "length" ? "truncated" : "end",
      };
    },
  };
}

/* ---------- Entry points ---------- */

export function openSession(cfg: ModelConfig, system: SystemPrompt, tools: ToolSpec[], opts: { quick?: boolean } = {}): ModelSession {
  const session = cfg.provider === "anthropic" ? anthropicSession(cfg, system, tools, Boolean(opts.quick)) : openAISession(cfg, system, tools);
  return {
    async turn(thread) {
      try {
        return await session.turn(thread);
      } catch (err) {
        throw toAiError(err);
      }
    },
  };
}

export function toAiError(err: unknown): AiError {
  if (err instanceof AiError) return err;
  const mapped = anthropicError(err);
  if (mapped) return mapped;
  console.error("[ai] unexpected provider error:", err);
  return new AiError(PROVIDER_ERROR, "ai.error.unexpected");
}

/** Models offered for a provider (those that can use tools). */
export async function listModels(cfg: Pick<ModelConfig, "provider" | "baseUrl" | "key">): Promise<{ id: string; name: string }[]> {
  if (cfg.provider === "anthropic") return CLAUDE_MODELS;
  if ((cfg.provider === "openai" || cfg.provider === "mistral") && !cfg.key) {
    throw new AiError(400, "ai.error.noKey", { provider: label(cfg.provider) });
  }
  const data = await oaRequest(cfg, "/models");
  const list: any[] = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
  let models = list.filter((m) => m && typeof m.id === "string");
  if (cfg.provider === "openrouter") {
    models = models.filter((m) => Array.isArray(m.supported_parameters) && m.supported_parameters.includes("tools"));
  } else if (cfg.provider === "openai") {
    models = models.filter((m) => /^(gpt-|o\d|chatgpt-)/.test(m.id) && !/(audio|realtime|tts|transcribe|image|embedding|search|instruct)/.test(m.id));
  } else if (cfg.provider === "mistral") {
    models = models.filter((m) => !m.capabilities || m.capabilities.function_calling);
  }
  const unique = new Map<string, { id: string; name: string }>();
  for (const m of models) if (!unique.has(m.id)) unique.set(m.id, { id: m.id, name: typeof m.name === "string" && m.name ? m.name : m.id });
  return [...unique.values()].sort((a, b) => a.name.localeCompare(b.name));
}
