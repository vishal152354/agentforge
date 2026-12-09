import { Harness } from "@agentforge/core";
import { createApp } from "./app.ts";

/**
 * Start the HTTP + WebSocket server with the run queue worker in the same process.
 * WebSocket at /ws streams every run event.
 */
export async function serve(opts: { port?: number; harness?: Harness } = {}) {
  const harness = opts.harness ?? (await new Harness().init());
  const app = createApp(harness);
  const port = opts.port ?? Number(process.env.PORT || 4000);

  // Optional outbound webhook on run completion/failure.
  const hook = process.env.FORGE_WEBHOOK_URL;
  if (hook) {
    harness.bus.subscribe("*", (e) => {
      if (e.event.type === "run.completed" || e.event.type === "run.failed") {
        fetch(hook, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(e),
        }).catch((err) => console.error("webhook failed", err));
      }
    });
  }

  const server = Bun.serve<{ unsub?: () => void }>({
    port,
    idleTimeout: 0, // SSE connections are long-lived
    fetch(req, srv) {
      if (new URL(req.url).pathname === "/ws") {
        return srv.upgrade(req, { data: {} })
          ? undefined
          : new Response("upgrade failed", { status: 400 });
      }
      return app.fetch(req);
    },
    websocket: {
      open(ws) {
        ws.data.unsub = harness.bus.subscribe("*", (e) => ws.send(JSON.stringify(e)));
      },
      message() {},
      close(ws) {
        ws.data.unsub?.();
      },
    },
  });
  const shutdown = async () => {
    server.stop();
    await harness.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  console.log(
    `AgentForge listening on http://localhost:${server.port}  (${harness.agents.size} agents: ${[...harness.agents.keys()].join(", ")})`,
  );
  return { server, harness };
}
