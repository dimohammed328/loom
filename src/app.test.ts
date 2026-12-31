import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { stubDriver } from "./cli/testing.ts";
import type { Backend, BackendName } from "./core/types.ts";
import { initStore } from "./store/index.ts";

const fake = (name: BackendName): Backend => ({
  name,
  run: async () => {
    throw new Error("not used");
  },
  check: async () => ({ ok: true, detail: "" }),
});
const backends = { claude: fake("claude"), fake: fake("fake") };

let root = "";
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "app-test-"));
  await initStore(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const open = () => createApp({ root, backends, createDriver: () => stubDriver().driver });

describe("createApp", () => {
  test("requires an initialised store", async () => {
    await expect(createApp({ root: join(root, "nope") })).rejects.toMatchObject({
      code: "config",
      message: expect.stringContaining("loom init"),
    });
  });

  test("uses the supplied backends", async () => {
    expect((await open()).backends.claude).toBe(backends.claude);
  });

  test("resolveConfig layers defaults < user < project < epic < item < extra", async () => {
    // Each layer sets its own key and every key of the layers below it is overwritten in turn.
    writeFileSync(
      join(root, "config.toml"),
      ["planner", "worker", "validator", "resolver", "auditor"]
        .map((role) => `[roles.${role}]\nmodel = "user"\n`)
        .join(""),
    );
    const app = await open();
    const model = (value: string, ...roles: string[]) => ({
      roles: Object.fromEntries(roles.map((role) => [role, { model: value }])),
    });
    await app.store.createProject({
      name: "demo",
      repo: "github.com/acme/demo",
      defaultBranch: "main",
      checks: [],
      overrides: model("project", "worker", "validator", "resolver", "auditor"),
    });
    const epic = await app.store.createItem({
      project: "demo",
      type: "epic",
      title: "E",
      overrides: model("epic", "validator", "resolver", "auditor"),
    });
    const story = await app.store.createItem({
      project: "demo",
      type: "story",
      title: "S",
      parent: epic.id,
      overrides: model("item", "resolver", "auditor"),
    });

    const config = await app.resolveConfig(story.id, "demo", model("cli", "auditor"));
    expect(Object.fromEntries(Object.entries(config.roles).map(([role, p]) => [role, p.model]))).toEqual({
      planner: "user",
      worker: "project",
      validator: "epic",
      resolver: "item",
      auditor: "cli",
    });
    expect(config.run.recipe).toBe("default");

    const bare = await app.resolveConfig(undefined, "demo");
    expect(bare.roles.resolver.model).toBe("project");
  });

  test("names the layer that holds a bad value", async () => {
    const app = await open();
    await app.store.createProject({ name: "demo", repo: "x/y", defaultBranch: "main", checks: [] });
    await expect(app.resolveConfig(undefined, "demo", { run: { concurrency: 0 } })).rejects.toThrow("cli config");
    await expect(app.resolveConfig(undefined, "nope")).rejects.toMatchObject({ code: "not-found" });
  });
});
