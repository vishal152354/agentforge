import { z } from "zod";

/** A guard verdict. `redact` rewrites the text and lets it through. */
export const GuardVerdictSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("allow") }),
  z.object({ action: z.literal("block"), reason: z.string() }),
  z.object({ action: z.literal("redact"), text: z.string(), reason: z.string() }),
]);
export type GuardVerdict = z.infer<typeof GuardVerdictSchema>;

export type GuardStage = "input" | "output" | "tool-input" | "tool-output";

export interface GuardContext {
  runId: string;
  agent: string;
  stage: GuardStage;
  toolName?: string;
}

export interface Guard {
  name: string;
  check(text: string, ctx: GuardContext): GuardVerdict | Promise<GuardVerdict>;
}

export interface ToolContext {
  runId: string;
  agent: string;
  toolCallId: string;
  signal: AbortSignal;
  log: (message: string, data?: unknown) => void;
}

export interface ToolDefinition<I = unknown, O = unknown> {
  /** Defaults to the file name when loaded from an agent's tools/ directory. */
  name?: string;
  description: string;
  input: z.ZodType<I>;
  /** Human-in-the-loop: pause the run until someone approves this call. */
  needsApproval?: boolean | ((input: I) => boolean);
  timeoutMs?: number;
  execute(input: I, ctx: ToolContext): O | Promise<O>;
}

export function defineTool<I, O>(def: ToolDefinition<I, O>): ToolDefinition<I, O> {
  return def;
}

export const BudgetSchema = z.object({
  maxUsd: z.number().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  maxToolCalls: z.number().int().positive().optional(),
  maxSteps: z.number().int().positive().default(12),
});
export type Budget = z.input<typeof BudgetSchema>;

export const AgentConfigSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase kebab-case"),
  description: z.string().default(""),
  /** "provider/model", e.g. anthropic/claude-opus-5-5, ollama/llama3.2, mock/scripted */
  model: z.string(),
  /** Tried in order when the primary model fails after retries. */
  fallbacks: z.array(z.string()).default([]),
  /** Inline instructions. instructions.md in the agent directory is appended. */
  instructions: z.string().default(""),
  budget: BudgetSchema.default({ maxSteps: 12 }),
  maxOutputTokens: z.number().int().positive().default(16000),
  /** Give the agent `remember` / `recall` tools backed by vector memory. */
  memory: z.boolean().default(false),
});

export interface AgentDefinition extends z.input<typeof AgentConfigSchema> {
  guards?: {
    input?: Guard[];
    output?: Guard[];
    toolInput?: Guard[];
    toolOutput?: Guard[];
  };
  /** Extra tools defined inline (in addition to tools/*.ts). */
  tools?: ToolDefinition<any, any>[];
}

export function defineAgent(def: AgentDefinition): AgentDefinition {
  return def;
}

export function defineGuard(guard: Guard): Guard {
  return guard;
}

export type RunStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "succeeded"
  | "failed"
  | "blocked";

export type RunEvent =
  | { type: "run.started"; input: string }
  | { type: "model.request"; step: number; model: string }
  | {
      type: "model.response";
      step: number;
      model: string;
      text: string;
      toolCalls: { id: string; name: string; input: unknown }[];
      usage: Usage;
      costUsd: number;
    }
  | { type: "model.fallback"; from: string; to: string; error: string }
  | { type: "tool.call"; toolCallId: string; name: string; input: unknown }
  | {
      type: "tool.result";
      toolCallId: string;
      name: string;
      output: unknown;
      isError: boolean;
      durationMs: number;
    }
  | {
      type: "approval.requested";
      approvalId: string;
      toolCallId: string;
      name: string;
      input: unknown;
    }
  | {
      type: "approval.decided";
      approvalId: string;
      decision: "approved" | "denied";
      reason?: string;
    }
  | { type: "guard.verdict"; guard: string; stage: GuardStage; verdict: GuardVerdict }
  | { type: "budget.exceeded"; limit: string; value: number }
  | { type: "run.completed"; output: string }
  | { type: "run.failed"; error: string }
  | { type: "run.paused"; reason: string }
  | { type: "run.retrying"; attempt: number; maxAttempts: number; delayMs: number; error: string };

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}
