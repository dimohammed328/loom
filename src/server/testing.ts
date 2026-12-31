/** Test helpers: a server over a real store and run log, with everything agent-facing stubbed. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "bun:test";
import { DEFAULT_CONFIG, loadUserConfig, mergeConfig, openPrompts } from "../config/index.ts";
import type { AgentResult, App, Driver, InvocationRecord, RunOptions, RunSummary } from "../core/types.ts";
import { openRunLog } from "../runlog/index.ts";
import { openStore } from "../store/index.ts";
import { startServer } from "./index.ts";
import type { ServerDeps } from "./deps.ts";
import type { ClientMessage, ServerMessage } from "./protocol.ts";

export const agentResult = (extra: Partial<AgentResult> = {}): AgentResult => ({
  ok: true,
  text: "",
  sessionId: "s1",
  usage: { inputTokens: 1, outputTokens: 1 },
  durationMs: 1,
  ...extra,
});

export type Invoke = ServerDeps["invokeRole"];
export type InvokeArgs = Parameters<Invoke>;

/** An invokeRole stub from a function that only produces the result. */
export const invokeStub =
  (step: (...args: InvokeArgs) => Partial<AgentResult> | Promise<Partial<AgentResult>>): Invoke =>
  async (...args) => ({ record: {} as InvocationRecord, result: agentResult(await step(...args)) });

/** A driver whose runs last until told to finish, reporting progress the way the real one does. */
export class StubDriver implements Driver {
  readonly calls: { method: string; id?: string; opts: RunOptions }[] = [];
  failWith?: Error;
  private finishers: ((outcome: RunSummary["outcome"]) => void)[] = [];

  constructor(private readonly app: () => App) {}

  async run(itemId: string, opts: RunOptions = {}): Promise<RunSummary> {
    this.calls.push({ method: "run", id: itemId, opts });
    if (this.failWith) throw this.failWith;
    const { store, runlog } = this.app();
    const { project } = await store.requireItem(itemId);
    const run = await runlog.start({ kind: "run", project, itemId, config: DEFAULT_CONFIG });
    const runId = run.record.id;
    run.subscribe((event) => opts.onEvent?.({ type: "run-event", runId, event }));
    opts.onEvent?.({ type: "run-started", runId, itemId });
    await run.append({ type: "log", at: new Date().toISOString(), message: "started" });
    opts.onEvent?.({
      type: "agent-event",
      runId,
      itemId,
      role: "worker",
      event: { type: "tool", name: "Read", summary: "a.ts" },
    });
    const outcome = await new Promise<RunSummary["outcome"]>((resolve) => {
      this.finishers.push(resolve);
      if (opts.signal?.aborted) resolve("aborted");
      opts.signal?.addEventListener("abort", () => resolve("aborted"));
    });
    await run.finish(outcome as "done");
    opts.onEvent?.({ type: "run-finished", runId, itemId, outcome });
    return { runId, itemId, outcome };
  }

  async drain(project?: string, opts: RunOptions = {}): Promise<RunSummary[]> {
    this.calls.push({ method: "drain", id: project, opts });
    const items = await this.app().store.ready({ project });
    return Promise.all(items.map((item) => this.run(item.id, opts)));
  }

  async replay(runId: string, opts: RunOptions = {}): Promise<RunSummary> {
    this.calls.push({ method: "replay", id: runId, opts });
    return { runId, itemId: "x", outcome: "done" };
  }

  finishAll(outcome: RunSummary["outcome"] = "done"): void {
    for (const finish of this.finishers.splice(0)) finish(outcome);
  }
}

export class TestSocket {
  readonly received: ServerMessage[] = [];
  private waiters: (() => void)[] = [];

  private constructor(readonly socket: WebSocket) {
    socket.onmessage = (event) => {
      this.received.push(JSON.parse(String(event.data)));
      for (const wake of this.waiters.splice(0)) wake();
    };
  }

  static async open(url: string): Promise<TestSocket> {
    const client = new TestSocket(new WebSocket(`${url.replace("http", "ws")}/ws`));
    await client.waitFor((m) => m.type === "hello");
    return client;
  }

  send(message: ClientMessage): void {
    this.socket.send(JSON.stringify(message));
  }

  /** The first message received so far, or from now on, that matches. */
  async waitFor<T extends ServerMessage>(matches: (m: ServerMessage) => m is T): Promise<T>;
  async waitFor(matches: (m: ServerMessage) => boolean): Promise<ServerMessage>;
  async waitFor(matches: (m: ServerMessage) => boolean): Promise<ServerMessage> {
    const deadline = Date.now() + 3000;
    for (;;) {
      const found = this.received.find(matches);
      if (found) return found;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no such message; got ${JSON.stringify(this.received).slice(0, 2000)}`);
      await Promise.race([new Promise<void>((resolve) => this.waiters.push(resolve)), Bun.sleep(left)]);
    }
  }
}

export interface Harness {
  app: App;
  driver: StubDriver;
  url: string;
  root: string;
  /** Set before the call that needs them. */
  deps: Partial<ServerDeps>;
  call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>;
  socket(): Promise<TestSocket>;
}

/** A running server for each test, with a project "demo" that has a checkout. */
export function useServer(): Harness {
  const harness = {} as Harness;
  let stop = async () => {};
  let sockets: TestSocket[] = [];

  beforeEach(async () => {
    const root = await mkdtemp(join(tmpdir(), "server-test-"));
    const store = openStore(root);
    await store.createProject({
      name: "demo",
      repo: "git@github.com:acme/demo.git",
      defaultBranch: "main",
      checks: [{ name: "test", command: "bun test" }],
    });
    await store.setCheckout("demo", root);
    const driver = new StubDriver(() => app);
    const app: App = {
      store,
      runlog: openRunLog(store),
      prompts: openPrompts(root),
      backends: { claude: {}, fake: {} } as App["backends"],
      driver,
      async resolveConfig(itemId, project, extra) {
        const item = itemId ? await store.requireItem(itemId) : undefined;
        return mergeConfig([
          { source: "defaults", values: DEFAULT_CONFIG },
          { source: "user", values: await loadUserConfig(root) },
          { source: "project", values: (await store.getProject(project))?.overrides ?? {} },
          { source: "item", values: item?.overrides ?? {} },
          { source: "cli", values: extra ?? {} },
        ]);
      },
    };
    const deps: Partial<ServerDeps> = {};
    const late =
      (name: keyof ServerDeps) =>
      (...args: unknown[]) => {
        const stub = deps[name] as ((...args: unknown[]) => Promise<unknown>) | undefined;
        if (!stub) throw new Error(`${name} is not stubbed in this test`);
        return stub(...args);
      };
    const server = await startServer(app, {
      port: 0,
      deps: Object.fromEntries(
        (["invokeRole", "collectOutcomes", "runAudit", "runEval", "doctor", "markMerged"] as const).map((n) => [n, late(n)]),
      ) as Partial<ServerDeps>,
    });
    Object.assign(harness, {
      app,
      driver,
      root,
      deps,
      url: server.url,
      async call(method: string, path: string, body?: unknown) {
        const response = await fetch(server.url + path, {
          method,
          ...(body !== undefined && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
        });
        const text = await response.text();
        const json = response.headers.get("content-type")?.includes("json");
        return { status: response.status, body: json ? JSON.parse(text) : text };
      },
      async socket() {
        const socket = await TestSocket.open(server.url);
        sockets.push(socket);
        return socket;
      },
    } satisfies Harness);
    stop = async () => {
      for (const { socket } of sockets) socket.close();
      sockets = [];
      await server.stop();
      await rm(root, { recursive: true, force: true });
    };
  });
  afterEach(() => stop());
  return harness;
}
