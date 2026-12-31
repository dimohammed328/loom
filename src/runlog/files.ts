/** On-disk format of one run directory: run.json, events.jsonl, transcripts/. */
import { open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { RunEvent, RunRecord } from "../core/types.ts";

export const RUN_FILE = "run.json";
export const EVENTS_FILE = "events.jsonl";
export const TRANSCRIPTS_DIR = "transcripts";

export function transcriptPath(invocationId: string): string {
  return `${TRANSCRIPTS_DIR}/${invocationId}.jsonl.gz`;
}

/** Ids become path segments, so they must not be able to escape their directory. */
export function isSafeId(id: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(id);
}

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Undefined when the run has no readable run.json. */
export async function readRunRecord(dir: string): Promise<RunRecord | undefined> {
  const source = await readIfPresent(join(dir, RUN_FILE));
  if (source === undefined) return undefined;
  try {
    return JSON.parse(source) as RunRecord;
  } catch {
    return undefined;
  }
}

/** Atomic replace: write a temp file in the same directory, fsync, rename. */
export async function writeRunRecord(dir: string, record: RunRecord): Promise<void> {
  const temp = join(dir, `.${RUN_FILE}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    const file = await open(temp, "wx");
    try {
      await file.writeFile(`${JSON.stringify(record, null, 2)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, join(dir, RUN_FILE));
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Lines that do not parse (a crash mid-append) are skipped. */
export async function readEvents(dir: string): Promise<RunEvent[]> {
  const source = await readIfPresent(join(dir, EVENTS_FILE));
  if (source === undefined) return [];
  const events: RunEvent[] = [];
  for (const line of source.split("\n")) {
    if (line === "") continue;
    try {
      const event = JSON.parse(line) as RunEvent | null;
      if (typeof event?.type === "string" && typeof event.seq === "number") events.push(event);
    } catch {
      // truncated or corrupt line
    }
  }
  return events;
}

/**
 * Append one line and fsync. If an earlier crash left a partial last line, start
 * on a fresh line so the new event is not glued onto the garbage.
 */
export async function appendEvent(dir: string, event: RunEvent): Promise<void> {
  const file = await open(join(dir, EVENTS_FILE), "a+");
  try {
    const { size } = await file.stat();
    let prefix = "";
    if (size > 0) {
      const last = Buffer.alloc(1);
      await file.read(last, 0, 1, size - 1);
      if (last[0] !== 0x0a) prefix = "\n";
    }
    await file.appendFile(`${prefix}${JSON.stringify(event)}\n`);
    await file.sync();
  } finally {
    await file.close();
  }
}
