/** Test helpers for the run log. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "bun:test";
import type { Config, NewRunEvent, Project, RunLog, Store } from "../core/types.ts";
import { openRunLog } from "./index.ts";

export const config = { run: { recipe: "default" } } as unknown as Config;

export function useStore(projects = ["alpha", "beta"]) {
  const context = {} as { store: Pick<Store, "root" | "runsDir" | "listProjects">; log: RunLog };
  beforeEach(async () => {
    const root = await mkdtemp(join(tmpdir(), "runlog-"));
    context.store = {
      root,
      runsDir: (project) => join(root, "projects", project, "runs"),
      listProjects: async () => projects.map((name) => ({ name }) as Project),
    };
    context.log = openRunLog(context.store);
  });
  afterEach(async () => {
    await rm(context.store.root, { recursive: true, force: true });
  });
  return context;
}

const at = "2026-01-02T03:04:05.000Z";

export const logEvent = (message: string): NewRunEvent => ({ type: "log", at, message });

export const invocationEvent: NewRunEvent = {
  type: "invocation",
  id: "1-worker",
  role: "worker",
  attempt: 1,
  backend: "fake",
  model: "m1",
  effort: "low",
  promptTemplate: "worker",
  promptHash: "abc123",
  prompt: "do it",
  startedAt: at,
  endedAt: at,
  ok: false,
  error: { kind: "timeout", message: "slow" },
  text: "",
  usage: { inputTokens: 10, outputTokens: 20, costUsd: 0.5 },
  durationMs: 1000,
  diffStat: { files: 2, insertions: 30, deletions: 4 },
};

export const checkEvent: NewRunEvent = {
  type: "check",
  at,
  name: "test",
  command: "bun test",
  exitCode: 1,
  durationMs: 50,
  outputTail: "boom",
};

export const verdictEvent: NewRunEvent = {
  type: "verdict",
  at,
  itemId: "item1",
  criterionId: "c1",
  status: "unmet",
  evidence: "missing",
  by: "validator",
};

export const statusEvent: NewRunEvent = { type: "status", at, itemId: "item1", from: "ready", to: "running" };
