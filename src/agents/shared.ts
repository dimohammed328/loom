/** Helpers shared by the real backends and the fake. Nothing here knows about a vendor SDK. */
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { AgentErrorKind, AgentResult, JsonSchema, Usage } from "../core/types.ts";

export type AgentError = NonNullable<AgentResult["error"]>;

export const NO_USAGE: Usage = { inputTokens: 0, outputTokens: 0 };

/** Copy an environment without the named variables (and without undefined values). */
export function scrubEnv(env: Record<string, string | undefined>, remove: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !remove.includes(key)) out[key] = value;
  }
  return out;
}

const USAGE_LIMIT =
  /usage[ _]limit|rate[ _-]?limit|too many requests|\b429\b|hit your .*limit|reached your .*limit|out of (extra )?usage|usage credits|insufficient_quota|quota exceeded|exceeded your current quota|out of credits/i;
const AUTH =
  /\b401\b|unauthorized|authentication|not (logged|signed) in|please (run \/login|log ?in|sign in)|run \/login|invalid (api key|bearer token)|(oauth|access|refresh) token .*(expired|revoked|invalid|used)|(session|login) (has )?expired/i;

/** Best-effort classification of an error message for failures with no structured cause. */
export function classifyMessage(message: string): AgentErrorKind {
  if (USAGE_LIMIT.test(message)) return "usage-limit";
  if (AUTH.test(message)) return "auth";
  return "failed";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What an agent is told when its question gets no answer. */
export const DECLINED =
  "Nobody is available to answer. Use your best judgment and continue; state the assumption you made.";

/** Collapse whitespace and cut to one short line, for event summaries. */
export function oneLine(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Check a structured output against its schema. A schema zod cannot convert is
 * not checked: the vendor has already constrained the output by then.
 */
export function checkOutput(value: unknown, schema: JsonSchema): string | undefined {
  let validator: z.ZodType;
  try {
    validator = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  } catch {
    return undefined;
  }
  const parsed = validator.safeParse(value);
  return parsed.success ? undefined : oneLine(z.prettifyError(parsed.error), 400);
}

export interface RunLimits {
  /** Aborts when the caller aborts, the timeout passes, or stop() is called. */
  controller: AbortController;
  /** Why the run was stopped, if it was. */
  stopped(): AgentError | undefined;
  /** Stop the run for a reason of the backend's own. The first reason wins. */
  stop(error: AgentError): void;
  dispose(): void;
}

/** Combine the caller's signal with the profile's timeout. Call dispose() when the run ends. */
export function runLimits(signal: AbortSignal | undefined, timeoutMinutes: number): RunLimits {
  const controller = new AbortController();
  let reason: AgentError | undefined;
  const stop = (error: AgentError) => {
    if (reason) return;
    reason = error;
    controller.abort();
  };
  const onAbort = () => stop({ kind: "aborted", message: "The run was aborted." });
  // setTimeout overflows (and fires at once) past 2^31-1 ms.
  const timer = setTimeout(
    () => stop({ kind: "timeout", message: `The agent did not finish within ${timeoutMinutes} minutes.` }),
    Math.min(timeoutMinutes * 60_000, 2 ** 31 - 1),
  );
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    stopped: () => reason,
    stop,
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * For a backend that reports a resumed session's usage as a running total that
 * includes earlier runs: remembers the totals to work out one run's share.
 */
export class UsageLedger {
  private readonly totals = new Map<string, Usage>();

  /**
   * Record a session's new running total and return what this run added.
   * Undefined when the session was resumed but an earlier process ran it, so
   * the starting point is unknown.
   */
  record(sessionId: string, resumed: boolean, total: Usage): Usage | undefined {
    const before = this.totals.get(sessionId);
    this.totals.set(sessionId, total);
    if (!resumed) return total;
    if (!before) return undefined;
    // Smaller than before: the vendor had no saved total and started from zero.
    if (total.inputTokens < before.inputTokens || total.outputTokens < before.outputTokens) return total;
    const share: Usage = {
      inputTokens: total.inputTokens - before.inputTokens,
      outputTokens: total.outputTokens - before.outputTokens,
    };
    for (const key of ["cacheReadTokens", "cacheWriteTokens", "costUsd"] as const) {
      if (total[key] !== undefined) share[key] = Math.max(0, total[key] - (before[key] ?? 0));
    }
    return share;
  }
}

/** Run a short CLI command such as `--version`. Never rejects. */
export function probe(
  file: string,
  args: string[],
  env: Record<string, string>,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { env, timeout: 15_000 }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: stdout.trim(), stderr: stderr.trim() || (error?.message ?? "") });
    });
  });
}

/** Package-manager caches outside cwd that dependency installs have to write. */
export function packageCaches(): string[] {
  const home = homedir();
  return [".bun/install/cache", ".npm", ".cache", "Library/Caches", ".cargo/registry", "go/pkg/mod"].map((dir) =>
    join(home, dir),
  );
}

export interface GitDirs {
  /** HEAD, index and other per-checkout state. */
  gitDir: string;
  /** Objects, refs, config and hooks. The same as gitDir except in a linked worktree. */
  commonDir: string;
}

/** Absolute git directories for cwd, or undefined outside a repository. */
export async function gitDirs(cwd: string): Promise<GitDirs | undefined> {
  const args = ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"];
  const { ok, stdout } = await probe("git", args, scrubEnv(process.env, ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]));
  const [gitDir, commonDir] = stdout.split("\n");
  return ok && gitDir && commonDir ? { gitDir: realpathSync(gitDir), commonDir: realpathSync(commonDir) } : undefined;
}

/** First x.y.z in a version banner. */
export function parseVersion(banner: string): string | undefined {
  return banner.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0];
}
