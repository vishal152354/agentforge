import type { Budget } from "@agentforge/sdk";

export class BudgetExceeded extends Error {
  constructor(
    public limit: string,
    public value: number,
  ) {
    super(`budget exceeded: ${limit} (${value})`);
  }
}

export class BudgetTracker {
  inputTokens = 0;
  outputTokens = 0;
  toolCalls = 0;
  costUsd = 0;
  constructor(private budget: Budget) {}

  addModel(input: number, output: number, usd: number) {
    this.inputTokens += input;
    this.outputTokens += output;
    this.costUsd += usd;
  }

  addToolCall() {
    this.toolCalls += 1;
  }

  /** Throws BudgetExceeded when any configured limit is crossed. */
  check(step: number) {
    const b = this.budget;
    const tokens = this.inputTokens + this.outputTokens;
    if (b.maxUsd !== undefined && this.costUsd > b.maxUsd)
      throw new BudgetExceeded("maxUsd", this.costUsd);
    if (b.maxTokens !== undefined && tokens > b.maxTokens)
      throw new BudgetExceeded("maxTokens", tokens);
    if (b.maxToolCalls !== undefined && this.toolCalls > b.maxToolCalls)
      throw new BudgetExceeded("maxToolCalls", this.toolCalls);
    if (step >= (b.maxSteps ?? 12)) throw new BudgetExceeded("maxSteps", step);
  }
}
