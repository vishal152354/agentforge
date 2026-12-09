import type { RunEvent } from "@agentforge/sdk";

export interface Agent {
  name: string;
  description: string;
  model: string;
  fallbacks: string[];
  budget: { maxSteps?: number; maxUsd?: number; maxTokens?: number; maxToolCalls?: number };
  tools: { name: string; description: string; needsApproval: boolean }[];
}

export interface Run {
  id: string;
  agent: string;
  status: string;
  input: string;
  output: string | null;
  error: string | null;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  costUsd: number;
  createdAt: number;
  updatedAt: number;
}

export interface Approval {
  id: string;
  runId: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  status: "pending" | "approved" | "denied";
  reason: string | null;
  decidedBy: string | null;
  createdAt: number;
}

export interface StoredEvent {
  id: number;
  runId: string;
  ts: number;
  event: RunEvent;
}

export interface RunDetail extends Run {
  events: StoredEvent[];
  approvals: Approval[];
}

const TOKEN_KEY = "forge.token";
export const getToken = () => {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
};
export const setToken = (t: string) => {
  try {
    localStorage.setItem(TOKEN_KEY, t);
  } catch {}
};

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken();
  const res = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : `HTTP ${res.status}`);
  return body as T;
}

export const api = {
  agents: () => req<Agent[]>("/api/agents"),
  runs: () => req<Run[]>("/api/runs"),
  run: (id: string) => req<RunDetail>(`/api/runs/${id}`),
  approvals: () => req<Approval[]>("/api/approvals?status=pending"),
  startRun: (agent: string, input: string) =>
    req<Run>(`/api/agents/${agent}/runs`, { method: "POST", body: JSON.stringify({ input }) }),
  cancel: (id: string) => req(`/api/runs/${id}/cancel`, { method: "POST" }),
  decide: (id: string, decision: "approved" | "denied") =>
    req(`/api/approvals/${id}`, { method: "POST", body: JSON.stringify({ decision }) }),
  streamUrl: (id: string) => {
    const t = getToken();
    return `/api/runs/${id}/stream${t ? `?token=${encodeURIComponent(t)}` : ""}`;
  },
};
