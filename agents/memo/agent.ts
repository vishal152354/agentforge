import { injectionHeuristic, piiRedactor } from "@agentforge/core";
import { defineAgent } from "@agentforge/sdk";
import { FALLBACKS, MODEL } from "../models.ts";

export default defineAgent({
  name: "memo",
  description: "Assistant with long-term memory: remembers facts across runs.",
  model: MODEL,
  fallbacks: FALLBACKS,
  memory: true,
  budget: { maxSteps: 8, maxUsd: 0.5 },
  guards: { input: [injectionHeuristic], toolInput: [piiRedactor] },
});
