import type { ApprovalStatus, Harness, StoredEvent } from "@agentforge/core";
import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { streamSSE } from "hono/streaming";
import { z } from "zod";

type Role = "viewer" | "operator" | "admin";
const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };
type Env = { Variables: { actor: string; role: Role } };

/**
 * API keys from FORGE_KEYS="key1:admin,key2:operator,key3:viewer" (or FORGE_API_KEY as admin).
 * With no keys configured the server runs open in local dev mode as admin.
 * Swap this for Better Auth sessions when you add user accounts.
 */
function parseKeys(): Map<string, Role> {
  const keys = new Map<string, Role>();
  if (process.env.FORGE_API_KEY) keys.set(process.env.FORGE_API_KEY, "admin");
  for (const pair of (process.env.FORGE_KEYS ?? "").split(",").filter(Boolean)) {
    const [k, r] = pair.split(":");
    if (k && r && r in RANK) keys.set(k, r as Role);
  }
  return keys;
}

const RunBody = z.object({
  input: z.string().min(1).max(100_000),
  /** Higher runs first. */
  priority: z.number().int().min(-1000).max(1000).optional(),
  /** Don't start before this many seconds from now (max 30 days). */
  delaySeconds: z
    .number()
    .min(0)
    .max(30 * 86_400)
    .optional(),
});
const MemoryBody = z.object({
  content: z.string().min(1).max(4000),
  scope: z.string().max(200).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
const DecisionBody = z.object({
  decision: z.enum(["approved", "denied"]),
  reason: z.string().max(2000).optional(),
});

export function createApp(harness: Harness) {
  const keys = parseKeys();
  const app = new Hono<Env>();

  const auth: MiddlewareHandler<Env> = async (c, next) => {
    if (keys.size === 0) {
      c.set("actor", "local-dev");
      c.set("role", "admin");
      return next();
    }
    const header = c.req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : c.req.query("token"); // query for EventSource
    const role = token ? keys.get(token) : undefined;
    if (!role) return c.json({ error: "unauthorized" }, 401);
    c.set("actor", `key:${token!.slice(0, 6)}…`);
    c.set("role", role);
    return next();
  };
  const need =
    (role: Role): MiddlewareHandler<Env> =>
    async (c, next) =>
      RANK[c.get("role")] >= RANK[role] ? next() : c.json({ error: `requires ${role}` }, 403);

  app.use("*", logger());
  app.use("/api/*", cors());
  app.get("/healthz", (c) =>
    c.json({
      ok: true,
      agents: harness.agents.size,
      memory: !!harness.memory,
    }),
  );
  app.use("/api/*", auth);

  app.get("/api/queue", async (c) => c.json(await harness.queueStats()));

  app.get("/api/agents", (c) =>
    c.json(
      [...harness.agents.values()].map((a) => ({
        name: a.config.name,
        description: a.config.description,
        model: a.config.model,
        fallbacks: a.config.fallbacks,
        budget: a.config.budget,
        memory: a.config.memory,
        tools: [...harness.toolsFor(a).values()].map((t) => ({
          name: t.name,
          description: t.description,
          needsApproval: !!t.needsApproval,
        })),
      })),
    ),
  );

  app.post("/api/agents/:name/runs", need("operator"), async (c) => {
    const body = RunBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.issues }, 400);
    try {
      const id = await harness.startRun(c.req.param("name"), body.data.input, {
        actor: c.get("actor"),
        priority: body.data.priority,
        delayMs: body.data.delaySeconds !== undefined ? body.data.delaySeconds * 1000 : undefined,
      });
      if (c.req.query("wait") === "true") await harness.waitFor(id);
      return c.json(await harness.getRun(id), 201);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 404);
    }
  });

  app.get("/api/runs", async (c) =>
    c.json(await harness.listRuns(Number(c.req.query("limit") ?? 50))),
  );

  app.get("/api/runs/:id", async (c) => {
    const run = await harness.getRun(c.req.param("id"));
    if (!run) return c.json({ error: "not found" }, 404);
    return c.json({
      ...run,
      events: await harness.bus.history(run.id),
      approvals: await harness.listApprovals({ runId: run.id }),
    });
  });

  app.post("/api/runs/:id/cancel", need("operator"), async (c) => {
    await harness.cancel(c.req.param("id"), c.get("actor"));
    return c.json({ ok: true });
  });

  /** SSE: replays history (or from Last-Event-ID), then streams live events. */
  app.get("/api/runs/:id/stream", (c) => {
    const runId = c.req.param("id");
    const after = Number(c.req.header("last-event-id") ?? 0);
    return streamSSE(c, async (stream) => {
      const queue: StoredEvent[] = [];
      let wake: (() => void) | undefined;
      const unsub = harness.bus.subscribe(runId, (e) => {
        queue.push(e);
        wake?.();
      });
      stream.onAbort(unsub);
      let lastId = after;
      const send = async (e: StoredEvent) => {
        if (e.id <= lastId) return;
        lastId = e.id;
        await stream.writeSSE({ id: String(e.id), event: e.event.type, data: JSON.stringify(e) });
      };
      for (const e of await harness.bus.history(runId, after)) await send(e);
      while (!stream.aborted) {
        for (let e = queue.shift(); e; e = queue.shift()) await send(e);
        await Promise.race([new Promise<void>((r) => (wake = r)), Bun.sleep(15_000)]);
        if (!queue.length) await stream.writeSSE({ event: "ping", data: "{}" });
      }
    });
  });

  app.get("/api/approvals", async (c) =>
    c.json(
      await harness.listApprovals({ status: c.req.query("status") as ApprovalStatus | undefined }),
    ),
  );

  app.post("/api/approvals/:id", need("operator"), async (c) => {
    const body = DecisionBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.issues }, 400);
    try {
      await harness.decideApproval(
        c.req.param("id"),
        body.data.decision,
        c.get("actor"),
        body.data.reason,
      );
      return c.json({ ok: true });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 409);
    }
  });

  app.get("/api/audit", need("admin"), async (c) => c.json(await harness.store.listAudit(200)));

  // Long-term memory (cosine similarity over embeddings stored in SQLite).
  const memoryFor = (name: string) => {
    if (!harness.agents.has(name)) throw new Error(`unknown agent "${name}"`);
    if (!harness.memory) throw new Error("memory is not enabled: set memory: true on an agent");
    return harness.memory;
  };
  app.get("/api/agents/:name/memory", async (c) => {
    try {
      const m = memoryFor(c.req.param("name"));
      const q = c.req.query("q");
      const scope = c.req.query("scope");
      return c.json(
        q
          ? await m.recall(c.req.param("name"), q, {
              scope,
              limit: Number(c.req.query("limit") ?? 10),
            })
          : await harness.store.listMemory(c.req.param("name"), scope),
      );
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.post("/api/agents/:name/memory", need("operator"), async (c) => {
    const body = MemoryBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.issues }, 400);
    try {
      const row = await memoryFor(c.req.param("name")).remember(
        c.req.param("name"),
        body.data.content,
        body.data,
      );
      await harness.store.audit(c.get("actor"), "memory.add", row.id);
      return c.json(row, 201);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.delete("/api/memory/:id", need("operator"), async (c) => {
    const ok = await harness.store.deleteMemory(c.req.param("id"));
    if (ok) await harness.store.audit(c.get("actor"), "memory.delete", c.req.param("id"));
    return ok ? c.json({ ok }) : c.json({ error: "not found" }, 404);
  });

  /** Inbound webhook: POST raw JSON/text, HMAC-SHA256 signed when FORGE_WEBHOOK_SECRET is set. */
  app.post("/hooks/:agent", async (c) => {
    const raw = await c.req.text();
    const secret = process.env.FORGE_WEBHOOK_SECRET;
    if (secret) {
      const expected = new Bun.CryptoHasher("sha256", secret).update(raw).digest("hex");
      const given = c.req.header("x-forge-signature") ?? "";
      if (!timingSafeEqual(given, expected)) return c.json({ error: "bad signature" }, 401);
    } else if (keys.size > 0) {
      return c.json({ error: "set FORGE_WEBHOOK_SECRET to enable webhooks" }, 403);
    }
    try {
      const id = await harness.startRun(c.req.param("agent"), raw, { actor: "webhook" });
      return c.json({ runId: id }, 202);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 404);
    }
  });

  // Dashboard (built by apps/dashboard) served as static files with SPA fallback.
  const uiDir = process.env.FORGE_UI_DIR || `${import.meta.dir}/../../dashboard/dist`;
  app.get("*", async (c) => {
    const path = c.req.path === "/" ? "/index.html" : c.req.path;
    if (path.includes("..")) return c.notFound();
    const file = Bun.file(`${uiDir}${path}`);
    if (await file.exists()) return new Response(file);
    const index = Bun.file(`${uiDir}/index.html`);
    return (await index.exists())
      ? new Response(index)
      : c.text(
          "AgentForge API. Build the dashboard: bun run --filter @agentforge/dashboard build",
          200,
        );
  });

  return app;
}

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
