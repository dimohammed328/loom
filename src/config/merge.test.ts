import { describe, expect, test } from "bun:test";
import { type ConfigLayer, ROLES } from "../core/types.ts";
import { DEFAULT_CONFIG, mergeConfig, validateConfig } from "./index.ts";

const defaults: ConfigLayer = { source: "defaults", values: DEFAULT_CONFIG };

describe("DEFAULT_CONFIG", () => {
  test("is valid", () => {
    expect(() => validateConfig(DEFAULT_CONFIG)).not.toThrow();
  });

  test("matches the defaults table in DESIGN.md", () => {
    const table = ROLES.map((r) => {
      const p = DEFAULT_CONFIG.roles[r];
      return [r, p.backend, p.model, p.effort, p.timeoutMinutes, p.prompt];
    });
    expect(table).toEqual([
      ["planner", "claude", "claude-opus-5-6", "high", 60, "planner"],
      ["worker", "claude", "claude-sonnet-5-6", "medium", 90, "worker"],
      ["validator", "claude", "claude-opus-5-6", "medium", 30, "validator"],
      ["resolver", "claude", "claude-opus-5-6", "high", 30, "resolver"],
      ["auditor", "claude", "claude-opus-5-6", "high", 60, "auditor"],
    ]);
    expect(DEFAULT_CONFIG.run).toEqual({ recipe: "default", concurrency: 3, maxFixRounds: 2, bestOf: 3 });
    expect(DEFAULT_CONFIG.plan).toEqual({ detail: "auto" });
    expect(DEFAULT_CONFIG.git).toEqual({ branchTemplate: "{slug}", finalize: "pr", draftPr: false });
  });
});

describe("mergeConfig", () => {
  test("later layers win and untouched keys survive", () => {
    const config = mergeConfig([
      defaults,
      { source: "user", values: { roles: { worker: { model: "u", effort: "low" } }, run: { concurrency: 5 } } },
      { source: "project", values: { roles: { worker: { model: "p" } }, git: { draftPr: true } } },
      { source: "epic", values: { run: { concurrency: 7 } } },
      { source: "item", values: { roles: { worker: { model: "i" } } } },
      { source: "cli", values: { git: { draftPr: false }, run: { maxFixRounds: 0 } } },
    ]);
    expect(config.roles.worker).toEqual({ ...DEFAULT_CONFIG.roles.worker, model: "i", effort: "low" });
    expect(config.roles.planner).toEqual(DEFAULT_CONFIG.roles.planner);
    expect(config.run).toEqual({ ...DEFAULT_CONFIG.run, concurrency: 7, maxFixRounds: 0 });
    expect(config.git.draftPr).toBe(false);
  });

  test("never mutates or aliases its inputs", () => {
    const before = structuredClone(DEFAULT_CONFIG);
    const config = mergeConfig([defaults, { source: "cli", values: { roles: { worker: { model: "x" } } } }]);
    config.roles.planner.model = "changed";
    config.run.concurrency = 99;
    expect(DEFAULT_CONFIG).toEqual(before);
  });

  test("ignores undefined values and empty layers", () => {
    const config = mergeConfig([
      defaults,
      { source: "user", values: {} },
      { source: "item", values: { run: { recipe: undefined }, git: undefined } },
    ]);
    expect(config).toEqual(DEFAULT_CONFIG);
  });

  test("a later layer can repair an earlier invalid value", () => {
    const config = mergeConfig([
      defaults,
      { source: "user", values: { run: { concurrency: -1 } } },
      { source: "cli", values: { run: { concurrency: 2 } } },
    ]);
    expect(config.run.concurrency).toBe(2);
  });

  test("validates the result, so no layers at all is an error", () => {
    expect(() => mergeConfig([])).toThrow("roles: must be a table");
  });
});
