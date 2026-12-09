import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  type Agent,
  type Approval,
  api,
  getToken,
  type Run,
  type StoredEvent,
  setToken,
} from "./api.ts";

const STATUS: Record<string, string> = {
  queued: "bg-zinc-700 text-zinc-200",
  running: "bg-sky-900 text-sky-200",
  waiting_approval: "bg-amber-900 text-amber-200",
  succeeded: "bg-emerald-900 text-emerald-200",
  failed: "bg-rose-900 text-rose-200",
  blocked: "bg-fuchsia-900 text-fuchsia-200",
};

function Badge({ status }: { status: string }) {
  return (
    <span
      className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${STATUS[status] ?? "bg-zinc-800"}`}
    >
      {status.replace("_", " ")}
    </span>
  );
}

function useHashRoute(): [string, (h: string) => void] {
  const [hash, setHash] = useState(() => location.hash.slice(1));
  useEffect(() => {
    const on = () => setHash(location.hash.slice(1));
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return [hash, (h) => (location.hash = h)];
}

export function App() {
  const [route, go] = useHashRoute();
  const agents = useQuery({ queryKey: ["agents"], queryFn: api.agents, refetchInterval: false });
  const runs = useQuery({ queryKey: ["runs"], queryFn: api.runs });
  const approvals = useQuery({ queryKey: ["approvals"], queryFn: api.approvals });
  const runId = route.startsWith("run/") ? route.slice(4) : undefined;

  return (
    <div className="flex h-full flex-col md:flex-row">
      <aside className="flex w-full shrink-0 flex-col gap-4 border-zinc-800 border-b p-4 md:w-80 md:border-r md:border-b-0">
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={() => go("")}
            className="font-semibold tracking-tight text-zinc-50"
          >
            AgentForge
          </button>
          <TokenButton />
        </div>
        {agents.error && <p className="text-rose-400 text-sm">{String(agents.error.message)}</p>}
        <section>
          <h2 className="mb-2 text-[11px] text-zinc-500 uppercase tracking-wider">Agents</h2>
          <div className="flex flex-col gap-2">
            {agents.data?.map((a) => (
              <AgentCard key={a.name} agent={a} onStarted={(id) => go(`run/${id}`)} />
            ))}
          </div>
        </section>
        <section className="min-h-0 flex-1 overflow-auto">
          <h2 className="mb-2 text-[11px] text-zinc-500 uppercase tracking-wider">Recent runs</h2>
          <ul className="flex flex-col">
            {runs.data?.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => go(`run/${r.id}`)}
                  className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-zinc-900 ${r.id === runId ? "bg-zinc-900" : ""}`}
                >
                  <span className="truncate">
                    <span className="text-zinc-400">{r.agent}</span> {r.input}
                  </span>
                  <Badge status={r.status} />
                </button>
              </li>
            ))}
          </ul>
        </section>
      </aside>
      <main className="min-w-0 flex-1 overflow-auto p-4 md:p-6">
        {runId ? (
          <RunView id={runId} />
        ) : (
          <Overview
            runs={runs.data ?? []}
            approvals={approvals.data ?? []}
            onOpen={(id) => go(`run/${id}`)}
          />
        )}
      </main>
    </div>
  );
}

function TokenButton() {
  return (
    <button
      type="button"
      className="text-xs text-zinc-500 hover:text-zinc-300"
      onClick={() => {
        const t = prompt("API key (leave blank for local dev mode)", getToken());
        if (t !== null) {
          setToken(t);
          location.reload();
        }
      }}
    >
      {getToken() ? "key set" : "set key"}
    </button>
  );
}

function AgentCard({ agent, onStarted }: { agent: Agent; onStarted: (id: string) => void }) {
  const [input, setInput] = useState("");
  const qc = useQueryClient();
  const start = useMutation({
    mutationFn: () => api.startRun(agent.name, input),
    onSuccess: (run) => {
      setInput("");
      qc.invalidateQueries({ queryKey: ["runs"] });
      onStarted(run.id);
    },
  });
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-3">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium text-zinc-100">{agent.name}</span>
        <span className="truncate font-mono text-[11px] text-zinc-500">{agent.model}</span>
      </div>
      <p className="mt-1 text-xs text-zinc-400">{agent.description}</p>
      <div className="mt-2 flex flex-wrap gap-1">
        {agent.tools.map((t) => (
          <span
            key={t.name}
            title={t.description}
            className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300"
          >
            {t.name}
            {t.needsApproval && " ✋"}
          </span>
        ))}
      </div>
      <form
        className="mt-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (input.trim()) start.mutate();
        }}
      >
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Ask this agent…"
          className="min-w-0 flex-1 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-sm outline-none focus:border-zinc-500"
        />
        <button
          type="submit"
          disabled={start.isPending}
          className="rounded bg-zinc-100 px-3 py-1 font-medium text-sm text-zinc-900 disabled:opacity-50"
        >
          Run
        </button>
      </form>
      {start.error && <p className="mt-1 text-rose-400 text-xs">{start.error.message}</p>}
    </div>
  );
}

function Overview({
  runs,
  approvals,
  onOpen,
}: {
  runs: Run[];
  approvals: Approval[];
  onOpen: (id: string) => void;
}) {
  const cost = runs.reduce((s, r) => s + r.costUsd, 0);
  const tokens = runs.reduce((s, r) => s + r.inputTokens + r.outputTokens, 0);
  const failed = runs.filter((r) => r.status === "failed" || r.status === "blocked").length;
  const stats = [
    ["Runs", runs.length],
    ["Failed / blocked", failed],
    ["Tokens", tokens.toLocaleString()],
    ["Spend", `$${cost.toFixed(4)}`],
  ];
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {stats.map(([k, v]) => (
          <div key={k} className="rounded-lg border border-zinc-800 p-3">
            <div className="text-xs text-zinc-500">{k}</div>
            <div className="mt-1 font-semibold text-xl text-zinc-50 tabular-nums">{v}</div>
          </div>
        ))}
      </div>
      <section>
        <h2 className="mb-2 font-medium text-sm text-zinc-300">Pending approvals</h2>
        {approvals.length === 0 ? (
          <p className="text-sm text-zinc-500">Nothing waiting on a human.</p>
        ) : (
          <div className="flex flex-col gap-2">
            {approvals.map((a) => (
              <ApprovalCard key={a.id} approval={a} onOpen={() => onOpen(a.runId)} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function ApprovalCard({ approval, onOpen }: { approval: Approval; onOpen?: () => void }) {
  const qc = useQueryClient();
  const decide = useMutation({
    mutationFn: (d: "approved" | "denied") => api.decide(approval.id, d),
    onSuccess: () => qc.invalidateQueries(),
  });
  return (
    <div className="rounded-lg border border-amber-800/60 bg-amber-950/30 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-sm text-amber-200">{approval.toolName}</span>
        {onOpen && (
          <button
            type="button"
            onClick={onOpen}
            className="text-xs text-zinc-400 hover:text-zinc-200"
          >
            {approval.runId} →
          </button>
        )}
      </div>
      <pre className="mt-2 overflow-auto rounded bg-zinc-950 p-2 text-xs text-zinc-300">
        {JSON.stringify(approval.input, null, 2)}
      </pre>
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          disabled={decide.isPending}
          onClick={() => decide.mutate("approved")}
          className="rounded bg-emerald-600 px-3 py-1 text-sm text-white disabled:opacity-50"
        >
          Approve
        </button>
        <button
          type="button"
          disabled={decide.isPending}
          onClick={() => decide.mutate("denied")}
          className="rounded bg-zinc-800 px-3 py-1 text-sm disabled:opacity-50"
        >
          Deny
        </button>
        {decide.error && <span className="text-rose-400 text-xs">{decide.error.message}</span>}
      </div>
    </div>
  );
}

function RunView({ id }: { id: string }) {
  const qc = useQueryClient();
  const run = useQuery({
    queryKey: ["run", id],
    queryFn: () => api.run(id),
    refetchInterval: false,
  });
  const [live, setLive] = useState<StoredEvent[]>([]);

  // Live events over SSE; refresh run metadata on state changes.
  useEffect(() => {
    setLive([]);
    const es = new EventSource(api.streamUrl(id));
    const on = (msg: MessageEvent) => {
      const e = JSON.parse(msg.data) as StoredEvent;
      setLive((prev) => (prev.some((p) => p.id === e.id) ? prev : [...prev, e]));
      if (/^(run|approval)\./.test(e.event.type)) {
        qc.invalidateQueries({ queryKey: ["run", id] });
        qc.invalidateQueries({ queryKey: ["runs"] });
        qc.invalidateQueries({ queryKey: ["approvals"] });
      }
    };
    const types = [
      "run.started",
      "model.request",
      "model.response",
      "model.fallback",
      "tool.call",
      "tool.result",
      "approval.requested",
      "approval.decided",
      "guard.verdict",
      "budget.exceeded",
      "run.completed",
      "run.failed",
      "run.paused",
      "run.retrying",
    ];
    for (const t of types) es.addEventListener(t, on);
    return () => es.close();
  }, [id, qc]);

  const r = run.data;
  if (run.error) return <p className="text-rose-400">{run.error.message}</p>;
  if (!r) return <p className="text-zinc-500">Loading…</p>;
  const events = live.length ? live : r.events;
  const pending = r.approvals.filter((a) => a.status === "pending");

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-5">
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="font-semibold text-lg text-zinc-50">{r.agent}</h1>
        <Badge status={r.status} />
        <span className="font-mono text-xs text-zinc-500">{r.id}</span>
        <span className="ml-auto text-xs text-zinc-400 tabular-nums">
          {(r.inputTokens + r.outputTokens).toLocaleString()} tok · {r.toolCalls} tools · $
          {r.costUsd.toFixed(5)}
        </span>
        {["running", "queued", "waiting_approval"].includes(r.status) && (
          <button
            type="button"
            onClick={() => api.cancel(r.id)}
            className="rounded bg-zinc-800 px-2 py-1 text-xs"
          >
            Cancel
          </button>
        )}
      </header>
      <Block label="Input">{r.input}</Block>
      {pending.map((a) => (
        <ApprovalCard key={a.id} approval={a} />
      ))}
      {r.output && <Block label="Output">{r.output}</Block>}
      {r.error && (
        <Block label="Error" tone="error">
          {r.error}
        </Block>
      )}
      <section>
        <h2 className="mb-2 text-[11px] text-zinc-500 uppercase tracking-wider">Timeline</h2>
        <ol className="relative flex flex-col gap-1 border-zinc-800 border-l pl-4">
          {events.map((e) => (
            <TimelineItem key={e.id} e={e} />
          ))}
        </ol>
      </section>
    </div>
  );
}

function Block({
  label,
  children,
  tone,
}: {
  label: string;
  children: React.ReactNode;
  tone?: "error";
}) {
  return (
    <div>
      <div className="mb-1 text-[11px] text-zinc-500 uppercase tracking-wider">{label}</div>
      <div
        className={`whitespace-pre-wrap rounded-lg border p-3 text-sm ${tone === "error" ? "border-rose-900 bg-rose-950/30 text-rose-200" : "border-zinc-800 bg-zinc-900/50"}`}
      >
        {children}
      </div>
    </div>
  );
}

function TimelineItem({ e }: { e: StoredEvent }) {
  const ev = e.event;
  const time = new Date(e.ts).toLocaleTimeString();
  let detail: React.ReactNode = null;
  let color = "bg-zinc-600";
  switch (ev.type) {
    case "model.response":
      color = "bg-sky-500";
      detail = (
        <>
          {ev.text && <p className="whitespace-pre-wrap text-zinc-200">{ev.text}</p>}
          <p className="text-zinc-500">
            {ev.model} · {ev.usage.inputTokens}→{ev.usage.outputTokens} tok · $
            {ev.costUsd.toFixed(5)}
            {ev.toolCalls.length > 0 && ` · calls ${ev.toolCalls.map((c) => c.name).join(", ")}`}
          </p>
        </>
      );
      break;
    case "tool.call":
      color = "bg-amber-500";
      detail = <code className="text-zinc-300">{`${ev.name}(${JSON.stringify(ev.input)})`}</code>;
      break;
    case "tool.result":
      color = ev.isError ? "bg-rose-500" : "bg-emerald-500";
      detail = (
        <pre className="overflow-auto text-zinc-400">
          {JSON.stringify(ev.output, null, 2)?.slice(0, 2000)} · {ev.durationMs}ms
        </pre>
      );
      break;
    case "approval.requested":
      color = "bg-amber-400";
      detail = <span className="text-amber-200">{ev.name} needs approval</span>;
      break;
    case "approval.decided":
      color = ev.decision === "approved" ? "bg-emerald-500" : "bg-rose-500";
      detail = <span>{ev.decision}</span>;
      break;
    case "guard.verdict":
      color = "bg-fuchsia-500";
      detail = (
        <span>
          {ev.guard} [{ev.stage}] {ev.verdict.action}
          {"reason" in ev.verdict && `: ${ev.verdict.reason}`}
        </span>
      );
      break;
    case "model.fallback":
      color = "bg-orange-500";
      detail = <span>{`${ev.from} → ${ev.to}: ${ev.error}`}</span>;
      break;
    case "run.failed":
      color = "bg-rose-500";
      detail = <span className="text-rose-300">{ev.error}</span>;
      break;
    case "run.completed":
      color = "bg-emerald-500";
      break;
    case "budget.exceeded":
      color = "bg-rose-500";
      detail = <span>{`${ev.limit} = ${ev.value}`}</span>;
      break;
    case "run.retrying":
      color = "bg-orange-500";
      detail = (
        <span className="text-orange-200">
          {`attempt ${ev.attempt}/${ev.maxAttempts} failed: ${ev.error}. Retrying in ${(ev.delayMs / 1000).toFixed(1)}s`}
        </span>
      );
      break;
  }
  return (
    <li className="relative py-1 text-xs">
      <span className={`-left-[21px] absolute top-2 h-2 w-2 rounded-full ${color}`} />
      <div className="flex gap-2">
        <span className="font-mono text-zinc-300">{ev.type}</span>
        <span className="text-zinc-600">{time}</span>
      </div>
      {detail && <div className="mt-0.5">{detail}</div>}
    </li>
  );
}
