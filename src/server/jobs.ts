/** Background work hosted by the server: driver runs, drains, evals, audits, outcome refreshes. */
import {
  type App,
  type Config,
  type DeepPartial,
  type DriverEvent,
  type Item,
  LoomError,
  type RunOptions,
} from "../core/types.ts";
import type { Job, JobKind, LiveRun } from "./protocol.ts";

/** Finished jobs kept so that a page opened later can still show results and errors. */
const KEEP_FINISHED = 50;
/** How long starting a run waits for the driver to report a run id (or an early failure). */
const START_WAIT_MS = 2000;

interface Entry {
  job: Job;
  controller: AbortController;
  /** Epic of the item, for "run" jobs on a story. */
  parentId?: string;
  settled: Promise<void>;
  /** What the work threw, with its error code. */
  failure?: unknown;
}

export type JobOptions = Required<Pick<RunOptions, "signal" | "onEvent">>;
type JobMeta = Pick<Job, "project" | "itemId" | "evalOf">;

export interface JobEvents {
  onJob(job: Job): void;
  onDriverEvent(event: DriverEvent): void;
}

export class Jobs {
  private readonly entries = new Map<string, Entry>();
  private nextId = 1;

  constructor(
    private readonly app: App,
    private readonly events: JobEvents,
  ) {}

  list(): Job[] {
    return [...this.entries.values()].map((entry) => entry.job).reverse();
  }

  get(id: string): Job {
    const entry = this.entries.get(id);
    if (!entry) throw new LoomError("not-found", `no job "${id}"`);
    return entry.job;
  }

  /** Run work in the background; its result or error is kept on the job. */
  start(kind: JobKind, meta: JobMeta, work: (options: JobOptions) => Promise<unknown>, parentId?: string): Job {
    const controller = new AbortController();
    const job: Job = {
      id: `j${this.nextId++}`,
      kind,
      status: "running",
      ...meta,
      live: [],
      runIds: [],
      startedAt: new Date().toISOString(),
    };
    // Registered before the work begins, so a second request sees it at once.
    const entry: Entry = { job, controller, parentId, settled: Promise.resolve() };
    this.entries.set(job.id, entry);
    this.events.onJob(job);
    const onEvent = (event: DriverEvent) => {
      this.track(job, event);
      this.events.onDriverEvent(event);
    };
    entry.settled = (async () => {
      try {
        job.result = await work({ signal: controller.signal, onEvent });
        job.status = controller.signal.aborted ? "aborted" : "done";
      } catch (error) {
        job.status = controller.signal.aborted ? "aborted" : "failed";
        entry.failure = error;
        job.error = error instanceof Error ? error.message : String(error);
      }
      job.live = [];
      job.endedAt = new Date().toISOString();
      this.prune();
      this.events.onJob(job);
    })();
    return job;
  }

  async startRun(itemId: string, overrides?: DeepPartial<Config>): Promise<Job> {
    const item = await this.app.store.requireItem(itemId);
    if (item.status !== "ready" && item.status !== "running") {
      const hint = item.status === "draft" ? "approve it first" : item.status === "needs-you" ? "retry it first" : "";
      throw new LoomError("conflict", `"${item.title}" is ${item.status}${hint && `; ${hint}`}`);
    }
    // No await between this check and start().
    this.assertFree(item);
    return this.startDriver("run", { project: item.project, itemId }, item.parent, (options) =>
      this.app.driver.run(itemId, { ...options, overrides }),
    );
  }

  async startDrain(project: string | undefined, overrides?: DeepPartial<Config>): Promise<Job> {
    if (project !== undefined && !(await this.app.store.getProject(project))) {
      throw new LoomError("not-found", `no project named "${project}"`);
    }
    const items = new Map((await this.app.store.listItems({ project })).map((item) => [item.id, item]));
    for (const { job } of this.running()) {
      if (job.kind === "drain" && (!project || !job.project || job.project === project)) {
        throw new LoomError("conflict", "everything ready is already being run");
      }
      // An epic's ready stories, and an item whose run has not marked it running yet, would be picked up twice.
      const item = job.kind === "run" && job.itemId ? items.get(job.itemId) : undefined;
      if (item && (item.type === "epic" || item.status === "ready")) {
        throw new LoomError("conflict", `"${item.title}" is running; wait for it or stop it first`);
      }
    }
    return this.startDriver("drain", { project }, undefined, (options) =>
      this.app.driver.drain(project, { ...options, overrides }),
    );
  }

  /** Stop the job that hosts this run, including everything else that job is running. */
  abortRun(runId: string): Job {
    for (const entry of this.running()) {
      if (entry.job.runIds.includes(runId)) return this.abort(entry.job.id);
    }
    throw new LoomError("conflict", "this run is not active in this server");
  }

  abort(id: string): Job {
    const job = this.get(id);
    this.entries.get(id)!.controller.abort();
    return job;
  }

  isBusy(item: Item): boolean {
    try {
      this.assertFree(item, { ignoreDrain: true });
      return false;
    } catch {
      return true;
    }
  }

  /** Runs that are in progress in this process. */
  activeRunIds(): Set<string> {
    return new Set([...this.running()].flatMap((entry) => entry.job.live.map((run) => run.runId)));
  }

  async stop(): Promise<void> {
    const running = [...this.running()];
    for (const entry of running) entry.controller.abort();
    await Promise.all(running.map((entry) => entry.settled));
  }

  private *running(): Generator<Entry> {
    for (const entry of this.entries.values()) if (entry.job.status === "running") yield entry;
  }

  private assertFree(item: Item, opts: { ignoreDrain?: boolean } = {}): void {
    for (const { job, parentId } of this.running()) {
      if (job.kind !== "run" && job.kind !== "drain") continue;
      const busy =
        job.live.some((run) => run.itemId === item.id) ||
        (job.itemId !== undefined && (job.itemId === item.id || job.itemId === item.parent || parentId === item.id));
      if (busy) throw new LoomError("conflict", `"${item.title}" is already being run`);
      if (!opts.ignoreDrain && job.kind === "drain" && (!job.project || job.project === item.project)) {
        throw new LoomError("conflict", "everything ready is already being run");
      }
    }
  }

  private async startDriver(
    kind: "run" | "drain",
    meta: JobMeta,
    parentId: string | undefined,
    work: (options: JobOptions) => Promise<unknown>,
  ): Promise<Job> {
    const { promise: firstRun, resolve: started } = Promise.withResolvers<void>();
    const job = this.start(
      kind,
      meta,
      ({ signal, onEvent }) =>
        work({
          signal,
          onEvent(event) {
            onEvent(event);
            if (event.type === "run-started") started();
          },
        }),
      parentId,
    );

    const entry = this.entries.get(job.id)!;
    await Promise.race([firstRun, entry.settled, Bun.sleep(START_WAIT_MS)]);
    if (job.status === "failed" && job.runIds.length === 0) throw entry.failure;
    return job;
  }

  private track(job: Job, event: DriverEvent): void {
    if (event.type === "run-started") {
      job.live.push({ runId: event.runId, itemId: event.itemId });
      if (!job.runIds.includes(event.runId)) job.runIds.push(event.runId);
      this.events.onJob(job);
    } else if (event.type === "run-finished") {
      job.live = job.live.filter((run) => run.runId !== event.runId);
      this.events.onJob(job);
    } else if (event.type === "agent-event") {
      const live: LiveRun | undefined = job.live.find((run) => run.runId === event.runId);
      if (!live) return;
      live.role = event.role;
      if (event.event.type === "tool") live.activity = `${event.event.name} ${event.event.summary}`.trim();
      if (event.event.type === "status") live.activity = event.event.message;
    }
  }

  private prune(): void {
    const finished = [...this.entries.values()].filter((entry) => entry.job.status !== "running");
    for (const entry of finished.slice(0, -KEEP_FINISHED)) this.entries.delete(entry.job.id);
  }
}
