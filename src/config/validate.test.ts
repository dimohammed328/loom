import { describe, expect, test } from "bun:test";
import type { Config, ConfigLayer, DeepPartial } from "../core/types.ts";
import { DEFAULT_CONFIG, mergeConfig, validateConfig } from "./index.ts";
import { loomError } from "./testing.ts";

const layered = (values: unknown): ConfigLayer[] => [
  { source: "defaults", values: DEFAULT_CONFIG },
  { source: "project", values: values as DeepPartial<Config> },
  { source: "cli", values: {} },
];

const invalid: [path: string, values: unknown][] = [
  ["roles.worker.backend", { roles: { worker: { backend: "gemini" } } }],
  ["roles.planner.effort", { roles: { planner: { effort: "extreme" } } }],
  ["roles.validator.model", { roles: { validator: { model: "" } } }],
  ["roles.resolver.prompt", { roles: { resolver: { prompt: 3 } } }],
  ["roles.auditor.timeoutMinutes", { roles: { auditor: { timeoutMinutes: 0 } } }],
  ["roles.worker.timeoutMinutes", { roles: { worker: { timeoutMinutes: "90" } } }],
  ["roles.worker.timeoutMinutes", { roles: { worker: { timeoutMinutes: Infinity } } }],
  ["run.recipe", { run: { recipe: "  " } }],
  ["run.recipe", { run: { recipe: null } }],
  ["run.concurrency", { run: { concurrency: 0 } }],
  ["run.concurrency", { run: { concurrency: 1.5 } }],
  ["run.bestOf", { run: { bestOf: -2 } }],
  ["run.bestOf", { run: { bestOf: NaN } }],
  ["run.maxFixRounds", { run: { maxFixRounds: -1 } }],
  ["run.maxFixRounds", { run: { maxFixRounds: 0.5 } }],
  ["plan.detail", { plan: { detail: "lots" } }],
  ["git.finalize", { git: { finalize: "merge" } }],
  ["git.draftPr", { git: { draftPr: "yes" } }],
  ["git.branchTemplate", { git: { branchTemplate: "feature" } }],
  ["git.branchTemplate", { git: { branchTemplate: "loom/{slug}" } }],
  ["git.branchTemplate", { git: { branchTemplate: "LooM-{id}" } }],
  ["git.branchTemplate", { git: { branchTemplate: 1 } }],
  ["run", { run: 5 }],
  ["roles.worker", { roles: { worker: null } }],
  ["run.concurency", { run: { concurency: 2 } }],
  ["roles.tester", { roles: { tester: { model: "x" } } }],
  ["extra", { extra: true }],
  ["__proto__", JSON.parse('{"__proto__":{"polluted":true}}')],
];

describe("validation failures", () => {
  test.each(invalid)("%s names the key and the layer (%j)", async (path, values) => {
    const message = await loomError(() => mergeConfig(layered(values)));
    expect(message.startsWith(`${path}: `)).toBe(true);
    expect(message).toContain("(set by project config)");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("blames the layer that set the winning value", async () => {
    const message = await loomError(() =>
      mergeConfig([
        ...layered({ run: { concurrency: -1 } }),
        { source: "item", values: { run: { concurrency: -2 } } },
        { source: "cli", values: { run: { bestOf: 2 } } },
      ]),
    );
    expect(message).toContain("got -2 (set by item config)");
  });

  test("validateConfig without layers omits the source", async () => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.run.concurrency = 0;
    expect(await loomError(() => validateConfig(config))).toBe("run.concurrency: must be a positive integer, got 0");
  });

  test("validateConfig reports a missing setting", async () => {
    const config = structuredClone(DEFAULT_CONFIG) as { plan: { detail?: string } };
    delete config.plan.detail;
    const message = await loomError(() => validateConfig(config as Config));
    expect(message).toContain("plan.detail");
    expect(message).toContain("got nothing");
  });

  test("accepts edge values", () => {
    const config = mergeConfig(
      layered({
        roles: { worker: { backend: "fake", effort: "max", timeoutMinutes: 0.5 }, planner: { backend: "fake" } },
        run: { recipe: "custom", maxFixRounds: 0, concurrency: 1, bestOf: 1 },
        plan: { detail: "none" },
        git: { branchTemplate: "me/{id}-{slug}", finalize: "none" },
      }),
    );
    expect(config.run.recipe).toBe("custom");
  });
});
