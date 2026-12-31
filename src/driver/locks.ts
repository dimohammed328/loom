/**
 * Two runs must never share a worktree, whether they are in one process or two.
 * A lock is a file holding the owner's pid; one left by a dead process is taken over.
 */
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type Release = () => Promise<void>;

const held = new Set<string>();
const POLL_MS = 100;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const ownerOf = async (path: string) => Number(await readFile(path, "utf8").catch(() => ""));

/** Whether a live process, this one included, holds the lock. */
export async function isLocked(path: string): Promise<boolean> {
  if (held.has(path)) return true;
  const owner = await ownerOf(path);
  return owner !== 0 && owner !== process.pid && alive(owner);
}

/** Undefined when someone else holds the lock. */
export async function tryLock(path: string): Promise<Release | undefined> {
  if (held.has(path)) return undefined;
  held.add(path);
  let locked = false;
  const temp = `${path}.${process.pid}.${crypto.randomUUID()}`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(temp, String(process.pid));
    // link() fails if the lock exists, and the lock is never visible without its pid.
    for (let attempt = 0; attempt < 2 && !locked; attempt++) {
      try {
        await link(temp, path);
        locked = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const owner = await ownerOf(path);
        // Our own pid without an entry in `held` is a leftover from an earlier process that had it.
        if (owner && owner !== process.pid && alive(owner)) break;
        await rm(path, { force: true });
      }
    }
  } finally {
    await rm(temp, { force: true });
    if (!locked) held.delete(path);
  }
  if (!locked) return undefined;
  return async () => {
    await rm(path, { force: true });
    held.delete(path);
  };
}

/** Wait for the lock, run `task`, release it. */
export async function withLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  let release = await tryLock(path);
  while (!release) {
    await Bun.sleep(POLL_MS);
    release = await tryLock(path);
  }
  try {
    return await task();
  } finally {
    await release();
  }
}
