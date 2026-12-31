/** Local web server: the page, a REST API, live updates over a WebSocket, and the host for driver runs. */
import type { App } from "../core/types.ts";
import page from "../../web/index.html";
import { createApi } from "./api.ts";
import { Changes } from "./changes.ts";
import { defaultDeps, type ServerDeps } from "./deps.ts";
import { Groomer } from "./groom.ts";
import { errorResponse, isTrusted, toErrorResponse } from "./http.ts";
import { Hub, type SocketData } from "./hub.ts";
import { Jobs } from "./jobs.ts";
import { Outcomes } from "./outcomes.ts";
import { pageFile } from "./page.ts";
import type { ClientMessage } from "./protocol.ts";

export type { ServerDeps } from "./deps.ts";

export interface ServerOptions {
  /** 0 picks a free port. */
  port: number;
  deps?: Partial<ServerDeps>;
  /** How often published pull requests are checked. Default five minutes. */
  outcomesEveryMs?: number;
}

/** Longest wait for running agents to wind down on stop. */
const STOP_WAIT_MS = 5000;

export async function startServer(app: App, opts: ServerOptions): Promise<{ url: string; stop(): Promise<void> }> {
  const deps: ServerDeps = { ...defaultDeps, ...opts.deps };
  const hub = new Hub();
  const changes = new Changes((change) => hub.broadcast(change));

  const jobs = new Jobs(app, {
    onJob: (job) => hub.broadcast({ type: "job", job }),
    onDriverEvent(event) {
      hub.publish(["runs", `run:${event.runId}`], { type: "driver", event });
    },
  });

  const groomer = new Groomer({
    app,
    deps,
    publish: (sessionId, update) => hub.publish([`groom:${sessionId}`], { type: "groom", sessionId, update }),
    onListChanged: () => hub.broadcast({ type: "groom-list" }),
    onItemsCreated(project, ids) {
      for (const id of ids) changes.notify({ type: "item-changed", project, id });
    },
  });

  hub.onSubscribe = (topic) => {
    if (!topic.startsWith("groom:")) return [];
    return [{ type: "groom-snapshot", session: groomer.get(topic.slice("groom:".length)).snapshot() }];
  };
  hub.onMessage = (message) => handleGroomMessage(groomer, message);

  const outcomes = new Outcomes(app, deps, (change) => changes.notify(change));
  const api = createApi({ app, deps, jobs, groomer, outcomes, notify: (change) => changes.notify(change) });

  // With `bun --hot` the page is served by Bun's dev server and reloads as it is edited.
  const hot = process.execArgv.includes("--hot");

  const server = Bun.serve<SocketData>({
    hostname: "127.0.0.1",
    port: opts.port,
    // Doctor and outcome checks call external programs that can take a while.
    idleTimeout: 120,
    development: hot && { hmr: true },
    routes: hot ? { "/": page } : {},
    async fetch(request, server) {
      if (!isTrusted(request, server.port!)) return errorResponse(403, "forbidden", "request from another site");
      const url = new URL(request.url);
      if (url.pathname === "/ws") {
        if (server.upgrade(request, { data: { topics: new Set<string>() } })) return undefined;
        return errorResponse(426, "invalid", "expected a WebSocket connection");
      }
      if (url.pathname.startsWith("/api/")) return api.handle(request, url);
      try {
        return (await pageFile(url.pathname)) ?? errorResponse(404, "not-found", `nothing at ${url.pathname}`);
      } catch (error) {
        return toErrorResponse(error);
      }
    },
    websocket: hub.handlers,
  });

  try {
    changes.watch(app.store.root);
  } catch (error) {
    await server.stop(true);
    throw error;
  }

  outcomes.start(opts.outcomesEveryMs ?? 5 * 60_000);

  return {
    url: `http://127.0.0.1:${server.port}`,
    async stop() {
      outcomes.stop();
      changes.close();
      await Promise.race([Promise.all([jobs.stop(), groomer.stop()]), Bun.sleep(STOP_WAIT_MS)]);
      await server.stop(true);
    },
  };
}

function handleGroomMessage(groomer: Groomer, message: ClientMessage): void {
  switch (message.type) {
    case "groom-message":
      return groomer.get(message.sessionId).send(message.text);
    case "groom-answer":
      return groomer.get(message.sessionId).answer(message.entryId, message.answers);
    case "groom-revise":
      return groomer.get(message.sessionId).revise(message.plan, message.note);
    case "groom-interrupt":
      return groomer.get(message.sessionId).interrupt();
  }
}
