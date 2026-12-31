import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_CONFIG, fromToml, loadUserConfig, mergeConfig } from "./index.ts";
import { loomError, tempDirs } from "./testing.ts";

const tempDir = tempDirs();

describe("loadUserConfig", () => {
  test("missing file or directory gives no overrides", async () => {
    const dir = await tempDir();
    expect(await loadUserConfig(dir)).toEqual({});
    expect(await loadUserConfig(join(dir, "nope"))).toEqual({});
  });

  test("empty and comment-only files give no overrides", async () => {
    for (const text of ["", "# nothing here\n"]) {
      expect(await loadUserConfig(await tempDir({ "config.toml": text }))).toEqual({});
    }
  });

  test("reads camelCase keys", async () => {
    const dir = await tempDir({
      "config.toml": `
[roles.worker]
backend = "fake"
model = "gpt-x"
timeoutMinutes = 15

[run]
maxFixRounds = 4
bestOf = 2

[plan]
detail = "tasks"

[git]
branchTemplate = "dk/{slug}"
draftPr = true
`,
    });
    const values = await loadUserConfig(dir);
    expect(values).toEqual({
      roles: { worker: { backend: "fake", model: "gpt-x", timeoutMinutes: 15 } },
      run: { maxFixRounds: 4, bestOf: 2 },
      plan: { detail: "tasks" },
      git: { branchTemplate: "dk/{slug}", draftPr: true },
    });
    const config = mergeConfig([
      { source: "defaults", values: DEFAULT_CONFIG },
      { source: "user", values },
    ]);
    expect(config.run.maxFixRounds).toBe(4);
  });

  test("unknown keys name the key and the file", async () => {
    const dir = await tempDir({ "config.toml": "[run]\nmax_fix_round = 1\n" });
    const message = await loomError(() => loadUserConfig(dir));
    expect(message).toContain('"run.max_fix_round"');
    expect(message).toContain(join(dir, "config.toml"));
  });

  test("invalid TOML is a config error naming the file", async () => {
    const dir = await tempDir({ "config.toml": "[run\nrecipe = " });
    expect(await loomError(() => loadUserConfig(dir))).toContain(join(dir, "config.toml"));
  });

  test("an unreadable config is an error, not silently empty", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "config.toml"));
    expect(await loomError(() => loadUserConfig(dir))).toContain("cannot read");
  });
});

describe("fromToml", () => {
  test.each([
    [{ colour: 1 }, "colour"],
    [{ roles: { tester: {} } }, "roles.tester"],
    [{ run: { max_fix_round: 1 } }, "run.max_fix_round"],
    [{ git: { constructor: 1 } }, "git.constructor"],
  ])("rejects unknown key in %j", async (table, key) => {
    expect(await loomError(() => fromToml(table, "project acme"))).toBe(
      `project acme: unknown config key "${key}"`,
    );
  });

  test.each([
    [{ run: { max_fix_rounds: 1 } }, "run.max_fix_rounds", "maxFixRounds"],
    [{ run: { best_of: 1 } }, "run.best_of", "bestOf"],
    [{ roles: { worker: { timeout_minutes: 1 } } }, "roles.worker.timeout_minutes", "timeoutMinutes"],
    [{ git: { branch_template: "{id}" } }, "git.branch_template", "branchTemplate"],
    [{ git: { draft_pr: true } }, "git.draft_pr", "draftPr"],
  ])("suggests the camelCase spelling for %j", async (table, key, camel) => {
    expect(await loomError(() => fromToml(table, "src"))).toBe(
      `src: unknown config key "${key}" (did you mean ${camel}?)`,
    );
  });

  test.each([
    [{ run: 3 }, "run"],
    [{ roles: { worker: "opus" } }, "roles.worker"],
    [{ git: [] }, "git"],
  ])("requires a table in %j", async (table, key) => {
    expect(await loomError(() => fromToml(table, "src"))).toBe(`src: "${key}" must be a table`);
  });
});
