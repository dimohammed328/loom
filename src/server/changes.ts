/** Debounced change notifications, from the server's own writes and from watching the store directory. */
import { type FSWatcher, mkdirSync, watch } from "node:fs";
import { join } from "node:path";
import type { ServerMessage } from "./protocol.ts";

export type Change = Extract<
  ServerMessage,
  { type: "item-changed" | "run-changed" | "project-changed" | "config-changed" }
>;

/** What a changed file under `$LOOM_DIR/projects/` means, or undefined when it is of no interest. */
export function changeForPath(relative: string): Change | undefined {
  const [project, area, name] = relative.split(/[\\/]/);
  if (!project || project.startsWith(".")) return undefined;
  if (area === "items") {
    const id = /^([a-z0-9]+)\.md$/.exec(name ?? "")?.[1];
    return id ? { type: "item-changed", project, id } : undefined;
  }
  if (area === "runs") return name ? { type: "run-changed", project, runId: name } : undefined;
  // Temp files of atomic writes start with a dot; the rename that follows is reported on its own.
  if (area?.startsWith(".")) return undefined;
  return { type: "project-changed", project };
}

export class Changes {
  private readonly pending = new Map<string, Change>();
  private timer?: ReturnType<typeof setTimeout>;
  private readonly watchers: FSWatcher[] = [];

  constructor(
    private readonly emit: (change: Change) => void,
    private readonly delayMs = 100,
  ) {}

  notify(change: Change): void {
    this.pending.set(JSON.stringify(change), change);
    // A fixed window rather than a restarted one: a busy run must not hold back updates.
    this.timer ??= setTimeout(() => this.flush(), this.delayMs);
  }

  watch(root: string): void {
    const projects = join(root, "projects");
    mkdirSync(projects, { recursive: true });
    this.add(
      watch(projects, { recursive: true }, (_event, file) => {
        const change = file && changeForPath(file.toString());
        if (change) this.notify(change);
      }),
    );
    this.add(
      watch(root, (_event, file) => {
        const name = file?.toString();
        if (name === "config.toml" || name === "local.toml") this.notify({ type: "config-changed" });
      }),
    );
  }

  private add(watcher: FSWatcher): void {
    watcher.on("error", (error) => console.error("watching the store failed:", error));
    this.watchers.push(watcher);
  }

  private flush(): void {
    this.timer = undefined;
    const changes = [...this.pending.values()];
    this.pending.clear();
    for (const change of changes) this.emit(change);
  }

  close(): void {
    clearTimeout(this.timer);
    for (const watcher of this.watchers) watcher.close();
  }
}
