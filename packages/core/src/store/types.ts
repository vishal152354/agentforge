import type { RunEvent, RunStatus } from "@agentforge/sdk";

export interface RunRow {
  id: string;
  agent: string;
  status: RunStatus;
  input: string;
  output: string | null;
  error: string | null;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  costUsd: number;
  /** Higher runs first. */
  priority: number;
  /** Claims since the run last made durable progress to a pause or finish; drives retry limits. */
  attempts: number;
  /** Epoch ms before which no worker may claim the run (delayed start, retry backoff). */
  availableAt: number;
  createdAt: number;
  updatedAt: number;
}

export type RunPatch = Partial<Omit<RunRow, "id" | "agent" | "input" | "createdAt">>;

export interface NewRun {
  id: string;
  agent: string;
  input: string;
  priority?: number;
  availableAt?: number;
}

export interface QueueStats {
  /** Claimable now. */
  ready: number;
  /** Waiting for availableAt (delayed start or retry backoff). */
  delayed: number;
  /** Leased by a live worker. */
  executing: number;
  waitingApproval: number;
}

export interface StoredEvent {
  id: number;
  runId: string;
  ts: number;
  event: RunEvent;
}

export type ApprovalStatus = "pending" | "approved" | "denied";

export interface ApprovalRow {
  id: string;
  runId: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  status: ApprovalStatus;
  reason: string | null;
  decidedBy: string | null;
  createdAt: number;
  decidedAt: number | null;
}

export interface AuditRow {
  id: number;
  actor: string;
  action: string;
  target: string | null;
  data: unknown;
  ts: number;
}

export interface MemoryRow {
  id: string;
  agent: string;
  /** Free-form partition inside an agent, e.g. a user or tenant id. "default" otherwise. */
  scope: string;
  content: string;
  metadata: Record<string, unknown>;
  createdAt: number;
}

export interface MemoryHit extends MemoryRow {
  /** Cosine similarity in [-1, 1]; higher is closer. */
  score: number;
}

export interface MemoryQuery {
  agent: string;
  scope?: string;
  embedding: number[];
  limit?: number;
  minScore?: number;
}

/** Persistence boundary for the harness, implemented by SqliteStore (bun:sqlite). */
export interface Store {
  readonly kind: "sqlite";
  migrate(): Promise<void>;
  close(): Promise<void>;

  // runs
  createRun(run: NewRun): Promise<RunRow>;
  getRun(id: string): Promise<RunRow | undefined>;
  listRuns(limit: number): Promise<RunRow[]>;
  updateRun(id: string, patch: RunPatch): Promise<void>;

  // job queue — the runs table is the queue
  /**
   * Atomically lease up to `limit` runnable runs (status queued|running, no live lease,
   * availableAt <= now), highest priority then oldest first, and increment their attempts.
   * Runs whose worker died become claimable again once the lease expires.
   */
  claimRuns(owner: string, leaseMs: number, limit: number): Promise<RunRow[]>;
  /** Extend a lease. False if this owner no longer holds it or the run was cancelled. */
  renewLease(id: string, owner: string, leaseMs: number): Promise<boolean>;
  /** Drop the lease; the run is claimable again after `delayMs` if still queued/running. */
  releaseRun(id: string, owner: string, delayMs?: number): Promise<void>;
  queueStats(): Promise<QueueStats>;

  // events
  appendEvent(runId: string, event: RunEvent): Promise<StoredEvent>;
  listEvents(runId: string, afterId?: number): Promise<StoredEvent[]>;
  getEvent(id: number): Promise<StoredEvent | undefined>;

  // durable steps
  getStep(runId: string, key: string): Promise<{ result: unknown } | undefined>;
  putStep(runId: string, key: string, result: unknown): Promise<void>;

  // approvals
  createApproval(
    a: Omit<ApprovalRow, "status" | "reason" | "decidedBy" | "createdAt" | "decidedAt">,
  ): Promise<boolean>;
  findApproval(runId: string, toolCallId: string): Promise<ApprovalRow | undefined>;
  getApproval(id: string): Promise<ApprovalRow | undefined>;
  listApprovals(filter: { status?: ApprovalStatus; runId?: string }): Promise<ApprovalRow[]>;
  /** Atomically move pending -> decided. Returns the row, or undefined if it was not pending. */
  decideApproval(
    id: string,
    status: "approved" | "denied",
    actor: string,
    reason?: string,
  ): Promise<ApprovalRow | undefined>;

  // audit
  audit(actor: string, action: string, target?: string, data?: unknown): Promise<void>;
  listAudit(limit: number): Promise<AuditRow[]>;

  // vector memory
  readonly embeddingDims: number;
  addMemory(m: Omit<MemoryRow, "id" | "createdAt"> & { embedding: number[] }): Promise<MemoryRow>;
  searchMemory(q: MemoryQuery): Promise<MemoryHit[]>;
  listMemory(agent: string, scope?: string, limit?: number): Promise<MemoryRow[]>;
  deleteMemory(id: string): Promise<boolean>;
}

export const newId = (prefix: string, len = 20) =>
  `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, len)}`;

export function assertDims(store: Store, embedding: number[]) {
  if (embedding.length !== store.embeddingDims) {
    throw new Error(
      `embedding has ${embedding.length} dims but the store expects ${store.embeddingDims} (set FORGE_EMBED_DIMS to match your embedding model)`,
    );
  }
}

/** Highest priority first, then oldest: the order workers should start claimed runs in. */
export const claimOrder = (a: RunRow, b: RunRow) =>
  b.priority - a.priority || a.createdAt - b.createdAt;
