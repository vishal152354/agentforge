import { MockLanguageModelV4 } from "ai/test";

/** Calls seen per prompt text, shared across model instances so `fail N` spans retries. */
const calls = new Map<string, number>();

class MockApiError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

/**
 * Offline model for dev/tests ("mock/scripted"). Behaviour:
 *  - `sleep <ms>` anywhere in the user text -> wait that long first (honours abort)
 *  - `fail <n>` -> throw a 503 for the first n calls with this exact text, then carry on
 *  - `reject` -> always throw a 400
 *  - if the last message is a tool result -> summarise the tool outputs as text
 *  - else if the user text contains `use <tool> <json>` and that tool exists -> call it
 *  - else echo the user text
 */
export function createScriptedModel() {
  return new MockLanguageModelV4({
    provider: "mock",
    modelId: "scripted",
    doGenerate: async (opts) => {
      const first = opts.prompt.find((m) => m.role === "user");
      const firstText =
        first?.role === "user"
          ? first.content.map((p) => (p.type === "text" ? p.text : "")).join(" ")
          : "";
      const sleep = firstText.match(/sleep (\d+)/);
      if (sleep) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, Number(sleep[1]));
          opts.abortSignal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(opts.abortSignal?.reason);
          });
        });
      }
      if (/\breject\b/.test(firstText)) throw new MockApiError("mock: bad request", 400);
      const fail = firstText.match(/fail (\d+)/);
      if (fail) {
        const n = (calls.get(firstText) ?? 0) + 1;
        calls.set(firstText, n);
        if (n <= Number(fail[1])) throw new MockApiError(`mock: overloaded (call ${n})`, 503);
      }
      const usage = {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 },
      };
      const stop = { unified: "stop" as const, raw: "stop" };
      const last = opts.prompt.at(-1);
      if (last?.role === "tool") {
        const outputs = last.content
          .filter((p) => p.type === "tool-result")
          .map((p) => `${p.toolName}: ${JSON.stringify(p.output)}`);
        return {
          content: [{ type: "text", text: `Tool results -> ${outputs.join("; ")}` }],
          finishReason: stop,
          usage,
          warnings: [],
        };
      }
      const userText =
        last?.role === "user"
          ? last.content.map((p) => (p.type === "text" ? p.text : "")).join(" ")
          : "";
      const match = userText.match(/use (\w+)\s*(\{.*\})?/);
      const toolNames = (opts.tools ?? []).map((t) => t.name);
      if (match && toolNames.includes(match[1] as string)) {
        return {
          content: [
            {
              type: "tool-call",
              toolCallId: `call_${crypto.randomUUID().slice(0, 8)}`,
              toolName: match[1] as string,
              input: match[2] ?? "{}",
            },
          ],
          finishReason: { unified: "tool-calls" as const, raw: "tool_use" },
          usage,
          warnings: [],
        };
      }
      return {
        content: [{ type: "text", text: `echo: ${userText}` }],
        finishReason: stop,
        usage,
        warnings: [],
      };
    },
  });
}
