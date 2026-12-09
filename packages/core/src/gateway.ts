import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { createScriptedModel } from "./mock-model.ts";

/** USD per 1M tokens [input, output]. Unknown models are tracked at $0. */
export const PRICES: Record<string, [number, number]> = {
  "anthropic/claude-fable-5-2": [8, 40],
  "anthropic/claude-opus-5-5": [4, 20],
  "anthropic/claude-sonnet-5-5": [2, 10],
  "anthropic/claude-haiku-5-5": [0.1, 0.5],
};

export function costUsd(model: string, inputTokens: number, outputTokens: number): number {
  const [i, o] = PRICES[model] ?? [0, 0];
  return (inputTokens * i + outputTokens * o) / 1_000_000;
}

let anthropic: ReturnType<typeof createAnthropic> | undefined;

/** Resolve "provider/model" to an AI SDK language model. */
export function resolveModel(id: string): LanguageModel {
  const slash = id.indexOf("/");
  if (slash < 0) throw new Error(`Model id must be "provider/model", got "${id}"`);
  const provider = id.slice(0, slash);
  const model = id.slice(slash + 1);
  switch (provider) {
    case "anthropic":
      anthropic ??= createAnthropic();
      return anthropic(model);
    case "ollama":
      return createOpenAICompatible({
        name: "ollama",
        baseURL: process.env.OLLAMA_BASE_URL || "http://localhost:11434/v1",
      })(model);
    case "vllm":
      return createOpenAICompatible({
        name: "vllm",
        baseURL: process.env.VLLM_BASE_URL || "http://localhost:8000/v1",
        apiKey: process.env.VLLM_API_KEY,
      })(model);
    case "openrouter": {
      // e.g. openrouter/google/gemma-4-31b-it:free — everything after "openrouter/" is the model id.
      const apiKey = process.env.OPENROUTER_API_KEY;
      if (!apiKey)
        throw Object.assign(new Error("OPENROUTER_API_KEY is not set"), { statusCode: 401 });
      return createOpenAICompatible({
        name: "openrouter",
        baseURL: "https://openrouter.ai/api/v1",
        apiKey,
        headers: { "X-Title": "AgentForge" },
      })(model);
    }
    case "mock":
      return createScriptedModel();
    default:
      throw new Error(`Unknown model provider "${provider}"`);
  }
}

export interface FallbackOptions {
  retries?: number;
  baseDelayMs?: number;
  onFallback?: (from: string, to: string, error: string) => void;
}

/** Try each model in order, retrying transient errors with exponential backoff. */
export async function withFallbacks<T>(
  models: string[],
  fn: (model: LanguageModel, id: string) => Promise<T>,
  opts: FallbackOptions = {},
): Promise<{ result: T; model: string }> {
  // In-call retries for blips; longer outages are handled by the queue's run-level retries.
  const retries = opts.retries ?? Number(process.env.FORGE_MODEL_RETRIES || 2);
  const base = opts.baseDelayMs ?? 500;
  let lastError: unknown;
  for (let m = 0; m < models.length; m++) {
    const id = models[m] as string;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return { result: await fn(resolveModel(id), id), model: id };
      } catch (err) {
        lastError = err;
        if (!isRetryable(err)) break;
        if (attempt < retries) await Bun.sleep(base * 2 ** attempt);
      }
    }
    const next = models[m + 1];
    if (next) opts.onFallback?.(id, next, errorMessage(lastError));
  }
  throw lastError;
}

/**
 * Worth trying again? Used for in-call retries here and for run-level retries in the queue.
 * Timeouts, rate limits, 5xx and network errors usually clear up; bad requests, missing or
 * invalid keys (400/401/403/404, "API key is missing") never will. Unknown errors retry.
 */
export function isRetryable(err: unknown): boolean {
  const e = err as { statusCode?: number; isRetryable?: boolean; name?: string };
  if (typeof e?.statusCode === "number") {
    return (
      e.statusCode === 408 || e.statusCode === 409 || e.statusCode === 429 || e.statusCode >= 500
    );
  }
  if (e?.isRetryable === false) return false;
  const permanent = [
    "AI_LoadAPIKeyError",
    "AI_NoSuchToolError",
    "AI_InvalidPromptError",
    "AI_NoSuchModelError",
  ];
  if (e?.name && permanent.includes(e.name)) return false;
  return true;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
