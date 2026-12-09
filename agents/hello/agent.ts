import { injectionHeuristic, piiRedactor } from "@agentforge/core";
import { defineAgent } from "@agentforge/sdk";

export default defineAgent({
  name: "hello",
  description: "Starter agent: tells the time, does math, and writes notes (with approval).",
  model: "anthropic/claude-opus-5-5",
  fallbacks: ["anthropic/claude-sonnet-5-5"],
  budget: { maxSteps: 8, maxUsd: 0.5, maxToolCalls: 10 },
  guards: {
    input: [injectionHeuristic, piiRedactor],
    output: [piiRedactor],
    toolOutput: [piiRedactor],
  },
});
