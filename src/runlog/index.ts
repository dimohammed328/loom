/** JSONL-backed run log: one directory per run under the project's runs dir. */
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import packageJson from "../../package.json";
import {
  LoomError,
  type NewRunEvent,
  type RunEvent,
  type RunFilter,
  type RunHandle,
  type RunLog,
  type RunRecord,
  type Store,
} from "../core/types.ts";
import { appendEvent, isSafeId, readEvents, readRunRecord, writeRunRecord } from "./files.ts";
import { assertReadOnlySql, queryRuns } from "./query.ts";
import { createTranscriptWriter, readTranscriptFile } from "./transcript.ts";

const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

function newRunId(now: Date): string {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  const random = crypto.getRandomValues(new Uint8Array(4));
  return `${stamp}-${Array.from(random, (byte) => ID_CHARS[byte % ID_CHARS.length]).join("")}`;
}

/** Writer state for one run, shared by every handle and appendOutcome in this process. */
interface Writer {
  nextSeq: number;
  tail: Promise<unknown>;
}

export function openRunLog(store: Pick<Store, "root" | "runsDir" | "listProjects">): RunLog {
  const writers = new Map<string, Writer>();

  function writerFor(dir: string): Writer {
    let writer = writers.get(dir);
    if (!writer) {
      writer = { nextSeq: 1, tail: Promise.resolve() };
      writers.set(dir, writer);
    }
    return writer;
  }

  /** Run `task` after all earlier writes to this run have settled. */
  function serialize<T>(writer: Writer, task: () => Promise<T>): Promise<T> {
    const result = writer.tail.then(task);
    writer.tail = result.catch(() => {});
    return result;
  }

  async function syncSeq(dir: string, writer: Writer): Promise<void> {
    for (const event of await readEvents(dir)) {
      writer.nextSeq = Math.max(writer.nextSeq, event.seq + 1);
    }
  }

  async function write(dir: string, writer: Writer, runId: string, event: NewRunEvent): Promise<RunEvent> {
    const stamped = { ...event, runId, seq: writer.nextSeq } as RunEvent;
    await appendEvent(dir, stamped);
    writer.nextSeq++;
    return stamped;
  }

  async function projectNames(): Promise<string[]> {
    return (await store.listProjects()).map((project) => project.name);
  }

  async function find(runId: string): Promise<{ dir: string; record: RunRecord } | undefined> {
    if (!isSafeId(runId)) return undefined;
    for (const project of await projectNames()) {
      const dir = join(store.runsDir(project), runId);
      const record = await readRunRecord(dir);
      if (record) return { dir, record };
    }
    return undefined;
  }

  async function requireRun(runId: string): Promise<{ dir: string; record: RunRecord }> {
    const found = await find(runId);
    if (!found) throw new LoomError("not-found", `run not found: ${runId}`);
    return found;
  }

  async function scan(project?: string): Promise<{ dir: string; record: RunRecord }[]> {
    const runs: { dir: string; record: RunRecord }[] = [];
    const names = await projectNames();
    for (const name of project === undefined ? names : names.filter((n) => n === project)) {
      const runsDir = store.runsDir(name);
      let entries: string[];
      try {
        entries = await readdir(runsDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      const found = await Promise.all(
        entries.map(async (entry) => {
          const dir = join(runsDir, entry);
          const record = await readRunRecord(dir);
          return record && { dir, record };
        }),
      );
      runs.push(...found.filter((run) => run !== undefined));
    }
    return runs;
  }

  /** Create the run directory; mkdir fails if the id is taken, so ids never collide. */
  async function allocate(project: string, now: Date): Promise<{ id: string; dir: string }> {
    const runsDir = store.runsDir(project);
    await mkdir(runsDir, { recursive: true });
    for (;;) {
      const id = newRunId(now);
      if (await find(id)) continue;
      const dir = join(runsDir, id);
      try {
        await mkdir(dir);
        return { id, dir };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  }

  function createHandle(dir: string, initial: RunRecord): RunHandle {
    let record = initial;
    const writer = writerFor(dir);
    const listeners = new Set<(event: RunEvent) => void>();

    function rewrite(patch: Partial<RunRecord>): Promise<void> {
      return serialize(writer, async () => {
        const next: RunRecord = {
          ...record,
          ...patch,
          id: record.id,
          kind: record.kind,
          project: record.project,
        };
        await writeRunRecord(dir, next);
        record = next;
      });
    }

    return {
      get record() {
        return record;
      },
      dir,
      append(event) {
        return serialize(writer, async () => {
          const stamped = await write(dir, writer, record.id, event);
          for (const listener of listeners) {
            try {
              listener(stamped);
            } catch (error) {
              // The event is already durable; a broken viewer must not fail the run.
              console.error("run log listener failed:", error);
            }
          }
          return stamped;
        });
      },
      openTranscript: (invocationId) => createTranscriptWriter(dir, invocationId),
      update: (patch) => rewrite(patch),
      finish: (outcome) => rewrite({ outcome, endedAt: new Date().toISOString() }),
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  }

  return {
    async start(input) {
      const now = new Date();
      const { id, dir } = await allocate(input.project, now);
      const record: RunRecord = {
        ...input,
        id,
        startedAt: now.toISOString(),
        endedAt: undefined,
        outcome: "running",
        loomVersion: packageJson.version,
      };
      delete record.endedAt;
      await writeRunRecord(dir, record);
      return createHandle(dir, record);
    },

    async open(runId) {
      const { dir, record } = await requireRun(runId);
      const writer = writerFor(dir);
      await serialize(writer, () => syncSeq(dir, writer));
      return createHandle(dir, record);
    },

    async list(filter: RunFilter = {}) {
      const records = (await scan(filter.project))
        .map((run) => run.record)
        .filter(
          (record) =>
            (filter.itemId === undefined || record.itemId === filter.itemId) &&
            (filter.kind === undefined || record.kind === filter.kind) &&
            (filter.outcome === undefined || record.outcome === filter.outcome),
        )
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
      return filter.limit === undefined ? records : records.slice(0, Math.max(0, filter.limit));
    },

    async get(runId) {
      const found = await find(runId);
      return found && { record: found.record, events: await readEvents(found.dir) };
    },

    async readTranscript(runId, invocationId) {
      const found = await find(runId);
      return found && readTranscriptFile(found.dir, invocationId);
    },

    async appendOutcome(runId, outcome) {
      const { dir, record } = await requireRun(runId);
      if (record.outcome === "running") {
        throw new LoomError("conflict", `run is still running: ${runId}`);
      }
      const writer = writerFor(dir);
      await serialize(writer, async () => {
        await syncSeq(dir, writer);
        await write(dir, writer, runId, { ...outcome, type: "outcome" });
      });
    },

    async query(sql, params = []) {
      assertReadOnlySql(sql);
      const runs = await Promise.all(
        (await scan()).map(async ({ dir, record }) => ({ record, events: await readEvents(dir) })),
      );
      runs.sort((a, b) => a.record.id.localeCompare(b.record.id));
      return queryRuns(runs, sql, params);
    },
  };
}
