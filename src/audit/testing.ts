/** Test helpers: a real store and run log in a temp directory, everything else stubbed. */
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "bun:test";
import { FakeBackend } from "../agents/index.ts";
import { DEFAULT_CONFIG, mergeConfig, openPrompts } from "../config/index.ts";
import type { App, Config, DeepPartial, NewRunEvent, RunRecord } from "../core/types.ts";
import { openRunLog } from "../runlog/index.ts";
import { initStore, openStore } from "../store/index.ts";

export const REPO = "git@github.com:acme/demo.git";

export const resolved = (extra: DeepPartial<Config> = {}): Config =>
  mergeConfig([
    { source: "defaults", values: DEFAULT_CONFIG },
    { source: "cli", values: extra },
  ]);

export function useApp(): () => App {
  let app: App;
  let dir = "";
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "audit-")));
    await initStore(dir);
    const store = openStore(dir);
    await store.createProject({ name: "demo", repo: REPO, defaultBranch: "main", checks: [] });
    const fake = new FakeBackend({});
    app = {
      store,
      runlog: openRunLog(store),
      prompts: openPrompts(dir),
      backends: { claude: fake, fake },
      driver: {
        run: () => Promise.reject(new Error("not stubbed")),
        drain: () => Promise.reject(new Error("not stubbed")),
        replay: () => Promise.reject(new Error("not stubbed")),
      },
      resolveConfig: async (_itemId, _project, extra) => resolved(extra),
    };
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return () => app;
}

/** A recorded run with the given events, finished unless `outcome` is "running". */
export async function addRun(app: App, patch: Partial<RunRecord> = {}, events: NewRunEvent[] = []) {
  const { outcome = "done", kind = "run", config = resolved(), ...rest } = patch;
  const run = await app.runlog.start({ project: "demo", itemId: "item1", ...rest, kind, config });
  for (const event of events) await run.append(event);
  if (outcome !== "running") await run.finish(outcome);
  return run;
}

const at = "2026-01-02T03:04:05.000Z";

export function call(role: "worker" | "validator", extra: Record<string, unknown> = {}): NewRunEvent {
  return {
    type: "invocation",
    id: `1-${role}`,
    role,
    attempt: 1,
    backend: "fake",
    model: `${role}-model`,
    effort: "low",
    promptTemplate: role,
    promptHash: "abc",
    prompt: "p",
    startedAt: at,
    endedAt: at,
    ok: true,
    text: "",
    usage: { inputTokens: 1000, outputTokens: 200, costUsd: 0.25 },
    durationMs: 30_000,
    ...extra,
  };
}

export const check = (name: string, exitCode: number): NewRunEvent => ({
  type: "check",
  at,
  name,
  command: name,
  exitCode,
  durationMs: 1000,
  outputTail: "",
});

export const verdict = (criterionId: string, status: "met" | "unmet"): NewRunEvent => ({
  type: "verdict",
  at,
  itemId: "item1",
  criterionId,
  status,
  evidence: "e",
  by: "validator",
});
