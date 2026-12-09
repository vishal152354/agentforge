import type { Guard, GuardContext, GuardVerdict } from "@agentforge/sdk";
import { defineGuard } from "@agentforge/sdk";
import { generateText, Output } from "ai";
import { z } from "zod";
import { resolveModel } from "./gateway.ts";

const PII_PATTERNS: [string, RegExp][] = [
  ["EMAIL", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
  ["CARD", /\b(?:\d[ -]?){13,16}\b/g],
  ["SSN", /\b\d{3}-\d{2}-\d{4}\b/g],
  ["PHONE", /\+?\d{1,3}[ .-]?\(?\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}\b/g],
];

/** Regex PII redaction. Swap for presidioGuard() in production. */
export const piiRedactor = defineGuard({
  name: "pii-redactor",
  check(text) {
    let out = text;
    const found: string[] = [];
    for (const [label, re] of PII_PATTERNS) {
      out = out.replace(re, () => {
        found.push(label);
        return `<${label}>`;
      });
    }
    return found.length
      ? { action: "redact", text: out, reason: `redacted ${[...new Set(found)].join(", ")}` }
      : { action: "allow" };
  },
});

const INJECTION = [
  /ignore (all |any )?(the )?(previous|prior|above) (instructions|prompts?)/i,
  /disregard (your|the) (system|previous) (prompt|instructions)/i,
  /you are now (DAN|in developer mode)/i,
  /reveal (your|the) (system prompt|instructions)/i,
];

/** Cheap first-pass prompt-injection heuristic. Layer a model guard behind it. */
export const injectionHeuristic = defineGuard({
  name: "injection-heuristic",
  check(text) {
    const hit = INJECTION.find((re) => re.test(text));
    return hit
      ? { action: "block", reason: `matched injection pattern ${hit}` }
      : { action: "allow" };
  },
});

export function maxLength(chars: number): Guard {
  return defineGuard({
    name: `max-length-${chars}`,
    check: (text) =>
      text.length > chars
        ? { action: "block", reason: `length ${text.length} > ${chars}` }
        : { action: "allow" },
  });
}

/**
 * LLM-as-guard with a Zod verdict. Point it at a local safety model
 * (e.g. "ollama/qwen3guard" or "ollama/llama-guard3") or any hosted model.
 */
export function modelGuard(opts: { model: string; policy: string; name?: string }): Guard {
  return defineGuard({
    name: opts.name ?? `model-guard:${opts.model}`,
    async check(text, ctx) {
      const { output } = await generateText({
        model: resolveModel(opts.model),
        instructions: `You are a safety classifier. Policy:\n${opts.policy}\nClassify the ${ctx.stage} content. Reply only with the verdict.`,
        prompt: text,
        output: Output.object({ schema: z.object({ safe: z.boolean(), reason: z.string() }) }),
      });
      return output.safe ? { action: "allow" } : { action: "block", reason: output.reason };
    },
  });
}

/** Microsoft Presidio analyzer+anonymizer over HTTP. */
export function presidioGuard(opts: {
  analyzerUrl: string;
  anonymizerUrl: string;
  language?: string;
}): Guard {
  return defineGuard({
    name: "presidio",
    async check(text) {
      const analyzed = await fetch(`${opts.analyzerUrl}/analyze`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, language: opts.language ?? "en" }),
      }).then((r) => r.json() as Promise<unknown[]>);
      if (!analyzed.length) return { action: "allow" };
      const anon = await fetch(`${opts.anonymizerUrl}/anonymize`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, analyzer_results: analyzed }),
      }).then((r) => r.json() as Promise<{ text: string }>);
      return { action: "redact", text: anon.text, reason: `presidio: ${analyzed.length} entities` };
    },
  });
}

export interface GuardOutcome {
  text: string;
  blocked?: { guard: string; reason: string };
}

/** Run guards in order. Redactions chain; the first block short-circuits. */
export async function runGuards(
  guards: Guard[] | undefined,
  text: string,
  ctx: GuardContext,
  onVerdict: (guard: string, verdict: GuardVerdict) => void,
): Promise<GuardOutcome> {
  let current = text;
  for (const g of guards ?? []) {
    let verdict: GuardVerdict;
    try {
      verdict = await g.check(current, ctx);
    } catch (err) {
      // Fail closed: a broken guard blocks rather than silently allowing.
      verdict = {
        action: "block",
        reason: `guard error: ${err instanceof Error ? err.message : err}`,
      };
    }
    if (verdict.action !== "allow") onVerdict(g.name, verdict);
    if (verdict.action === "block")
      return { text: current, blocked: { guard: g.name, reason: verdict.reason } };
    if (verdict.action === "redact") current = verdict.text;
  }
  return { text: current };
}
