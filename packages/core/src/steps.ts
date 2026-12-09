import type { Store } from "./store/index.ts";

/**
 * Durable step(): the first execution's result is journaled; any later execution of the
 * same (runId, key) — after a crash, restart, or approval resume — replays the stored value.
 * Results must be JSON-serialisable. Keys must be deterministic for a given run.
 */
export class StepEngine {
  constructor(private store: Store) {}

  async step<T>(
    runId: string,
    key: string,
    fn: () => Promise<T>,
  ): Promise<{ value: T; replayed: boolean }> {
    const hit = await this.store.getStep(runId, key);
    if (hit) return { value: hit.result as T, replayed: true };
    const value = await fn();
    // Round-trip through JSON so the first run sees exactly what a replay would.
    const json = value === undefined ? null : JSON.parse(JSON.stringify(value));
    await this.store.putStep(runId, key, json);
    return { value: json as T, replayed: false };
  }
}
