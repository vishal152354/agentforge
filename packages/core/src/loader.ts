import { existsSync, readdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { AgentConfigSchema, type AgentDefinition, type ToolDefinition } from "@agentforge/sdk";
import type { z } from "zod";

export interface LoadedAgent {
  config: z.output<typeof AgentConfigSchema>;
  definition: AgentDefinition;
  tools: Map<string, ToolDefinition<any, any>>;
  dir: string;
}

/**
 * Agent-as-directory:
 *   agents/<name>/agent.ts         default export defineAgent({...})
 *   agents/<name>/instructions.md  optional, appended to instructions
 *   agents/<name>/tools/*.ts       default export defineTool({...}); name defaults to file name
 */
export async function loadAgent(dir: string): Promise<LoadedAgent> {
  const abs = resolve(dir);
  const mod = await import(join(abs, "agent.ts"));
  const definition = mod.default as AgentDefinition;
  if (!definition) throw new Error(`${abs}/agent.ts has no default export`);
  const config = AgentConfigSchema.parse({ ...definition, name: definition.name || basename(abs) });
  // Env overrides for every agent: FORGE_MODEL, and FORGE_FALLBACKS as a comma-separated list.
  if (process.env.FORGE_MODEL) {
    config.model = process.env.FORGE_MODEL;
    config.fallbacks = (process.env.FORGE_FALLBACKS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const md = join(abs, "instructions.md");
  if (existsSync(md))
    config.instructions = [config.instructions, await Bun.file(md).text()]
      .filter(Boolean)
      .join("\n\n");

  const tools = new Map<string, ToolDefinition<any, any>>();
  const toolsDir = join(abs, "tools");
  if (existsSync(toolsDir)) {
    for (const file of readdirSync(toolsDir).filter(
      (f) => /\.(ts|js)$/.test(f) && !f.endsWith(".test.ts"),
    )) {
      const t = (await import(join(toolsDir, file))).default as ToolDefinition<any, any>;
      const name = t.name ?? file.replace(/\.(ts|js)$/, "");
      tools.set(name, { ...t, name });
    }
  }
  for (const t of definition.tools ?? []) {
    if (!t.name) throw new Error(`inline tool in ${config.name} is missing a name`);
    tools.set(t.name, t);
  }
  for (const name of tools.keys()) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name))
      throw new Error(`invalid tool name "${name}" in ${config.name}`);
  }
  return { config, definition, tools, dir: abs };
}

export async function loadAgents(
  root = process.env.FORGE_AGENTS_DIR || "agents",
): Promise<Map<string, LoadedAgent>> {
  const out = new Map<string, LoadedAgent>();
  if (!existsSync(root)) return out;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !existsSync(join(root, entry.name, "agent.ts"))) continue;
    const agent = await loadAgent(join(root, entry.name));
    out.set(agent.config.name, agent);
  }
  return out;
}
