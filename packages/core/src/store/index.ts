import { SqliteStore } from "./sqlite.ts";
import type { Store } from "./types.ts";

export * from "./types.ts";
export { SqliteStore };

export interface OpenStoreOptions {
  /** SQLite file path, or ":memory:". Default FORGE_DB or .forge/forge.db. */
  url?: string;
  embeddingDims?: number;
}

/** Open and migrate the SQLite store. */
export async function openStore(opts: OpenStoreOptions = {}): Promise<Store> {
  // `||` so empty values copied from .env.example fall through to the default.
  const path = opts.url || process.env.FORGE_DB || ".forge/forge.db";
  const dims = opts.embeddingDims ?? Number(process.env.FORGE_EMBED_DIMS || 768);
  const store = new SqliteStore(path, dims);
  await store.migrate();
  return store;
}
