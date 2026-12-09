import { injectionHeuristic, piiRedactor } from "@agentforge/core";
import { defineAgent } from "@agentforge/sdk";

export default defineAgent({
  name: "memo",
  description: "Assistant with long-term memory: remembers facts across runs (pgvector).",
  model: "anthropic/claude-opus-5-5",
  fallbacks: ["anthropic/claude-sonnet-5-5"],
  memory: true,
  budget: { maxSteps: 8, maxUsd: 0.5 },
  guards: { input: [injectionHeuristic], toolInput: [piiRedactor] },
});
