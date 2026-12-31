/** Finding out what became of published work: on demand, and regularly while the server runs. */
import type { App } from "../core/types.ts";
import type { Change } from "./changes.ts";
import type { ServerDeps } from "./deps.ts";

type Results = Awaited<ReturnType<ServerDeps["collectOutcomes"]>>;

export class Outcomes {
  private tail: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private lastError?: string;

  constructor(
    private readonly app: App,
    private readonly deps: ServerDeps,
    private readonly notify: (change: Change) => void,
  ) {}

  /** One pass at a time, so that two never record the same outcome. */
  refresh(project?: string): Promise<Results> {
    const pass = this.tail.then(async () => {
      const results = await this.deps.collectOutcomes(this.app, project);
      for (const { markedDone } of results) {
        const item = markedDone && (await this.app.store.getItem(markedDone));
        if (item) this.notify({ type: "item-changed", project: item.project, id: item.id });
      }
      return results;
    });
    this.tail = pass.catch(() => {});
    return pass;
  }

  start(everyMs: number): void {
    let busy = false;
    this.timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        await this.refresh();
        this.lastError = undefined;
      } catch (error) {
        // Being offline for hours is one line in the log, not one per pass.
        const message = (error as Error).message;
        if (message !== this.lastError) console.error("checking pull requests failed:", message);
        this.lastError = message;
      } finally {
        busy = false;
      }
    }, everyMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
