/** Runs one deterministic check command in a worktree. */
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Check, CheckRecord, Criterion } from "../core/types.ts";
import { childEnv } from "./exec.ts";

export const DEFAULT_CHECK_TIMEOUT_SECONDS = 600;
/** Exit code recorded for a check stopped by its timeout, as `timeout(1)` reports it. */
export const TIMEOUT_EXIT_CODE = 124;
const TAIL_BYTES = 4096;

export type CheckResult = Omit<CheckRecord, "runId" | "seq">;

export const criterionCheck = (criterion: Criterion): Check => ({
  name: `criterion:${criterion.id}`,
  command: criterion.command ?? "false",
});

/** Output goes through a file, so a background process the command leaves behind cannot block us. */
export async function runCheck(check: Check, cwd: string, signal?: AbortSignal): Promise<CheckResult> {
  const timeout = check.timeoutSeconds ?? DEFAULT_CHECK_TIMEOUT_SECONDS;
  const dir = await mkdtemp(join(tmpdir(), "check-"));
  const file = await open(join(dir, "output"), "w+");
  const started = Date.now();
  let timedOut = false;
  try {
    const child = Bun.spawn(["/bin/sh", "-c", check.command], {
      cwd,
      env: childEnv(),
      stdin: "ignore",
      stdout: file.fd,
      stderr: file.fd,
      // Its own process group, so that everything it started can be stopped with it.
      detached: true,
    });
    const killGroup = () => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeout * 1000);
    if (signal?.aborted) killGroup();
    signal?.addEventListener("abort", killGroup, { once: true });
    const code = await child.exited;
    clearTimeout(timer);
    signal?.removeEventListener("abort", killGroup);
    killGroup();

    const { size } = await file.stat();
    const tail = Buffer.alloc(Math.min(size, TAIL_BYTES));
    if (tail.length > 0) await file.read(tail, 0, tail.length, size - tail.length);
    const text = tail.toString("utf8");
    return {
      type: "check",
      at: new Date().toISOString(),
      name: check.name,
      command: check.command,
      exitCode: timedOut ? TIMEOUT_EXIT_CODE : code,
      durationMs: Date.now() - started,
      outputTail: timedOut ? `${text}\n(stopped after ${timeout} seconds)`.trimStart() : text,
    };
  } finally {
    await file.close();
    await rm(dir, { recursive: true, force: true });
  }
}
