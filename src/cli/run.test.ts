import { beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../config/index.ts";
import { EXIT_CODES, LoomError, type LoomErrorCode, type RunOptions } from "../core/types.ts";
import { addProject, gitEnv, useCli } from "./testing.ts";

const cli = useCli();

beforeEach(() => addProject(cli.app));

describe("run", () => {
  test("runs one item with parsed overrides", async () => {
    const out = await cli.ok(["run", "abc234", "--set", "roles.worker.model=m", "--set", "run.concurrency=1", "--recipe", "quick"]);
    expect(cli.calls).toMatchObject([{ method: "run", target: "abc234" }]);
    expect(cli.calls[0]!.opts.overrides).toEqual({
      roles: { worker: { model: "m" } },
      run: { concurrency: 1, recipe: "quick" },
    });
    expect(out).toContain("abc234  done");
  });

  test("drains the current project, or everything outside one", async () => {
    const repo = cli.repo("work", "https://github.com/acme/demo");
    expect(await cli.ok(["run"], { cwd: repo })).toContain("nothing ready");
    await cli.ok(["run"]);
    await cli.ok(["run", "--project", "demo"]);
    expect(cli.calls.map((c) => [c.method, c.target])).toEqual([
      ["drain", "demo"],
      ["drain", undefined],
      ["drain", "demo"],
    ]);
    expect((await cli.run(["run", "--project", "nope"])).code).toBe(2);
  });

  test("exits 1 unless every run is done, and prints the PR", async () => {
    cli.setDriver([
      { runId: "r1", itemId: "aaaaaa", outcome: "done", prUrl: "https://example.com/pull/2" },
      { runId: "r2", itemId: "bbbbbb", outcome: "needs-you", detail: "checks failing" },
    ]);
    const result = await cli.run(["run"]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("https://example.com/pull/2");
    expect(result.out).toContain("checks failing");
  });

  test("prints one line per notable event", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    cli.setDriver([], (opts: RunOptions) => {
      opts.onEvent!({ type: "run-started", runId: "r1", itemId: "aaaaaa" });
      opts.onEvent!({
        type: "run-event",
        runId: "r1",
        event: { type: "check", runId: "r1", seq: 1, at, name: "test", command: "t", exitCode: 1, durationMs: 1500, outputTail: "" },
      });
      opts.onEvent!({ type: "agent-event", runId: "r1", itemId: "aaaaaa", role: "worker", event: { type: "text", text: "chatter" } });
      opts.onEvent!({ type: "run-finished", runId: "r1", itemId: "aaaaaa", outcome: "done" });
    });
    const out = await cli.ok(["run", "aaaaaa"]);
    expect(out).toContain("[aaaaaa] run r1 started");
    expect(out).toContain("check test failed (exit 1) 1.5s");
    expect(out).toContain("finished: done");
    expect(out).not.toContain("chatter");
  });

  test("first Ctrl-C aborts, second exits", async () => {
    let press = () => {};
    let exited: number | undefined;
    let removed = false;
    let aborted = false;
    cli.setDriver([], (opts) => {
      press();
      aborted = opts.signal!.aborted;
      press();
    });
    await cli.ok(["run", "aaaaaa"], {
      onSigint: (handler) => ((press = handler), () => (removed = true)),
      exit: (code) => (exited = code),
    });
    expect({ aborted, exited, removed }).toEqual({ aborted: true, exited: 130, removed: true });
  });

  test("bad --set is a config error", async () => {
    expect((await cli.run(["run", "x", "--set", "nope=1"])).code).toBe(8);
    expect(cli.calls).toEqual([]);
  });

  test("each LoomError code has its exit code; other errors exit 1 with a stack", async () => {
    for (const code of Object.keys(EXIT_CODES) as LoomErrorCode[]) {
      cli.setDriver([], () => {
        throw new LoomError(code, `boom ${code}`);
      });
      const result = await cli.run(["run", "x"]);
      expect(result).toMatchObject({ code: EXIT_CODES[code], err: `error: boom ${code}\n` });
    }
    cli.setDriver([], () => {
      throw new Error("surprise");
    });
    const result = await cli.run(["run", "x"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("run.test.ts");
  });
});

describe("run and review", () => {
  test("draining lists what is in review", async () => {
    const item = await cli.app.store.createItem({ project: "demo", type: "story", title: "Published", status: "ready" });
    await cli.app.store.updateItem(item.id, {
      status: "needs-you",
      needsYou: { reason: "review", detail: "Ready for review" },
      prUrl: "https://example.com/pull/7",
    });
    const out = await cli.ok(["run"]);
    expect(out).toContain("in review:");
    expect(out).toContain(`${item.id}  Published  https://example.com/pull/7`);
    expect(await cli.ok(["run", item.id])).not.toContain("in review:");
  });
});

describe("groom", () => {
  test("launches claude with the rendered planner prompt", async () => {
    await cli.app.store.updateProject("demo", { checks: [{ name: "test", command: "bun test" }] });
    writeFileSync(join(cli.app.store.projectDir("demo"), "context.md"), "Prefer small diffs.\n");
    cli.app.resolveConfig = async () => ({ ...DEFAULT_CONFIG, plan: { detail: "tasks" } });
    const repo = cli.repo("work", "https://github.com/acme/demo");
    let seen: { command: string[]; cwd: string; env: Record<string, string | undefined> } | undefined;
    const result = await cli.run(["groom", "add", "dark", "mode"], {
      cwd: repo,
      env: { ...gitEnv, ANTHROPIC_API_KEY: "secret" },
      spawnInteractive: async (command, opts) => {
        seen = { command, ...opts };
        return 3;
      },
    });
    expect(result.code).toBe(3);
    const { roles } = DEFAULT_CONFIG;
    const args = seen!.command;
    const prompt = args[6];
    expect(args.filter((_, i) => i !== 6)).toEqual([
      "claude",
      "--model",
      roles.planner.model,
      "--effort",
      roles.planner.effort,
      "--append-system-prompt",
      "--",
      "add dark mode",
    ]);
    for (const part of ["`demo`", "- test: `bun test`", "Prefer small diffs.", "`tasks`", '"additionalProperties"', "loom apply -"]) {
      expect(prompt).toContain(part);
    }
    expect(seen!.cwd).toBe(repo);
    expect(seen!.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(seen!.env.LOOM_DIR).toBe(cli.root);
  });

  test("needs the claude backend", async () => {
    const planner = { ...DEFAULT_CONFIG.roles.planner, backend: "fake" as const };
    cli.app.resolveConfig = async () => ({ ...DEFAULT_CONFIG, roles: { ...DEFAULT_CONFIG.roles, planner } });
    const result = await cli.run(["groom", "--project", "demo"], {
      spawnInteractive: async () => {
        throw new Error("must not launch");
      },
    });
    expect(result.code).toBe(8);
    expect(result.err).toContain("claude backend");
  });
});
