import { defineTool, type ToolDefinition } from "@agentforge/sdk";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { type EmbeddingModel, embed } from "ai";
import { z } from "zod";
import type { MemoryHit, MemoryRow, Store } from "./store/index.ts";

export interface Embedder {
  id: string;
  dims: number;
  embed(text: string): Promise<number[]>;
}

/**
 * Resolve FORGE_EMBED_MODEL ("provider/model"):
 *   ollama/nomic-embed-text (768 dims, default) · openai/text-embedding-3-small (1536) ·
 *   vllm/<model> · mock/hash (offline, deterministic, for tests)
 * FORGE_EMBED_DIMS must match the model's output width.
 */
export function resolveEmbedder(
  id = process.env.FORGE_EMBED_MODEL || "ollama/nomic-embed-text",
  dims = Number(process.env.FORGE_EMBED_DIMS || 768),
): Embedder {
  const [provider, ...rest] = id.split("/");
  const model = rest.join("/");
  if (provider === "mock") return hashEmbedder(dims);
  const baseURL =
    provider === "ollama"
      ? process.env.OLLAMA_BASE_URL || "http://localhost:11434/v1"
      : provider === "vllm"
        ? process.env.VLLM_BASE_URL || "http://localhost:8000/v1"
        : provider === "openai"
          ? "https://api.openai.com/v1"
          : undefined;
  if (!baseURL) throw new Error(`unknown embedding provider "${provider}"`);
  const em: EmbeddingModel = createOpenAICompatible({
    name: provider as string,
    baseURL,
    apiKey: provider === "openai" ? process.env.OPENAI_API_KEY : process.env.VLLM_API_KEY,
  }).embeddingModel(model);
  return {
    id,
    dims,
    async embed(text) {
      const { embedding } = await embed({ model: em, value: text, maxRetries: 2 });
      if (embedding.length !== dims) {
        throw new Error(
          `${id} returned ${embedding.length} dims; set FORGE_EMBED_DIMS=${embedding.length}`,
        );
      }
      return embedding;
    },
  };
}

/** Feature-hashed bag of words. No semantics beyond shared words, but deterministic and offline. */
export function hashEmbedder(dims: number): Embedder {
  return {
    id: "mock/hash",
    dims,
    async embed(text) {
      const v = new Array<number>(dims).fill(0);
      for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
        const h = Number(Bun.hash(word) % BigInt(dims * 2));
        v[h % dims] = (v[h % dims] as number) + (h < dims ? 1 : -1);
      }
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm);
    },
  };
}

/** Long-term memory for one store + embedder, partitioned by agent and scope. */
export class Memory {
  constructor(
    readonly store: Store,
    readonly embedder: Embedder,
  ) {
    if (embedder.dims !== store.embeddingDims) {
      throw new Error(
        `embedder ${embedder.id} is ${embedder.dims}d but the store is ${store.embeddingDims}d`,
      );
    }
  }

  async remember(
    agent: string,
    content: string,
    opts: { scope?: string; metadata?: Record<string, unknown> } = {},
  ): Promise<MemoryRow> {
    const embedding = await this.embedder.embed(content);
    return this.store.addMemory({
      agent,
      scope: opts.scope ?? "default",
      content,
      metadata: opts.metadata ?? {},
      embedding,
    });
  }

  async recall(
    agent: string,
    query: string,
    opts: { scope?: string; limit?: number; minScore?: number } = {},
  ): Promise<MemoryHit[]> {
    const embedding = await this.embedder.embed(query);
    return this.store.searchMemory({
      agent,
      embedding,
      scope: opts.scope,
      limit: opts.limit,
      minScore: opts.minScore,
    });
  }

  /** The `remember` / `recall` tools given to agents with `memory` enabled. */
  tools(agent: string, scope = "default"): ToolDefinition<any, any>[] {
    return [
      defineTool({
        name: "remember",
        description:
          "Save a durable fact to long-term memory for future conversations (preferences, decisions, facts about the user or task). Store one self-contained fact per call.",
        input: z.object({ content: z.string().min(1).max(4000) }),
        execute: async ({ content }, ctx) => {
          const m = await this.remember(agent, content, { scope, metadata: { runId: ctx.runId } });
          return { saved: m.id };
        },
      }),
      defineTool({
        name: "recall",
        description:
          "Search long-term memory for facts relevant to a query. Returns the closest matches with a similarity score.",
        input: z.object({
          query: z.string().min(1).max(2000),
          limit: z.number().int().min(1).max(20).optional(),
        }),
        execute: async ({ query, limit }) => {
          const hits = await this.recall(agent, query, { scope, limit: limit ?? 5 });
          return hits.map((h) => ({
            content: h.content,
            score: Number(h.score.toFixed(3)),
            savedAt: new Date(h.createdAt).toISOString(),
          }));
        },
      }),
    ];
  }
}
