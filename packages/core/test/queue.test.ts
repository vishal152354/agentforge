import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Harness, hashEmbedder, isRetryable, openStore, type WorkerOptions } from "../src/index.ts";

process.env.FORGE_MODEL = "mock/scripted";
process.env.FORGE_MODEL_RETRIES = "0"; // let the queue, not the gateway, handle retries here
const agentsDir = `${import.meta.dir}/../../../agents`;
const RUN = crypto.randomUUID().slice(0, 8);
const FAST: WorkerOptions = { pollMs: 50, leaseMs: 300, retryBaseMs: 20, concurrency: 4 };

/**
 * Every harness gets its own connection to one temp SQLite file, as separate processes
 * would, so the tests also prove two workers on one file never double-run a job.
 */
const kind = "sqlite";
const url = join(tmpdir(), `forge-queue-${RUN}.db`);

{
  describe("queue", () => {
    const open = () => openStore({ url, embeddingDims: 64 });
    const opened: Harness[] = [];
    const harness = async (worker: false | WorkerOptions) => {
      const h = await new Harness({
        store: await open(),
        agentsDir,
        worker,
        embedder: hashEmbedder(64),
      }).init();
      opened.push(h);
      return h;
    };
    let api: Harness; // enqueues only, never executes
    const tag = (s: string) => `${s} [${kind}-${RUN}-${crypto.randomUUID().slice(0, 6)}]`;
    const events = async (id: string) => (await api.bus.history(id)).map((e) => e.event.type);
    const count = (xs: string[], t: string) => xs.filter((x) => x === t).length;

    beforeAll(async () => {
      api = await harness(false);
    });
    afterAll(async () => {
      for (const h of opened.reverse()) await h.close().catch(() => {});
      for (const suffix of ["", "-wal", "-shm"]) await rm(`${url}${suffix}`, { force: true });
    });

    test("claims by priority, then age; delayed runs wait", async () => {
      const s = await open();
      const mk = async (input: string, priority = 0, delayMs = 0) => {
        const id = await api.startRun("hello", tag(input), { priority, delayMs });
        return id;
      };
      const low = await mk("low");
      const high = await mk("high", 10);
      const later = await mk("later", 100, 60_000);
      const low2 = await mk("low2");
      // LIMIT 1 proves selection order, not just the order rows come back in.
      expect((await s.claimRuns("t1", 60_000, 1)).map((r) => r.id)).toEqual([high]);
      expect((await s.claimRuns("t1", 60_000, 1)).map((r) => r.id)).toEqual([low]);
      const rest = (await s.claimRuns("t1", 60_000, 10)).map((r) => r.id);
      expect(rest).toContain(low2);
      expect(rest).not.toContain(later);
      // Leased rows are invisible to other claimers until released or expired.
      expect((await s.claimRuns("t2", 60_000, 10)).map((r) => r.id)).not.toContain(high);
      for (const id of [low, high, low2, later]) await api.cancel(id, "test");
      await s.close();
    });

    test("concurrent claimers never get the same run", async () => {
      const ids = new Set<string>();
      for (let i = 0; i < 40; i++) ids.add(await api.startRun("hello", tag(`c${i}`)));
      const stores = await Promise.all([open(), open(), open(), open()]);
      const seen: string[] = [];
      await Promise.all(
        stores.map(async (s, w) => {
          for (let round = 0; round < 30; round++) {
            const got = await s.claimRuns(`claimer-${w}`, 60_000, 3);
            seen.push(...got.map((r) => r.id).filter((id) => ids.has(id)));
            if (got.length === 0) break;
          }
        }),
      );
      expect(new Set(seen).size).toBe(seen.length); // no duplicates
      expect(new Set(seen)).toEqual(ids); // and nothing missed
      for (const id of ids) await api.cancel(id, "test");
      await Promise.all(stores.map((s) => s.close()));
    });

    test("two workers share the load and execute each run exactly once", async () => {
      const w1 = await harness(FAST);
      const w2 = await harness(FAST);
      const ids = await Promise.all(
        Array.from({ length: 16 }, (_, i) => api.startRun("hello", tag(`job ${i} sleep 40`))),
      );
      const statuses = await Promise.all(ids.map((id) => api.waitFor(id)));
      expect(statuses.every((s) => s === "succeeded")).toBe(true);
      for (const id of ids) {
        const ev = await events(id);
        expect(count(ev, "run.started")).toBe(1);
        expect(count(ev, "model.request")).toBe(1);
      }
      expect(w1.claimed).toBeGreaterThan(0);
      expect(w2.claimed).toBeGreaterThan(0);
      await w1.close();
      await w2.close();
    });

    test("transient model errors retry with backoff, then succeed", async () => {
      const w = await harness(FAST);
      const id = await api.startRun("hello", tag("fail 2"));
      expect(await api.waitFor(id)).toBe("succeeded");
      expect(count(await events(id), "run.retrying")).toBe(2);
      await w.close();
    });

    test("gives up after maxAttempts", async () => {
      const w = await harness(FAST);
      const id = await api.startRun("hello", tag("fail 9"));
      expect(await api.waitFor(id)).toBe("failed");
      expect(count(await events(id), "run.retrying")).toBe(2); // attempts 1 and 2 retry, 3 fails
      expect((await api.getRun(id))?.error).toContain("overloaded");
      await w.close();
    });

    test("client errors fail immediately without retrying", async () => {
      const w = await harness(FAST);
      const id = await api.startRun("hello", tag("reject"));
      expect(await api.waitFor(id)).toBe("failed");
      expect(count(await events(id), "run.retrying")).toBe(0);
      expect(isRetryable({ statusCode: 400 })).toBe(false);
      expect(isRetryable({ statusCode: 429 })).toBe(true);
      await w.close();
    });

    test("a run held by a dead worker is picked up once its lease expires", async () => {
      const id = await api.startRun("hello", tag("orphan"));
      const s = await open();
      const [claimed] = await s.claimRuns("dead-worker", 200, 1); // claims, then "crashes"
      expect(claimed?.id).toBe(id);
      const w = await harness(FAST);
      expect(await api.waitFor(id)).toBe("succeeded");
      expect((await api.getRun(id))?.attempts).toBe(2);
      await w.close();
      await s.close();
    });

    test("shutting down mid-run hands the run to another worker", async () => {
      const a = await harness(FAST);
      const id = await api.startRun("hello", tag("sleep 600 handoff"));
      for (let i = 0; i < 100 && a.claimed === 0; i++) await Bun.sleep(10);
      expect(a.claimed).toBe(1);
      await a.close(); // aborts the in-flight model call and releases the lease
      const b = await harness(FAST);
      expect(await api.waitFor(id)).toBe("succeeded");
      const ev = await events(id);
      expect(count(ev, "model.request")).toBe(2); // A's call was aborted and not journaled
      expect(count(ev, "model.response")).toBe(1);
      expect(b.claimed).toBe(1);
      await b.close();
    });

    test("cancel stops a run executing on another worker", async () => {
      const w = await harness({ ...FAST, leaseMs: 150 });
      const id = await api.startRun("hello", tag("sleep 5000 cancel-me"));
      for (let i = 0; i < 100 && w.claimed === 0; i++) await Bun.sleep(10);
      const started = Date.now();
      await api.cancel(id, "test"); // different harness: only the store connects them
      await w.close(); // returns once the worker has let go of the run
      expect(Date.now() - started).toBeLessThan(2000);
      const run = await api.getRun(id);
      expect(run?.status).toBe("failed");
      expect(run?.error).toBe("cancelled");
    });

    test("API-only harness never executes", async () => {
      const id = await api.startRun("hello", tag("nobody home"), { delayMs: 0 });
      await Bun.sleep(150);
      expect((await api.getRun(id))?.status).toBe("queued");
      expect(api.isWorker).toBe(false);
      await api.cancel(id, "test");
    });
  });
}
