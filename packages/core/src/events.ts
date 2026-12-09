import type { RunEvent } from "@agentforge/sdk";
import type { Store, StoredEvent } from "./store/index.ts";

export type { StoredEvent };

type Listener = (e: StoredEvent) => void;

/**
 * Persists run events and fans them out to live subscribers (SSE, WebSocket, CLI).
 * Writes are serialised so event ids follow emit order.
 */
export class EventBus {
  private listeners = new Map<string, Set<Listener>>();
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private store: Store) {}

  emit(runId: string, event: RunEvent): Promise<StoredEvent> {
    const p = this.tail.then(async () => {
      const stored = await this.store.appendEvent(runId, event);
      this.dispatch(stored);
      return stored;
    });
    this.tail = p.catch((err) => console.error("event write failed", err));
    return p;
  }

  /** Wait for all pending event writes. */
  flush(): Promise<unknown> {
    return this.tail;
  }

  history(runId: string, afterId = 0): Promise<StoredEvent[]> {
    return this.store.listEvents(runId, afterId);
  }

  /** Subscribe to a run ("*" for all runs). Returns an unsubscribe function. */
  subscribe(runId: string, listener: Listener): () => void {
    let set = this.listeners.get(runId);
    if (!set) {
      set = new Set();
      this.listeners.set(runId, set);
    }
    set.add(listener);
    return () => set.delete(listener);
  }

  private dispatch(e: StoredEvent) {
    for (const l of this.listeners.get(e.runId) ?? []) l(e);
    for (const l of this.listeners.get("*") ?? []) l(e);
  }
}
