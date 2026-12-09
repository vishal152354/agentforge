import { defineTool } from "@agentforge/sdk";
import { z } from "zod";

export default defineTool({
  description: "Evaluate an arithmetic expression with + - * / ( ) and decimals.",
  input: z.object({ expression: z.string().max(200) }),
  execute: ({ expression }) => {
    if (!/^[\d\s+\-*/().]+$/.test(expression)) throw new Error("only arithmetic is allowed");
    const value = Function(`"use strict"; return (${expression});`)() as number;
    if (!Number.isFinite(value)) throw new Error("result is not finite");
    return { expression, value };
  },
});
