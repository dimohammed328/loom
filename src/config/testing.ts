/** Test helpers for this module. */
import { afterEach } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LoomError, type LoomErrorCode } from "../core/types.ts";

/** Returns a factory for temp directories that are removed after each test. */
export function tempDirs(): (files?: Record<string, string>) => Promise<string> {
  const made: string[] = [];
  afterEach(async () => {
    await Promise.all(made.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });
  return async (files = {}) => {
    const dir = await mkdtemp(join(tmpdir(), "config-test-"));
    made.push(dir);
    for (const [name, text] of Object.entries(files)) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), text);
    }
    return dir;
  };
}

export async function loomError(fn: () => unknown, code: LoomErrorCode = "config"): Promise<string> {
  try {
    await fn();
  } catch (err) {
    if (!(err instanceof LoomError)) throw err;
    if (err.code !== code) throw new Error(`expected code ${code}, got ${err.code}: ${err.message}`);
    return err.message;
  }
  throw new Error("expected a LoomError, but nothing was thrown");
}
