/** Helpers for the CLI tests: a temp store, scratch repos, and an in-process runner. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "bun:test";
import { openPrompts } from "../config/index.ts";
import type { App, Driver, RunOptions, RunSummary } from "../core/types.ts";
import { openRunLog } from "../runlog/index.ts";
import { initStore, openStore } from "../store/index.ts";
import { runCli, type CliIo } from "./main.ts";

export const gitEnv: Record<string, string | undefined> = {
  PATH: process.env.PATH,
  HOME: "/nonexistent",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

export function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv });
  if (!result.success) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.toString().trim();
}

export interface DriverCall {
  method: "run" | "drain";
  target: string | undefined;
  opts: RunOptions;
}

export function stubDriver(results: RunSummary[] = [], during?: (opts: RunOptions) => void) {
  const calls: DriverCall[] = [];
  const driver: Driver = {
    async run(itemId, opts = {}) {
      calls.push({ method: "run", target: itemId, opts });
      during?.(opts);
      return results[0] ?? { runId: "r1", itemId, outcome: "done" };
    },
    async drain(project, opts = {}) {
      calls.push({ method: "drain", target: project, opts });
      during?.(opts);
      return results;
    },
    async replay() {
      throw new Error("not used");
    },
  };
  return { driver, calls };
}

export interface Result {
  code: number;
  out: string;
  err: string;
}

/** A temp directory per test with an initialised store in `store/` and no repos yet. */
export function useCli() {
  const t = {
    dir: "",
    root: "",
    app: undefined as unknown as App,
    calls: [] as DriverCall[],
    setDriver(results: RunSummary[] = [], during?: (opts: RunOptions) => void) {
      const stub = stubDriver(results, during);
      t.app.driver = stub.driver;
      t.calls = stub.calls;
    },
    /** A git repo under the temp directory with the given origin. */
    repo(name: string, origin?: string): string {
      const path = join(t.dir, name);
      mkdirSync(path, { recursive: true });
      git(path, "init", "--quiet", "--initial-branch=main");
      if (origin) git(path, "remote", "add", "origin", origin);
      return path;
    },
    async run(args: string[], io: Partial<CliIo> = {}): Promise<Result> {
      let out = "";
      let err = "";
      const code = await runCli(args, {
        stdout: (s) => (out += s),
        stderr: (s) => (err += s),
        cwd: t.dir,
        env: gitEnv,
        app: t.app,
        ...io,
      });
      return { code, out, err };
    },
    /** `run`, failing the test if the command did. */
    async ok(args: string[], io: Partial<CliIo> = {}): Promise<string> {
      const result = await t.run(args, io);
      if (result.code !== 0) throw new Error(`exit ${result.code}: ${result.err}${result.out}`);
      return result.out;
    },
  };

  beforeEach(async () => {
    t.dir = realpathSync(mkdtempSync(join(tmpdir(), "cli-test-")));
    t.root = join(t.dir, "store");
    await initStore(t.root);
    const store = openStore(t.root);
    t.app = {
      store,
      runlog: openRunLog(store),
      prompts: openPrompts(t.root),
      backends: {} as App["backends"],
      driver: stubDriver().driver,
      resolveConfig: async () => {
        const { DEFAULT_CONFIG } = await import("../config/index.ts");
        return DEFAULT_CONFIG;
      },
    };
    t.setDriver();
  });
  afterEach(() => rmSync(t.dir, { recursive: true, force: true }));
  return t;
}

export async function addProject(app: App, name = "demo"): Promise<void> {
  await app.store.createProject({ name, repo: `git@github.com:acme/${name}.git`, defaultBranch: "main", checks: [] });
}
