#!/usr/bin/env bun
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Harness, openStore } from "@agentforge/core";
import type { RunEvent } from "@agentforge/sdk";
import { serve } from "@agentforge/server";

const HELP = `forge — AgentForge CLI

  forge dev [--port 4000]          start the API + dashboard server (runs execute in the same process)
  forge run <agent> "<input>"      run an agent in the terminal, streaming events; approve tools here
  forge queue                      show queue depth for the server's database
  forge runs                       list the server's recent runs
  forge agents                     list agents in ./agents
  forge new <name>                 scaffold agents/<name>/ (agent.ts, instructions.md, tools/)

Data lives in one SQLite file (FORGE_DB, default .forge/forge.db); \`forge run\` uses .forge/cli.db.
Env: FORGE_MODEL=mock/scripted to run offline; ANTHROPIC_API_KEY for Claude; see .env.example`;

function flag(name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

const [cmd, ...args] = process.argv.slice(2);
const c = {
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  reset: "\x1b[0m",
};

function print(e: RunEvent) {
  switch (e.type) {
    case "model.response":
      if (e.text) console.log(`${c.cyan}assistant${c.reset} ${e.text}`);
      console.log(
        `${c.dim}  ${e.model} · ${e.usage.inputTokens}→${e.usage.outputTokens} tok · $${e.costUsd.toFixed(5)}${c.reset}`,
      );
      break;
    case "tool.call":
      console.log(`${c.yellow}tool${c.reset} ${e.name}(${JSON.stringify(e.input)})`);
      break;
    case "tool.result":
      console.log(
        `${e.isError ? c.red : c.dim}  → ${JSON.stringify(e.output).slice(0, 400)} (${e.durationMs}ms)${c.reset}`,
      );
      break;
    case "guard.verdict":
      console.log(
        `${c.yellow}guard${c.reset} ${e.guard} [${e.stage}] ${e.verdict.action}${"reason" in e.verdict ? `: ${e.verdict.reason}` : ""}`,
      );
      break;
    case "model.fallback":
      console.log(`${c.yellow}fallback${c.reset} ${e.from} → ${e.to}: ${e.error}`);
      break;
    case "budget.exceeded":
      console.log(`${c.red}budget${c.reset} ${e.limit} exceeded (${e.value})`);
      break;
    case "run.failed":
      console.log(`${c.red}failed${c.reset} ${e.error}`);
      break;
  }
}

async function run(agent: string, input: string) {
  // Separate file from the server's, so a running `forge dev` doesn't pick up terminal runs.
  const h = await new Harness({ store: await openStore({ url: ".forge/cli.db" }) }).init();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let runId = "";
  h.bus.subscribe("*", (e) => {
    if (e.runId === runId) print(e.event);
  });
  runId = await h.startRun(agent, input, { actor: "cli" });
  for (;;) {
    const status = await h.waitFor(runId);
    if (status !== "waiting_approval") {
      const r = await h.getRun(runId);
      if (!r) throw new Error("run vanished");
      const color = status === "succeeded" ? c.green : c.red;
      console.log(
        `\n${color}${status}${c.reset} ${c.dim}${runId} · ${r.inputTokens + r.outputTokens} tok · ${r.toolCalls} tools · $${r.costUsd.toFixed(5)}${c.reset}`,
      );
      if (r.output) console.log(`\n${r.output}`);
      rl.close();
      await h.close();
      process.exit(status === "succeeded" ? 0 : 1);
    }
    for (const a of await h.listApprovals({ runId, status: "pending" })) {
      const ans = await rl.question(
        `${c.yellow}approve${c.reset} ${a.toolName}(${JSON.stringify(a.input)})? [y/N] `,
      );
      await h.decideApproval(a.id, /^y/i.test(ans) ? "approved" : "denied", "cli");
    }
  }
}

function scaffold(name: string) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error("name must be lowercase kebab-case");
  const dir = join("agents", name);
  if (existsSync(dir)) throw new Error(`${dir} already exists`);
  mkdirSync(join(dir, "tools"), { recursive: true });
  Bun.write(
    join(dir, "agent.ts"),
    `import { injectionHeuristic, piiRedactor } from "@agentforge/core";
import { defineAgent } from "@agentforge/sdk";
import { FALLBACKS, MODEL } from "../models.ts";

export default defineAgent({
  name: "${name}",
  description: "",
  model: MODEL,
  fallbacks: FALLBACKS,
  budget: { maxSteps: 10, maxUsd: 1 },
  guards: { input: [injectionHeuristic, piiRedactor], output: [piiRedactor] },
});
`,
  );
  Bun.write(
    join(dir, "instructions.md"),
    `You are ${name}. Describe the job, the tools, and when to stop.\n`,
  );
  Bun.write(
    join(dir, "tools", "echo.ts"),
    `import { defineTool } from "@agentforge/sdk";
import { z } from "zod";

export default defineTool({
  description: "Echo the input back.",
  input: z.object({ text: z.string() }),
  execute: ({ text }) => ({ text }),
});
`,
  );
  console.log(`created ${dir}/`);
}

switch (cmd) {
  case "dev": {
    const port = flag("--port");
    await serve({ port: port ? Number(port) : undefined });
    break;
  }
  case "queue": {
    const store = await openStore();
    console.log(await store.queueStats());
    await store.close();
    break;
  }
  case "run": {
    const [agent, ...rest] = args;
    if (!agent || rest.length === 0) throw new Error('usage: forge run <agent> "<input>"');
    await run(agent, rest.join(" "));
    break;
  }
  case "agents": {
    const h = await new Harness({ store: await openStore({ url: ":memory:" }) }).init();
    for (const a of h.agents.values()) {
      console.log(
        `${c.cyan}${a.config.name}${c.reset}  ${a.config.model}  ${c.dim}${a.config.description}${c.reset}`,
      );
      for (const t of h.toolsFor(a).values())
        console.log(`  - ${t.name}${t.needsApproval ? " (approval)" : ""}`);
    }
    await h.close();
    break;
  }
  case "runs": {
    const store = await openStore();
    for (const r of await store.listRuns(20))
      console.log(
        `${r.id}  ${r.agent}  ${r.status}  $${r.costUsd.toFixed(5)}  ${new Date(r.createdAt).toISOString()}`,
      );
    await store.close();
    break;
  }
  case "new":
    scaffold(args[0] ?? "");
    break;
  default:
    console.log(HELP);
}
