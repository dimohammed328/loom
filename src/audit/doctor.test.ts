import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { FakeBackend } from "../agents/index.ts";
import type { App } from "../core/types.ts";
import { doctor, type ExecResult, type ExecRunner } from "./index.ts";
import { REPO, resolved, useApp } from "./testing.ts";

const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
const bad = (stderr = "no", code = 1): ExecResult => ({ code, stdout: "", stderr });

/** A healthy machine, with individual commands overridable by their first words. */
function stubExec(overrides: Record<string, ExecResult> = {}): ExecRunner {
  const answers: Record<string, ExecResult> = {
    "git --version": ok("git version 2.0"),
    "gh --version": ok("gh 2"),
    "gh auth status": ok(),
    "git remote get-url origin": ok("https://github.com/acme/demo\n"),
    "git remote": ok("origin\n"),
    "git status": ok(),
    "git fetch": ok(),
    "git rev-list": ok("0\t0\n"),
    ...overrides,
  };
  return async (command) => {
    const line = command.join(" ");
    // Longest prefix first, so "git remote get-url" wins over "git remote".
    const key = Object.keys(answers)
      .sort((a, b) => b.length - a.length)
      .find((k) => line.startsWith(k));
    if (!key) throw new Error(`unexpected command: ${line}`);
    return answers[key]!;
  };
}

async function healthy(app: App) {
  const checkout = join(app.store.root, "worktrees", "checkout");
  await mkdir(checkout, { recursive: true });
  await app.store.setCheckout("demo", checkout);
}

async function run(app: App, exec: Record<string, ExecResult> = {}, env: Record<string, string> = {}) {
  const checks = await doctor(app, { exec: stubExec(exec), env });
  return Object.fromEntries(checks.map((c) => [c.name, c]));
}

describe("doctor", () => {
  const app = useApp();

  test("everything passes on a healthy machine, one line each", async () => {
    await healthy(app());
    const checks = await doctor(app(), { exec: stubExec(), env: {} });
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(checks.every((c) => !c.detail.includes("\n"))).toBe(true);
    expect(checks.map((c) => c.name)).toEqual([
      "git",
      "gh",
      "backend claude",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "store repository",
      "store remote",
      "store changes",
      "store sync",
      "project demo",
      "config",
    ]);
  });

  test("missing tools", async () => {
    const checks = await run(app(), { "git --version": bad("", 127), "gh --version": bad("", 127) });
    expect(checks.git!.ok).toBe(false);
    expect(checks.gh!.ok).toBe(false);
  });

  test("gh signed out", async () => {
    const checks = await run(app(), { "gh auth status": bad("You are not logged in") });
    expect(checks.gh).toMatchObject({ ok: false, fix: "gh auth login" });
  });

  test("every backend a role uses is checked", async () => {
    const other = new FakeBackend({});
    other.check = async () => ({ ok: false, detail: "not logged in" });
    app().backends.fake = other;
    app().resolveConfig = async () => resolved({ roles: { validator: { backend: "fake" } } });
    const checks = await run(app());
    expect(checks["backend claude"]!.ok).toBe(true);
    expect(checks["backend fake"]).toMatchObject({ ok: false, detail: "not logged in" });
  });

  test("a throwing backend check fails that line", async () => {
    app().backends.claude.check = () => Promise.reject(new Error("crashed"));
    expect((await run(app()))["backend claude"]).toMatchObject({ ok: false, detail: "crashed" });
  });

  test("API keys in the environment", async () => {
    const checks = await run(app(), {}, { ANTHROPIC_API_KEY: "a", ANTHROPIC_AUTH_TOKEN: "" });
    expect(checks.ANTHROPIC_API_KEY!.ok).toBe(false);
    expect(checks.ANTHROPIC_API_KEY!.detail).toContain("billed to this API key");
    expect(checks.ANTHROPIC_AUTH_TOKEN!.ok).toBe(true);
    expect((await run(app(), {}, { ANTHROPIC_AUTH_TOKEN: "t" })).ANTHROPIC_AUTH_TOKEN!.ok).toBe(false);
  });

  test("store without a remote", async () => {
    const checks = await run(app(), { "git remote": ok("") });
    expect(checks["store remote"]!.ok).toBe(false);
    expect(checks["store remote"]!.fix).toContain("remote add origin");
    expect(checks["store sync"]!.ok).toBe(false);
  });

  test("store with uncommitted changes, behind and ahead", async () => {
    const checks = await run(app(), { "git status": ok(" M a\n?? b\n"), "git rev-list": ok("2\t3\n") });
    expect(checks["store changes"]).toMatchObject({ ok: false, detail: "2 uncommitted change(s)" });
    expect(checks["store sync"]).toMatchObject({ ok: false, detail: "2 behind, 3 ahead of upstream" });
  });

  test("store without an upstream, or unable to fetch", async () => {
    expect((await run(app(), { "git rev-list": bad() }))["store sync"]!.detail).toContain("no upstream");
    expect((await run(app(), { "git fetch": bad("offline") }))["store sync"]!.detail).toContain("offline");
  });

  test("store that is not a repository", async () => {
    const { rm } = await import("node:fs/promises");
    await rm(join(app().store.root, ".git"), { recursive: true });
    const checks = await run(app());
    expect(checks["store repository"]!.ok).toBe(false);
    expect(checks["store changes"]!.ok).toBe(false);
  });

  test("project checkout missing, gone, or pointing elsewhere", async () => {
    expect((await run(app()))["project demo"]!.detail).toContain("no checkout recorded");
    await app().store.setCheckout("demo", "/does/not/exist");
    expect((await run(app()))["project demo"]!.detail).toContain("does not exist");
    await healthy(app());
    const wrong = await run(app(), { "git remote get-url origin": ok("git@github.com:other/repo.git") });
    expect(wrong["project demo"]!.detail).toContain("other/repo");
    const none = await run(app(), { "git remote get-url origin": bad() });
    expect(none["project demo"]!.detail).toContain("no origin");
    expect((await run(app(), { "git remote get-url origin": ok(REPO) }))["project demo"]!.ok).toBe(true);
  });

  test("an invalid user config", async () => {
    await Bun.write(join(app().store.root, "config.toml"), "[run]\nconcurrency = 0\n");
    const checks = await run(app());
    expect(checks.config!.ok).toBe(false);
    expect(checks.config!.detail).toContain("run.concurrency");
  });
});
