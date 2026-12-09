import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { RunEvent } from "@agentforge/sdk";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  type ApprovalRow,
  type AuditRow,
  assertDims,
  claimOrder,
  type MemoryHit,
  type MemoryQuery,
  type MemoryRow,
  type NewRun,
  newId,
  type QueueStats,
  type RunRow,
  type Store,
  type StoredEvent,
} from "./types.ts";

export const runs = sqliteTable("runs", {
  id: text("id").primaryKey(),
  agent: text("agent").notNull(),
  status: text("status").notNull(),
  input: text("input").notNull(),
  output: text("output"),
  error: text("error"),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  toolCalls: integer("tool_calls").notNull().default(0),
  costUsd: real("cost_usd").notNull().default(0),
  priority: integer("priority").notNull().default(0),
  attempts: integer("attempts").notNull().default(0),
  availableAt: integer("available_at").notNull().default(0),
  leaseOwner: text("lease_owner"),
  leaseUntil: integer("lease_until"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/** queued|running, no live lease, not delayed. Shared by claim and stats. */
const runnable = (now: number) =>
  and(
    inArray(runs.status, ["queued", "running"]),
    or(isNull(runs.leaseUntil), lt(runs.leaseUntil, now)),
    lte(runs.availableAt, now),
  );

export const events = sqliteTable("events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  runId: text("run_id").notNull(),
  type: text("type").notNull(),
  data: text("data", { mode: "json" }).notNull(),
  ts: integer("ts").notNull(),
});

export const steps = sqliteTable(
  "steps",
  {
    runId: text("run_id").notNull(),
    key: text("key").notNull(),
    result: text("result", { mode: "json" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.key] })],
);

export const approvals = sqliteTable("approvals", {
  id: text("id").primaryKey(),
  runId: text("run_id").notNull(),
  toolCallId: text("tool_call_id").notNull(),
  toolName: text("tool_name").notNull(),
  input: text("input", { mode: "json" }),
  status: text("status").notNull(),
  reason: text("reason"),
  decidedBy: text("decided_by"),
  createdAt: integer("created_at").notNull(),
  decidedAt: integer("decided_at"),
});

export const audit = sqliteTable("audit", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  actor: text("actor").notNull(),
  action: text("action").notNull(),
  target: text("target"),
  data: text("data", { mode: "json" }),
  ts: integer("ts").notNull(),
});

export const memories = sqliteTable("memories", {
  id: text("id").primaryKey(),
  agent: text("agent").notNull(),
  scope: text("scope").notNull(),
  content: text("content").notNull(),
  metadata: text("metadata", { mode: "json" }).notNull(),
  embedding: text("embedding", { mode: "json" }).notNull(),
  createdAt: integer("created_at").notNull(),
});

const DDL = `
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, agent TEXT NOT NULL, status TEXT NOT NULL, input TEXT NOT NULL, output TEXT, error TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_until INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS events_run ON events(run_id, id);
CREATE TABLE IF NOT EXISTS steps (run_id TEXT NOT NULL, key TEXT NOT NULL, result TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (run_id, key));
CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL, input TEXT,
  status TEXT NOT NULL, reason TEXT, decided_by TEXT, created_at INTEGER NOT NULL, decided_at INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS approvals_call ON approvals(run_id, tool_call_id);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT, data TEXT, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, agent TEXT NOT NULL, scope TEXT NOT NULL, content TEXT NOT NULL,
  metadata TEXT NOT NULL, embedding TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS memories_agent ON memories(agent, scope);
`;

// Columns added after the first release; applied to older local databases if missing.
const UPGRADES: [string, string][] = [
  ["lease_owner", "ALTER TABLE runs ADD COLUMN lease_owner TEXT"],
  ["lease_until", "ALTER TABLE runs ADD COLUMN lease_until INTEGER"],
  ["priority", "ALTER TABLE runs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0"],
  ["attempts", "ALTER TABLE runs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0"],
  ["available_at", "ALTER TABLE runs ADD COLUMN available_at INTEGER NOT NULL DEFAULT 0"],
];
const INDEXES = `CREATE INDEX IF NOT EXISTS runs_queue ON runs(priority DESC, created_at) WHERE status IN ('queued','running');`;

const toRun = (r: typeof runs.$inferSelect): RunRow => {
  const { leaseOwner: _o, leaseUntil: _u, ...rest } = r;
  return rest as RunRow;
};
const toEvent = (r: typeof events.$inferSelect): StoredEvent => ({
  id: r.id,
  runId: r.runId,
  ts: r.ts,
  event: r.data as RunEvent,
});
const toMemory = (r: typeof memories.$inferSelect): MemoryRow => ({
  id: r.id,
  agent: r.agent,
  scope: r.scope,
  content: r.content,
  metadata: r.metadata as Record<string, unknown>,
  createdAt: r.createdAt,
});

/**
 * Zero-setup store on bun:sqlite. Single process only; vector search is a brute-force
 * cosine scan, which is fine for thousands of memories.
 */
export class SqliteStore implements Store {
  readonly kind = "sqlite" as const;
  private sqlite: Database;
  private db;

  constructor(
    path = ".forge/forge.db",
    readonly embeddingDims = 768,
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.sqlite = new Database(path, { create: true });
    this.sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db = drizzle(this.sqlite);
  }

  async migrate() {
    this.sqlite.exec(DDL);
    const cols = new Set(
      (this.sqlite.query("PRAGMA table_info(runs)").all() as { name: string }[]).map((c) => c.name),
    );
    for (const [col, sql] of UPGRADES) if (!cols.has(col)) this.sqlite.exec(sql);
    this.sqlite.exec(INDEXES);
  }

  async close() {
    this.sqlite.close();
  }

  async createRun(r: NewRun) {
    const now = Date.now();
    const row = this.db
      .insert(runs)
      .values({
        ...r,
        priority: r.priority ?? 0,
        availableAt: r.availableAt ?? now,
        status: "queued",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    return toRun(row);
  }

  async getRun(id: string) {
    const r = this.db.select().from(runs).where(eq(runs.id, id)).get();
    return r ? toRun(r) : undefined;
  }

  async listRuns(limit: number) {
    return this.db.select().from(runs).orderBy(desc(runs.createdAt)).limit(limit).all().map(toRun);
  }

  async updateRun(id: string, patch: Partial<RunRow>) {
    this.db
      .update(runs)
      .set({ ...patch, updatedAt: Date.now() })
      .where(eq(runs.id, id))
      .run();
  }

  /** SQLite serialises writers, so a single UPDATE … WHERE id IN (SELECT … LIMIT n) is already atomic. */
  async claimRuns(owner: string, leaseMs: number, limit: number) {
    const now = Date.now();
    const pick = this.db
      .select({ id: runs.id })
      .from(runs)
      .where(runnable(now))
      .orderBy(desc(runs.priority), asc(runs.createdAt))
      .limit(limit);
    return this.db
      .update(runs)
      .set({
        leaseOwner: owner,
        leaseUntil: now + leaseMs,
        attempts: sql`${runs.attempts} + 1`,
        updatedAt: now,
      })
      .where(inArray(runs.id, pick))
      .returning()
      .all()
      .map(toRun)
      .sort(claimOrder);
  }

  async renewLease(id: string, owner: string, leaseMs: number) {
    const res = this.db
      .update(runs)
      .set({ leaseUntil: Date.now() + leaseMs })
      .where(
        and(
          eq(runs.id, id),
          eq(runs.leaseOwner, owner),
          inArray(runs.status, ["queued", "running"]),
        ),
      )
      .returning({ id: runs.id })
      .all();
    return res.length > 0;
  }

  async releaseRun(id: string, owner: string, delayMs = 0) {
    this.db
      .update(runs)
      .set({ leaseOwner: null, leaseUntil: null, availableAt: Date.now() + delayMs })
      .where(and(eq(runs.id, id), eq(runs.leaseOwner, owner)))
      .run();
  }

  async queueStats(): Promise<QueueStats> {
    const now = Date.now();
    const count = (where: SQL | undefined) =>
      this.db.select({ n: sql<number>`count(*)` }).from(runs).where(where).get()?.n ?? 0;
    const active = inArray(runs.status, ["queued", "running"]);
    const free = or(isNull(runs.leaseUntil), lt(runs.leaseUntil, now));
    return {
      ready: count(runnable(now)),
      delayed: count(and(active, free, gt(runs.availableAt, now))),
      executing: count(and(active, gte(runs.leaseUntil, now))),
      waitingApproval: count(eq(runs.status, "waiting_approval")),
    };
  }

  async appendEvent(runId: string, event: RunEvent) {
    return toEvent(
      this.db
        .insert(events)
        .values({ runId, type: event.type, data: event, ts: Date.now() })
        .returning()
        .get(),
    );
  }

  async listEvents(runId: string, afterId = 0) {
    return this.db
      .select()
      .from(events)
      .where(and(eq(events.runId, runId), gt(events.id, afterId)))
      .orderBy(asc(events.id))
      .all()
      .map(toEvent);
  }

  async getEvent(id: number) {
    const r = this.db.select().from(events).where(eq(events.id, id)).get();
    return r ? toEvent(r) : undefined;
  }

  async getStep(runId: string, key: string) {
    const r = this.db
      .select()
      .from(steps)
      .where(and(eq(steps.runId, runId), eq(steps.key, key)))
      .get();
    return r ? { result: r.result } : undefined;
  }

  async putStep(runId: string, key: string, result: unknown) {
    this.db
      .insert(steps)
      .values({ runId, key, result, createdAt: Date.now() })
      .onConflictDoNothing()
      .run();
  }

  async createApproval(a: Pick<ApprovalRow, "id" | "runId" | "toolCallId" | "toolName" | "input">) {
    const res = this.db
      .insert(approvals)
      .values({ ...a, status: "pending", createdAt: Date.now() })
      .onConflictDoNothing()
      .returning({ id: approvals.id })
      .all();
    return res.length > 0;
  }

  async findApproval(runId: string, toolCallId: string) {
    return this.db
      .select()
      .from(approvals)
      .where(and(eq(approvals.runId, runId), eq(approvals.toolCallId, toolCallId)))
      .get() as ApprovalRow | undefined;
  }

  async getApproval(id: string) {
    return this.db.select().from(approvals).where(eq(approvals.id, id)).get() as
      | ApprovalRow
      | undefined;
  }

  async listApprovals(f: { status?: string; runId?: string }) {
    const conds = [
      f.status ? eq(approvals.status, f.status) : undefined,
      f.runId ? eq(approvals.runId, f.runId) : undefined,
    ];
    return this.db
      .select()
      .from(approvals)
      .where(and(...conds))
      .orderBy(desc(approvals.createdAt))
      .all() as ApprovalRow[];
  }

  async decideApproval(id: string, status: "approved" | "denied", actor: string, reason?: string) {
    return this.db
      .update(approvals)
      .set({ status, decidedBy: actor, reason: reason ?? null, decidedAt: Date.now() })
      .where(and(eq(approvals.id, id), eq(approvals.status, "pending")))
      .returning()
      .get() as ApprovalRow | undefined;
  }

  async audit(actor: string, action: string, target?: string, data?: unknown) {
    this.db
      .insert(audit)
      .values({ actor, action, target, data: data ?? null, ts: Date.now() })
      .run();
  }

  async listAudit(limit: number) {
    return this.db.select().from(audit).orderBy(desc(audit.id)).limit(limit).all() as AuditRow[];
  }

  async addMemory(m: Omit<MemoryRow, "id" | "createdAt"> & { embedding: number[] }) {
    assertDims(this, m.embedding);
    const row = this.db
      .insert(memories)
      .values({ id: newId("mem", 16), ...m, createdAt: Date.now() })
      .returning()
      .get();
    return toMemory(row);
  }

  async searchMemory(q: MemoryQuery): Promise<MemoryHit[]> {
    assertDims(this, q.embedding);
    const rows = this.db
      .select()
      .from(memories)
      .where(and(eq(memories.agent, q.agent), q.scope ? eq(memories.scope, q.scope) : undefined))
      .all();
    return rows
      .map((r) => ({ ...toMemory(r), score: cosine(q.embedding, r.embedding as number[]) }))
      .filter((h) => h.score >= (q.minScore ?? -1))
      .sort((a, b) => b.score - a.score)
      .slice(0, q.limit ?? 5);
  }

  async listMemory(agent: string, scope?: string, limit = 100) {
    return this.db
      .select()
      .from(memories)
      .where(and(eq(memories.agent, agent), scope ? eq(memories.scope, scope) : undefined))
      .orderBy(desc(memories.createdAt))
      .limit(limit)
      .all()
      .map(toMemory);
  }

  async deleteMemory(id: string) {
    return (
      this.db.delete(memories).where(eq(memories.id, id)).returning({ id: memories.id }).all()
        .length > 0
    );
  }
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}
