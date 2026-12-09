# AgentForge

A self-hostable agent harness on Bun + TypeScript. Agents are directories, every model call
and tool call is a durable step, tools can require human approval, and guards and budgets
wrap the whole loop.

```
agents/<name>/agent.ts         defineAgent({ model, fallbacks, budget, guards })
agents/<name>/instructions.md  system instructions
agents/<name>/tools/*.ts       defineTool({ description, input: zod, needsApproval?, execute })
```

## Quick start

```bash
bun install
cp .env.example .env              # set ANTHROPIC_API_KEY, or FORGE_MODEL=mock/scripted to run offline
bun run --filter @agentforge/dashboard build
bun run dev                       # API + dashboard on http://localhost:4000
```

CLI:

```bash
bun forge agents
bun forge run hello "what time is it in Asia/Kolkata?"
bun forge new researcher
bun run --filter @agentforge/cli build   # single binary at dist/forge
```

Offline (no API key), the `mock/scripted` model calls a tool when you write
`use <tool> <json>`, e.g. `use calculate {"expression":"6*7"}`, and echoes otherwise.

## Storage

Everything (runs, events, step journal, approvals, audit log, memory) lives in one SQLite file,
`FORGE_DB` (default `.forge/forge.db`). No database server, no Docker. Tables are created on start.
`forge run` uses its own file, `.forge/cli.db`, so it doesn't compete with a running server.

## Run queue

Starting a run puts it on a queue (the `runs` table); a worker inside the server picks it up.

- **Priority and delayed start**: `POST /api/agents/:name/runs` accepts `priority` (higher first) and `delaySeconds`.
- **Concurrency**: up to `FORGE_WORKER_CONCURRENCY` runs (default 8) execute at once.
- **Retries**: model timeouts, rate limits, 5xx and network errors put the run back on the queue with backoff
  (2s, 4s, …), up to 3 attempts. Client errors (400, auth) fail immediately. Retries resume from the step
  journal, so finished steps don't run again.
- **Crash recovery**: a worker holds a 60s lease on each run and renews it while working. If the server dies,
  the lease expires and the run resumes from its journal on the next start.
- **Shutdown and cancel**: stopping the server puts in-flight runs back on the queue; cancelling stops a run
  straight away.
- `GET /api/queue` or `bun forge queue` shows how many runs are ready, delayed, executing or waiting for approval.

## Memory

Set `memory: true` on an agent (see `agents/memo`) to give it `remember` and `recall` tools.
Memories are partitioned by agent and scope, embedded with `FORGE_EMBED_MODEL`, and searched by
cosine similarity across the stored memories (fine for thousands of them).

| Embedding model                                                     | `FORGE_EMBED_DIMS` |
| ------------------------------------------------------------------- | ------------------ |
| `ollama/nomic-embed-text` (default; `ollama pull nomic-embed-text`) | 768                |
| `openai/text-embedding-3-small` (needs `OPENAI_API_KEY`)            | 1536               |
| `mock/hash` (offline, word overlap only; for tests)                 | any                |

`FORGE_EMBED_DIMS` must match the embedding model; a mismatched embedding is rejected.

## Tests

```bash
bun test
```

## Layout

| Path             | What it is                                                                                                                                                                                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/sdk`   | `defineAgent`, `defineTool`, `defineGuard`, Zod schemas, `RunEvent` types                                                                                                                                                                       |
| `packages/core`  | `Harness` (run loop), `StepEngine` (durable steps), `EventBus`, model gateway (fallbacks, retries, cost), guard pipeline, budgets, agent loader, `Memory` (embeddings + remember/recall tools), run queue worker, `store/` (SQLite via Drizzle) |
| `apps/server`    | Hono on `Bun.serve`: REST, SSE run streams, WebSocket `/ws`, inbound/outbound webhooks, API-key RBAC + audit log, serves the dashboard                                                                                                          |
| `apps/cli`       | `forge` CLI (`dev`, `run`, `queue`, `runs`, `agents`, `new`)                                                                                                                                                                                    |
| `apps/dashboard` | React + Vite + TanStack Query + Tailwind v4: agents, runs, live timeline, approvals                                                                                                                                                             |
| `agents/hello`   | Example agent: `get_time`, `calculate`, `write_note` (requires approval)                                                                                                                                                                        |
| `agents/memo`    | Example agent with long-term memory (`remember`, `recall`)                                                                                                                                                                                      |

## How a run works

1. Input guards run (`injectionHeuristic`, `piiRedactor`, or your own). A block ends the run as `blocked`.
2. Loop: `step("model:i")` calls the model through the gateway (primary model, then fallbacks, with retries).
   Tools are passed to the AI SDK without `execute`, so the harness runs them itself.
3. Each tool call: Zod validation → approval gate → tool-input guards → `step("tool:<id>")` with a timeout → tool-output guards.
   Errors go back to the model as `error-text`; denials as `execution-denied`.
4. A pending approval pauses the run (`waiting_approval`). Approving or denying resumes it: finished steps
   replay from the journal, so the model isn't called again for work already done.
5. Budgets (`maxSteps`, `maxUsd`, `maxTokens`, `maxToolCalls`) are checked every iteration.
6. Model or network failures are retried from the queue (see Run queue); after a crash, runs resume from their journal.

## API

| Method | Path                                                                                 | Role     |
| ------ | ------------------------------------------------------------------------------------ | -------- |
| GET    | `/api/agents`                                                                        | viewer   |
| POST   | `/api/agents/:name/runs` `{input, priority?, delaySeconds?}` (`?wait=true` to block) | operator |
| GET    | `/api/queue`                                                                         | viewer   |
| GET    | `/api/runs`, `/api/runs/:id`                                                         | viewer   |
| GET    | `/api/runs/:id/stream` (SSE, supports `Last-Event-ID`)                               | viewer   |
| POST   | `/api/runs/:id/cancel`                                                               | operator |
| GET    | `/api/approvals?status=pending`                                                      | viewer   |
| POST   | `/api/approvals/:id` `{decision: "approved"\|"denied", reason?}`                     | operator |
| GET    | `/api/audit`                                                                         | admin    |
| GET    | `/api/agents/:name/memory` (`?q=` to search, `&scope=`, `&limit=`)                   | viewer   |
| POST   | `/api/agents/:name/memory` `{content, scope?, metadata?}`                            | operator |
| DELETE | `/api/memory/:id`                                                                    | operator |
| POST   | `/hooks/:agent` (HMAC `x-forge-signature` with `FORGE_WEBHOOK_SECRET`)               | —        |
| WS     | `/ws` (all run events)                                                               | —        |

Auth: `FORGE_KEYS="key1:admin,key2:operator"` or `FORGE_API_KEY`. No keys means open local-dev mode.

## Models

`provider/model` strings: `anthropic/claude-opus-5-5` (default), `anthropic/claude-sonnet-5-5`,
`ollama/<model>`, `vllm/<model>`, `mock/scripted`. Prices for cost tracking are in
`packages/core/src/gateway.ts`. `FORGE_MODEL` overrides every agent's model.

## Guards

Built in: `injectionHeuristic`, `piiRedactor`, `maxLength(n)`, `modelGuard({ model, policy })`
(Zod verdict; point it at `ollama/qwen3guard` or `ollama/llama-guard3`), and `presidioGuard({ analyzerUrl, anonymizerUrl })`.
Guards run at four stages: `input`, `output`, `toolInput`, `toolOutput`. A guard that throws blocks (fails closed).

## Roadmap (rest of the stack)

Built: the core loop, durable steps, HITL approvals, guards, budgets, model gateway, Hono API, SSE/WS,
webhooks, RBAC + audit, CLI, dashboard, run queue, vector memory, all on one SQLite file.

Next, in rough order:

- **MCP**: load MCP servers as tools (AI SDK MCP client); expose agents as an MCP server.
- **Sandboxed execution**: E2B / Daytona, Docker + gVisor, Firecracker (Go `sandboxd`); credential broker.
- **Graph orchestrator**: multi-agent graphs on top of `step()`, React Flow builder, vis-network run graphs.
- **Channels**: Slack Bolt, discord.js, Telegram, Resend.
- **Better Auth** for user accounts; `zod-openapi` spec; OpenTelemetry + Langfuse; Sentry.
- **Evals**: `bun test` suites with scripted and real models.
