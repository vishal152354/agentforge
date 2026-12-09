import type { Guard, GuardStage, RunEvent, RunStatus, ToolDefinition } from "@agentforge/sdk";
import { generateText, type ModelMessage, type ToolSet, tool } from "ai";
import { BudgetExceeded, BudgetTracker } from "./budget.ts";
import { EventBus } from "./events.ts";
import { costUsd, errorMessage, withFallbacks } from "./gateway.ts";
import { type GuardOutcome, runGuards } from "./guards.ts";
import { type LoadedAgent, loadAgents } from "./loader.ts";
import { type Embedder, Memory, resolveEmbedder } from "./memory.ts";
import { StepEngine } from "./steps.ts";
import {
  type ApprovalStatus,
  newId,
  openStore,
  type RunPatch,
  type RunRow,
  type Store,
} from "./store/index.ts";

type ToolResultContent = Extract<ModelMessage, { role: "tool" }>["content"][number];
// biome-ignore lint/suspicious/noExplicitAny: tools are heterogeneous; inputs are validated by their own Zod schema
type AnyTool = ToolDefinition<any, any>;

interface ModelStep {
  model: string;
  text: string;
  messages: ModelMessage[];
  toolCalls: { toolCallId: string; toolName: string; input: unknown }[];
  inputTokens: number;
  outputTokens: number;
}

interface ToolOutcome {
  output: unknown;
  isError: boolean;
  durationMs: number;
}

type GuardFn = (
  stage: GuardStage,
  guards: Guard[] | undefined,
  text: string,
  toolName?: string,
) => Promise<GuardOutcome>;
type Emit = (e: RunEvent) => Promise<unknown>;

class Paused extends Error {}
class Blocked extends Error {}
/** Abort reasons: why a worker stopped executing a run. */
class Cancelled extends Error {}
class ShuttingDown extends Error {}
class LeaseLost extends Error {}

const TERMINAL: RunStatus[] = ["succeeded", "failed", "blocked"];

export interface WorkerOptions {
  /** Max runs this worker executes at once. Default FORGE_WORKER_CONCURRENCY or 8. */
  concurrency?: number;
  /** Idle poll interval; NOTIFY / local wakes make pickup faster than this. Default 1000ms. */
  pollMs?: number;
  /** Lease length; renewed every leaseMs/3 while the run executes. Default 60s. */
  leaseMs?: number;
  /** Claims allowed without reaching a pause or finish before the run fails. Default 3. */
  maxAttempts?: number;
  /** Retry backoff base: base * 2^(attempt-1), capped at 5 min. Default 2000ms. */
  retryBaseMs?: number;
}

export interface HarnessOptions {
  store?: Store;
  agentsDir?: string;
  embedder?: Embedder;
  /** Run the queue worker. false = enqueue only, never execute (used in tests). Default true. */
  worker?: boolean | WorkerOptions;
}

export interface StartRunOptions {
  actor?: string;
  /** Higher runs first. Default 0. */
  priority?: number;
  /** Don't start before this many ms from now. */
  delayMs?: number;
}

/**
 * The harness: owns agents, the durable run loop, approvals, guards, budgets and memory.
 * Every model call and tool call is a durable step, so a run can be resumed after a
 * crash or an approval and continues exactly where it stopped.
 */
export class Harness {
  store!: Store;
  bus!: EventBus;
  steps!: StepEngine;
  memory?: Memory;
  agents = new Map<string, LoadedAgent>();
  readonly workerId = newId("wkr", 12);
  private active = new Map<string, { ac: AbortController; done: Promise<void> }>();
  private worker?: Required<WorkerOptions>;
  private workerLoop?: Promise<void>;
  private stopping = false;
  private wakeUp?: () => void;

  constructor(private opts: HarnessOptions = {}) {}

  async init() {
    this.store = this.opts.store ?? (await openStore());
    this.bus = new EventBus(this.store);
    this.steps = new StepEngine(this.store);
    this.agents = await loadAgents(this.opts.agentsDir);
    if ([...this.agents.values()].some((a) => a.config.memory) || this.opts.embedder) {
      this.memory = new Memory(this.store, this.opts.embedder ?? resolveEmbedder());
    }
    const w = this.opts.worker ?? true;
    if (w) await this.startWorker(w === true ? {} : w);
    return this;
  }

  /**
   * Pull runs from the queue and execute them. Crash recovery is implicit: a run whose
   * worker died has an expired lease, so the next claim picks it up and it resumes from
   * its step journal.
   */
  async startWorker(opts: WorkerOptions = {}) {
    if (this.worker) return;
    this.worker = {
      concurrency: opts.concurrency ?? Number(process.env.FORGE_WORKER_CONCURRENCY || 8),
      pollMs: opts.pollMs ?? 1000,
      leaseMs: opts.leaseMs ?? 60_000,
      maxAttempts: opts.maxAttempts ?? 3,
      retryBaseMs: opts.retryBaseMs ?? 2000,
    };
    this.workerLoop = this.pullLoop();
  }

  get isWorker() {
    return !!this.worker;
  }

  queueStats() {
    return this.store.queueStats();
  }

  async close() {
    this.stopping = true;
    this.wake();
    // Abort in-flight runs; they go back on the queue and resume from their journal next start.
    for (const { ac } of this.active.values()) ac.abort(new ShuttingDown("shutting down"));
    await Promise.allSettled([...this.active.values()].map((a) => a.done));
    await this.workerLoop;
    await this.bus.flush();
    await this.store.close();
  }

  // ---------- public API ----------

  /** Enqueue a run; the worker picks it up. */
  async startRun(agentName: string, input: string, opts: StartRunOptions = {}): Promise<string> {
    if (!this.agents.has(agentName)) throw new Error(`unknown agent "${agentName}"`);
    const id = newId("run");
    await this.store.createRun({
      id,
      agent: agentName,
      input,
      priority: opts.priority,
      availableAt: opts.delayMs ? Date.now() + opts.delayMs : undefined,
    });
    await this.store.audit(opts.actor ?? "system", "run.create", id, {
      agent: agentName,
      priority: opts.priority,
      delayMs: opts.delayMs,
    });
    this.wake();
    return id;
  }

  /** Resolve when the run is terminal or paused for approval (and no longer executing). */
  async waitFor(runId: string): Promise<RunStatus> {
    const settled = (s?: RunStatus) => !!s && (TERMINAL.includes(s) || s === "waiting_approval");
    for (;;) {
      // Executing here: wait for this worker to finish (fast path, no polling).
      const local = this.active.get(runId);
      if (local) {
        await local.done;
        continue;
      }
      // Not claimed yet (or claimed by another process on the same file): wait for an event, polling as a fallback.
      const woke = new Promise<void>((resolve) => {
        const unsub = this.bus.subscribe(runId, (e) => {
          if (["run.completed", "run.failed", "run.paused"].includes(e.event.type)) {
            unsub();
            resolve();
          }
        });
        setTimeout(() => {
          unsub();
          resolve();
        }, 1000);
      });
      const run = await this.store.getRun(runId);
      if (!run) throw new Error(`run ${runId} not found`);
      if (settled(run.status) && !this.active.has(runId)) return run.status;
      if (this.active.has(runId)) continue;
      await woke;
    }
  }

  getRun(id: string) {
    return this.store.getRun(id);
  }

  listRuns(limit = 50) {
    return this.store.listRuns(limit);
  }

  listApprovals(filter: { status?: ApprovalStatus; runId?: string } = {}) {
    return this.store.listApprovals(filter);
  }

  async decideApproval(
    id: string,
    decision: "approved" | "denied",
    actor: string,
    reason?: string,
  ) {
    const a = await this.store.decideApproval(id, decision, actor, reason);
    if (!a) {
      const existing = await this.store.getApproval(id);
      throw new Error(existing ? `approval already ${existing.status}` : "approval not found");
    }
    await this.store.audit(actor, `approval.${decision}`, id, { runId: a.runId, reason });
    await this.bus.emit(a.runId, { type: "approval.decided", approvalId: id, decision, reason });
    const stillPending = await this.store.listApprovals({ runId: a.runId, status: "pending" });
    if (stillPending.length === 0) {
      // Back on the queue: the worker resumes it from the journal.
      await this.store.updateRun(a.runId, { status: "running", availableAt: Date.now() });
      this.wake();
    }
  }

  async cancel(runId: string, actor: string) {
    const r = await this.store.getRun(runId);
    if (!r || TERMINAL.includes(r.status)) return;
    await this.store.audit(actor, "run.cancel", runId);
    // Failing it in the store also stops any other holder of the run: its next lease renewal fails.
    await this.fail(runId, "cancelled");
    this.active.get(runId)?.ac.abort(new Cancelled("cancelled"));
  }

  // ---------- the worker ----------

  private wake() {
    this.wakeUp?.();
  }

  private async pullLoop() {
    const w = this.worker as Required<WorkerOptions>;
    while (!this.stopping) {
      const free = w.concurrency - this.active.size;
      let claimed = 0;
      if (free > 0) {
        try {
          const runs = await this.store.claimRuns(this.workerId, w.leaseMs, free);
          claimed = runs.length;
          for (const run of runs) this.process(run);
        } catch (err) {
          if (!this.stopping) console.error("[worker] claim failed:", errorMessage(err));
        }
      }
      if (this.stopping) break;
      if (free > 0 && claimed === free) continue; // probably more work waiting
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, w.pollMs);
        this.wakeUp = () => {
          clearTimeout(t);
          resolve();
        };
      });
      this.wakeUp = undefined;
    }
  }

  /** Runs this worker has claimed since start (for metrics and tests). */
  claimed = 0;

  private process(run: RunRow) {
    this.claimed++;
    const ac = new AbortController();
    const done = this.processRun(run, ac).finally(() => {
      this.active.delete(run.id);
      this.wake(); // a slot freed up
    });
    this.active.set(run.id, { ac, done });
  }

  private async processRun(run: RunRow, ac: AbortController) {
    const w = this.worker as Required<WorkerOptions>;
    const heartbeat = setInterval(async () => {
      const held = await this.store.renewLease(run.id, this.workerId, w.leaseMs).catch(() => true);
      if (!held) ac.abort(new LeaseLost("lease lost"));
    }, w.leaseMs / 3);
    let releaseDelay: number | null = 0; // null = don't touch the lease (it isn't ours any more)
    try {
      if (run.attempts > w.maxAttempts) {
        await this.fail(run.id, `gave up after ${w.maxAttempts} attempts`);
        return;
      }
      const agent = this.agents.get(run.agent);
      if (!agent) {
        await this.fail(run.id, `agent "${run.agent}" is not loaded on worker ${this.workerId}`);
        return;
      }
      await this.loop(run.id, run.input, run.status, agent, ac);
    } catch (err) {
      const reason: unknown = ac.signal.aborted ? ac.signal.reason : undefined;
      if (reason instanceof LeaseLost) {
        releaseDelay = null;
      } else if (reason instanceof Cancelled || reason instanceof ShuttingDown) {
        // cancel() already failed the run; on shutdown the run goes straight back to the queue.
      } else if (isRetryable(err) && run.attempts < w.maxAttempts) {
        releaseDelay = Math.min(w.retryBaseMs * 2 ** (run.attempts - 1), 5 * 60_000);
        await this.bus.emit(run.id, {
          type: "run.retrying",
          attempt: run.attempts,
          maxAttempts: w.maxAttempts,
          delayMs: releaseDelay,
          error: errorMessage(err),
        });
      } else {
        await this.fail(run.id, errorMessage(err));
      }
    } finally {
      clearInterval(heartbeat);
      if (releaseDelay !== null) {
        await this.store.releaseRun(run.id, this.workerId, releaseDelay).catch(() => {});
        if (releaseDelay > 0) setTimeout(() => this.wake(), releaseDelay + 5).unref?.();
      }
    }
  }

  // ---------- the loop ----------

  private async loop(
    runId: string,
    rawInput: string,
    status: RunStatus,
    agent: LoadedAgent,
    ac: AbortController,
  ) {
    const emit: Emit = (e) => this.bus.emit(runId, e);
    if (status === "queued") await emit({ type: "run.started", input: rawInput });
    await this.store.updateRun(runId, { status: "running" });

    const { config, definition } = agent;
    const tools = this.toolsFor(agent);
    const budget = new BudgetTracker(config.budget);
    const guard: GuardFn = async (stage, guards, text, toolName) => {
      const res = await this.steps.step(
        runId,
        `guard:${stage}:${toolName ?? ""}:${hash(text)}`,
        () =>
          runGuards(guards, text, { runId, agent: config.name, stage, toolName }, (g, verdict) => {
            void emit({ type: "guard.verdict", guard: g, stage, verdict });
          }),
      );
      return res.value;
    };

    try {
      const input = await guard("input", definition.guards?.input, rawInput);
      if (input.blocked)
        throw new Blocked(`input blocked by ${input.blocked.guard}: ${input.blocked.reason}`);

      const messages: ModelMessage[] = [{ role: "user", content: input.text }];
      const toolSet = this.toolSet(tools);

      for (let i = 0; ; i++) {
        budget.check(i);
        const models = [config.model, ...config.fallbacks];
        const { value: step, replayed } = await this.steps.step(
          runId,
          `model:${i}`,
          async (): Promise<ModelStep> => {
            await emit({ type: "model.request", step: i, model: config.model });
            const { result, model } = await withFallbacks(
              models,
              (m) =>
                generateText({
                  model: m,
                  instructions: config.instructions || undefined,
                  messages,
                  tools: toolSet,
                  maxOutputTokens: config.maxOutputTokens,
                  abortSignal: ac.signal,
                  maxRetries: 0,
                }),
              {
                onFallback: (from, to, error) =>
                  void emit({ type: "model.fallback", from, to, error }),
              },
            );
            return {
              model,
              text: result.text,
              messages: result.response.messages,
              toolCalls: result.toolCalls.map((c) => ({
                toolCallId: c.toolCallId,
                toolName: c.toolName,
                input: c.input,
              })),
              inputTokens: result.usage.inputTokens ?? 0,
              outputTokens: result.usage.outputTokens ?? 0,
            };
          },
        );
        const usd = costUsd(step.model, step.inputTokens, step.outputTokens);
        budget.addModel(step.inputTokens, step.outputTokens, usd);
        messages.push(...step.messages);
        if (!replayed) {
          await emit({
            type: "model.response",
            step: i,
            model: step.model,
            text: step.text,
            toolCalls: step.toolCalls.map((c) => ({
              id: c.toolCallId,
              name: c.toolName,
              input: c.input,
            })),
            usage: { inputTokens: step.inputTokens, outputTokens: step.outputTokens },
            costUsd: usd,
          });
        }
        await this.persistUsage(runId, budget);

        if (step.toolCalls.length === 0) {
          const out = await guard("output", definition.guards?.output, step.text);
          if (out.blocked)
            throw new Blocked(`output blocked by ${out.blocked.guard}: ${out.blocked.reason}`);
          await this.store.updateRun(runId, { status: "succeeded", output: out.text });
          await emit({ type: "run.completed", output: out.text });
          return;
        }

        // Execute tool calls in parallel, each one a durable step.
        let paused = false;
        const results = await Promise.all(
          step.toolCalls.map(async (call): Promise<ToolResultContent | null> => {
            budget.addToolCall();
            const outcome = await this.runTool(runId, agent, tools, call, ac.signal, emit, guard);
            if (outcome === "pending") {
              paused = true;
              return null;
            }
            if (outcome === "denied") {
              return {
                type: "tool-result",
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                output: { type: "execution-denied", reason: "denied by human reviewer" },
              };
            }
            return {
              type: "tool-result",
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              output: outcome.isError
                ? { type: "error-text", value: String(outcome.output) }
                : { type: "json", value: (outcome.output ?? null) as never },
            };
          }),
        );
        await this.persistUsage(runId, budget);
        if (paused) throw new Paused("waiting for approval");
        messages.push({
          role: "tool",
          content: results.filter((r): r is ToolResultContent => r !== null),
        });
      }
    } catch (err) {
      if (err instanceof Paused) {
        // Reaching a pause is progress: reset the retry budget for the next claim.
        await this.store.updateRun(runId, { status: "waiting_approval", attempts: 0 });
        await emit({ type: "run.paused", reason: err.message });
      } else if (err instanceof Blocked) {
        await this.store.updateRun(runId, { status: "blocked", error: err.message });
        await emit({ type: "run.failed", error: err.message });
      } else if (err instanceof BudgetExceeded) {
        await emit({ type: "budget.exceeded", limit: err.limit, value: err.value });
        await this.fail(runId, err.message);
      } else {
        // Model/infra errors and aborts: the worker decides between retry, requeue and fail.
        throw err;
      }
    }
  }

  private async runTool(
    runId: string,
    agent: LoadedAgent,
    tools: Map<string, AnyTool>,
    call: ModelStep["toolCalls"][number],
    signal: AbortSignal,
    emit: Emit,
    guard: GuardFn,
  ): Promise<ToolOutcome | "pending" | "denied"> {
    const def = tools.get(call.toolName);
    const fail = (msg: string): ToolOutcome => ({ output: msg, isError: true, durationMs: 0 });
    if (!def) return fail(`unknown tool ${call.toolName}`);
    const parsed = def.input.safeParse(call.input);
    if (!parsed.success) return fail(`invalid input: ${parsed.error.message}`);

    // Human-in-the-loop approval gate.
    const needs =
      typeof def.needsApproval === "function" ? def.needsApproval(parsed.data) : def.needsApproval;
    if (needs) {
      const existing = await this.store.findApproval(runId, call.toolCallId);
      if (!existing) {
        const approvalId = newId("apr", 16);
        const created = await this.store.createApproval({
          id: approvalId,
          runId,
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          input: call.input,
        });
        if (created) {
          await emit({
            type: "approval.requested",
            approvalId,
            toolCallId: call.toolCallId,
            name: call.toolName,
            input: call.input,
          });
        }
        return "pending";
      }
      if (existing.status === "pending") return "pending";
      if (existing.status === "denied") return "denied";
    }

    const { value, replayed } = await this.steps.step(
      runId,
      `tool:${call.toolCallId}`,
      async (): Promise<ToolOutcome> => {
        await emit({
          type: "tool.call",
          toolCallId: call.toolCallId,
          name: call.toolName,
          input: call.input,
        });
        const g = await guard(
          "tool-input",
          agent.definition.guards?.toolInput,
          JSON.stringify(call.input),
          call.toolName,
        );
        if (g.blocked) return fail(`blocked by ${g.blocked.guard}: ${g.blocked.reason}`);
        const started = performance.now();
        try {
          const toolSignal = AbortSignal.any([
            signal,
            AbortSignal.timeout(def.timeoutMs ?? 60_000),
          ]);
          const output = await Promise.race([
            Promise.resolve(
              def.execute(parsed.data, {
                runId,
                agent: agent.config.name,
                toolCallId: call.toolCallId,
                signal: toolSignal,
                log: (message, data) =>
                  console.log(`[${agent.config.name}:${call.toolName}] ${message}`, data ?? ""),
              }),
            ),
            new Promise<never>((_, reject) =>
              toolSignal.addEventListener("abort", () => reject(toolSignal.reason)),
            ),
          ]);
          const text = typeof output === "string" ? output : JSON.stringify(output);
          const og = await guard(
            "tool-output",
            agent.definition.guards?.toolOutput,
            text,
            call.toolName,
          );
          if (og.blocked)
            return fail(`output blocked by ${og.blocked.guard}: ${og.blocked.reason}`);
          return {
            output: og.text === text ? output : og.text,
            isError: false,
            durationMs: Math.round(performance.now() - started),
          };
        } catch (err) {
          // Run aborted (cancel, shutdown, lost lease): don't journal a tool error; the step
          // stays unrecorded so whoever resumes the run executes the tool again.
          if (signal.aborted) throw err;
          return {
            output: errorMessage(err),
            isError: true,
            durationMs: Math.round(performance.now() - started),
          };
        }
      },
    );
    if (!replayed) {
      await emit({
        type: "tool.result",
        toolCallId: call.toolCallId,
        name: call.toolName,
        output: value.output,
        isError: value.isError,
        durationMs: value.durationMs,
      });
    }
    return value;
  }

  /** The agent's own tools plus built-ins (memory) it opted into. */
  toolsFor(agent: LoadedAgent): Map<string, AnyTool> {
    const tools = new Map(agent.tools);
    if (agent.config.memory && this.memory) {
      for (const t of this.memory.tools(agent.config.name))
        if (!tools.has(t.name as string)) tools.set(t.name as string, t);
    }
    return tools;
  }

  private toolSet(tools: Map<string, AnyTool>): ToolSet {
    const set: ToolSet = {};
    // No execute(): the harness runs tools itself so it can journal, guard and gate them.
    for (const [name, def] of tools)
      set[name] = tool({ description: def.description, inputSchema: def.input });
    return set;
  }

  private persistUsage(runId: string, b: BudgetTracker) {
    const patch: RunPatch = {
      inputTokens: b.inputTokens,
      outputTokens: b.outputTokens,
      toolCalls: b.toolCalls,
      costUsd: b.costUsd,
    };
    return this.store.updateRun(runId, patch);
  }

  private async fail(runId: string, error: string) {
    await this.store.updateRun(runId, { status: "failed", error });
    await this.bus.emit(runId, { type: "run.failed", error });
  }
}

function hash(s: string): string {
  return Bun.hash(s).toString(36);
}

/**
 * Worth another attempt later? Client errors (bad request, auth, not found) won't fix
 * themselves; timeouts, rate limits, 5xx and network errors usually do. Unknown errors retry.
 */
export function isRetryable(err: unknown): boolean {
  const e = err as { statusCode?: number; isRetryable?: boolean; name?: string };
  if (typeof e?.statusCode === "number") {
    return (
      e.statusCode === 408 || e.statusCode === 409 || e.statusCode === 429 || e.statusCode >= 500
    );
  }
  if (e?.isRetryable === false) return false;
  if (e?.name === "AI_NoSuchToolError" || e?.name === "AI_InvalidPromptError") return false;
  return true;
}
