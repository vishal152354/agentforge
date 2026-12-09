import { injectionHeuristic, piiRedactor } from "@agentforge/core";
import { defineAgent } from "@agentforge/sdk";
import { FALLBACKS, MODEL } from "../models.ts";

export default defineAgent({
  name: "hello",
  description: "Starter agent: tells the time, does math, and writes notes (with approval).",
  model: MODEL,
  fallbacks: FALLBACKS,
  budget: { maxSteps: 8, maxUsd: 0.5, maxToolCalls: 10 },
  guards: {
    input: [injectionHeuristic, piiRedactor],
    output: [piiRedactor],
    toolOutput: [piiRedactor],
  },
});
