import { describe, expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LoomError, type Item, type Status } from "../core/types.ts";
import { openStore } from "./index.ts";
import { parseItem, serializeItem } from "./item-file.ts";
import { epic, story, storeWithProject, useTempDir } from "./testing.ts";

const dir = useTempDir();
const itemFile = (item: Item) => join(dir(), "projects", item.project, "items", `${item.id}.md`);
const code = async (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error) => (error instanceof LoomError ? error.code : String(error)),
  );

describe("projects", () => {
  test("create, read, update, list", async () => {
    const store = openStore(dir());
    expect(await store.listProjects()).toEqual([]);
    const created = await store.createProject({
      name: "demo",
      repo: "git@github.com:a/b.git",
      defaultBranch: "trunk",
      checks: [{ name: "test", command: 'bun test "x"', timeoutSeconds: 30 }, { name: "lint", command: "lint" }],
      overrides: { roles: { worker: { model: "gpt-x", timeoutMinutes: 5 } }, git: { draftPr: true } },
    });
    expect(created.repo).toBe("github.com/a/b");
    expect(await store.getProject("demo")).toEqual(created);
    expect(await readFile(join(dir(), "projects/demo/project.toml"), "utf8")).toContain("[[checks]]");

    const updated = await store.updateProject("demo", { checks: [] });
    expect(updated).toEqual({ ...created, checks: [] });
    expect((await store.listProjects()).map((p) => p.name)).toEqual(["demo"]);
  });

  test("errors", async () => {
    const store = await storeWithProject(dir());
    const project = (await store.getProject("demo"))!;
    expect(await code(store.createProject(project))).toBe("duplicate");
    expect(await code(store.createProject({ ...project, name: "../evil" }))).toBe("invalid");
    expect(await code(store.updateProject("nope", {}))).toBe("not-found");
    expect(await code(store.writeContext("nope", "x"))).toBe("not-found");
    expect(await store.getProject("../evil")).toBeUndefined();
  });

  test("projectForRemote matches any URL form", async () => {
    const store = await storeWithProject(dir());
    expect((await store.projectForRemote("https://github.com/acme/demo"))?.name).toBe("demo");
    expect(await store.projectForRemote("https://github.com/acme/other")).toBeUndefined();
    expect(await store.projectForRemote("")).toBeUndefined();
  });

  test("context", async () => {
    const store = await storeWithProject(dir());
    expect(await store.readContext("demo")).toBe("");
    await store.writeContext("demo", "# Notes\n");
    expect(await store.readContext("demo")).toBe("# Notes\n");
  });

  test("checkouts are machine-local", async () => {
    const store = await storeWithProject(dir());
    expect(await store.getCheckout("demo")).toBeUndefined();
    await store.setCheckout("demo", "/tmp/a b/demo");
    await store.setCheckout("other.repo", "/tmp/other");
    expect(await store.getCheckout("demo")).toBe("/tmp/a b/demo");
    expect(await store.getCheckout("other.repo")).toBe("/tmp/other");
    expect(await readFile(join(dir(), "local.toml"), "utf8")).toStartWith("[checkouts]\n");
  });

  test("paths", () => {
    const store = openStore(dir());
    expect(store.root).toBe(dir());
    expect(store.projectDir("demo")).toBe(join(dir(), "projects/demo"));
    expect(store.runsDir("demo")).toBe(join(dir(), "projects/demo/runs"));
    expect(store.worktreesDir("demo")).toBe(join(dir(), "worktrees/demo"));
  });
});

describe("item files", () => {
  const full: Item = {
    id: "abc234",
    project: "demo",
    type: "story",
    title: 'Title: with "quotes" # and --- dashes',
    status: "needs-you",
    parent: "def567",
    dependsOn: ["ghj234"],
    criteria: [
      { id: "c1", text: "tests pass", kind: "command", command: "bun test", status: "unmet", evidence: "a\n---\nb\n" },
      { id: "c2", text: "true", kind: "judged", status: "open" },
    ],
    tasks: [{ title: "first", instructions: "  indented\n\nthen blank  \n" }],
    notes: [{ at: "2026-01-01T00:00:00.000Z", author: "user", text: "123" }],
    needsYou: { reason: "review", detail: "look\tat this", runId: "r1" },
    branch: "a-branch",
    prUrl: "https://example.test/pr/1",
    overrides: { roles: { worker: { model: "m" } } },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    body: "## Summary\n\n---\n\ntext\n",
  };

  test.each(["", "x", "\nleading", "trailing\n\n", full.body])("round-trips body %j", (body) => {
    const source = serializeItem({ ...full, body });
    const parsed = parseItem(source, full.id, full.project, "x.md");
    expect(parsed).toEqual({ ...full, body });
    expect(serializeItem(parsed)).toBe(source);
  });

  test("uses snake_case keys in the fixed order", () => {
    const keys = [...serializeItem(full).split("\n---\n")[0]!.matchAll(/^([a-z_]+):/gm)].map((m) => m[1]);
    expect(keys.join(" ")).toBe(
      "id project type title status parent depends_on needs_you branch pr_url overrides criteria tasks notes created_at updated_at",
    );
    expect(serializeItem(full)).toContain("run_id: r1");
  });

  test("omits empty arrays and absent optionals", async () => {
    const store = await storeWithProject(dir());
    const item = await store.createItem({ project: "demo", type: "story", title: "Bare" });
    const source = await readFile(itemFile(item), "utf8");
    for (const key of ["parent", "depends_on", "criteria", "tasks", "notes", "needs_you", "branch", "overrides"]) {
      expect(source).not.toContain(`${key}:`);
    }
    expect(item).toMatchObject({ dependsOn: [], criteria: [], tasks: [], notes: [], body: "" });
    expect("parent" in item).toBe(false);
    expect(source.endsWith("---\n")).toBe(true);
  });

  test("path wins over frontmatter; broken files are reported", async () => {
    const store = await storeWithProject(dir());
    const item = await store.createItem({ project: "demo", type: "story", title: "T" });
    const source = await readFile(itemFile(item), "utf8");
    await writeFile(itemFile(item), source.replace(`id: ${item.id}`, "id: zzzzzz").replaceAll("\n", "\r\n"));
    expect((await store.requireItem(item.id)).id).toBe(item.id);
    await writeFile(itemFile(item), "no frontmatter");
    expect(await code(store.listItems())).toBe("invalid");
  });
});

describe("items", () => {
  test("ids are unique across projects and items are found without the project", async () => {
    const store = await storeWithProject(dir());
    await storeWithProject(dir(), "other");
    const items = [];
    for (let i = 0; i < 40; i++) {
      items.push(await store.createItem({ project: i % 2 ? "demo" : "other", type: "story", title: `${i}` }));
    }
    expect(new Set(items.map((i) => i.id)).size).toBe(40);
    expect((await store.getItem(items[0]!.id))?.project).toBe("other");
    expect(await store.getItem("nothere")).toBeUndefined();
    expect(await store.getItem("../../x")).toBeUndefined();
    expect(await code(store.requireItem("nothere"))).toBe("not-found");
    expect((await readdir(join(dir(), "projects/demo/items"))).every((f) => f.endsWith(".md"))).toBe(true);
  });

  test("createItem validates", async () => {
    const store = await storeWithProject(dir());
    const base = { project: "demo", type: "story" as const, title: "T" };
    expect(await code(store.createItem({ ...base, project: "nope" }))).toBe("not-found");
    expect(await code(store.createItem({ ...base, title: " " }))).toBe("invalid");
    expect(await code(store.createItem({ ...base, status: "wip" as Status }))).toBe("invalid");
    expect(await code(store.createItem({ ...base, parent: "nothere" }))).toBe("not-found");
    expect(await code(store.createItem({ ...base, dependsOn: ["nothere"] }))).toBe("not-found");
  });

  test("listItems filters, children", async () => {
    const store = await storeWithProject(dir());
    const e = await store.createItem({ project: "demo", type: "epic", title: "E" });
    const s = await store.createItem({ project: "demo", type: "story", title: "S", parent: e.id, status: "ready" });
    expect((await store.children(e.id)).map((i) => i.id)).toEqual([s.id]);
    expect(await store.listItems({ type: "epic" })).toHaveLength(1);
    expect(await store.listItems({ status: "ready" })).toHaveLength(1);
    expect(await store.listItems({ status: ["ready", "draft"] })).toHaveLength(2);
    expect(await store.listItems({ project: "nope" })).toHaveLength(0);
  });

  test("updateItem patches, clears and bumps updatedAt", async () => {
    const store = await storeWithProject(dir());
    const item = await store.createItem({ project: "demo", type: "story", title: "T" });
    await Bun.sleep(2);
    const updated = await store.updateItem(item.id, { branch: "b", prUrl: "u", body: "hello", title: undefined });
    expect(updated.updatedAt > item.updatedAt).toBe(true);
    expect(updated).toMatchObject({ title: "T", branch: "b", prUrl: "u", body: "hello", createdAt: item.createdAt });
    const cleared = await store.updateItem(item.id, { clear: ["branch", "prUrl"] });
    expect(cleared.branch).toBeUndefined();
    expect(cleared.prUrl).toBeUndefined();
    expect(await code(store.updateItem(item.id, { status: "nope" as Status }))).toBe("invalid");
    expect(await code(store.updateItem("nothere", {}))).toBe("not-found");
  });

  test("needsYou is cleared when status leaves needs-you", async () => {
    const store = await storeWithProject(dir());
    const item = await store.createItem({ project: "demo", type: "story", title: "T" });
    const waiting = await store.updateItem(item.id, {
      status: "needs-you",
      needsYou: { reason: "review", detail: "d" },
    });
    expect(waiting.needsYou?.reason).toBe("review");
    expect((await store.updateItem(item.id, { title: "T2" })).needsYou).toBeDefined();
    expect((await store.updateItem(item.id, { status: "ready" })).needsYou).toBeUndefined();
  });

  test("parent rules", async () => {
    const store = await storeWithProject(dir());
    await storeWithProject(dir(), "other");
    const e = await store.createItem({ project: "demo", type: "epic", title: "E" });
    const foreign = await store.createItem({ project: "other", type: "epic", title: "F" });
    const s = await store.createItem({ project: "demo", type: "story", title: "S" });
    const s2 = await store.createItem({ project: "demo", type: "story", title: "S2" });
    expect(await code(store.updateItem(e.id, { parent: e.id }))).toBe("invalid");
    expect(await code(store.updateItem(s.id, { parent: s2.id }))).toBe("invalid");
    expect(await code(store.updateItem(s.id, { parent: foreign.id }))).toBe("invalid");
    expect((await store.updateItem(s.id, { parent: e.id })).parent).toBe(e.id);
    expect((await store.updateItem(s.id, { clear: ["parent"] })).parent).toBeUndefined();
  });

  test("dependency rules and cycles", async () => {
    const store = await storeWithProject(dir());
    const make = (title: string, type: "story" | "epic" = "story") =>
      store.createItem({ project: "demo", type, title });
    const [a, b, c, e] = [await make("a"), await make("b"), await make("c"), await make("e", "epic")];
    await store.updateItem(b.id, { dependsOn: [a.id, a.id] });
    expect((await store.requireItem(b.id)).dependsOn).toEqual([a.id]);
    await store.updateItem(c.id, { dependsOn: [b.id] });

    const error = await store.updateItem(a.id, { dependsOn: [c.id] }).catch((x) => x);
    expect(error.code).toBe("cycle");
    expect(error.message).toContain(`${a.id} -> ${c.id} -> ${b.id} -> ${a.id}`);
    expect((await store.requireItem(a.id)).dependsOn).toEqual([]);

    expect(await code(store.updateItem(a.id, { dependsOn: [a.id] }))).toBe("cycle");
    expect(await code(store.updateItem(a.id, { dependsOn: ["nothere"] }))).toBe("not-found");
    expect(await code(store.updateItem(a.id, { dependsOn: [e.id] }))).toBe("invalid");
  });

  test("addNote appends, including concurrently", async () => {
    const store = await storeWithProject(dir());
    const item = await store.createItem({ project: "demo", type: "story", title: "T" });
    await Promise.all(["one", "two", "three"].map((text) => store.addNote(item.id, "user", text)));
    expect((await store.requireItem(item.id)).notes.map((n) => n.text)).toEqual(["one", "two", "three"]);
  });
});

describe("ready and inbox", () => {
  test("ready requires done dependencies and an active parent epic", async () => {
    const store = await storeWithProject(dir());
    const make = (title: string, extra: Partial<Parameters<typeof store.createItem>[0]> = {}) =>
      store.createItem({ project: "demo", type: "story", title, status: "ready", ...extra });
    const epicItem = await make("epic", { type: "epic", status: "draft" });
    const dep = await make("dep", { status: "running" });
    const blocked = await make("blocked", { dependsOn: [dep.id] });
    const child = await make("child", { parent: epicItem.id });
    const titles = async (filter?: Parameters<typeof store.ready>[0]) =>
      (await store.ready(filter)).map((i) => i.title).sort();

    expect(await titles()).toEqual([]);
    for (const status of ["ready", "running"] as const) {
      await store.updateItem(epicItem.id, { status });
      expect(await titles({ parent: epicItem.id })).toEqual(["child"]);
    }
    for (const status of ["needs-you", "done", "dropped"] as const) {
      await store.updateItem(epicItem.id, { status });
      expect(await titles()).toEqual([]);
    }
    await store.updateItem(dep.id, { status: "dropped" });
    expect(await titles()).toEqual([]);
    await store.updateItem(dep.id, { status: "done" });
    expect(await titles()).toEqual([blocked.title]);
    await store.updateItem(epicItem.id, { status: "ready" });
    expect(await titles()).toEqual(["blocked", "child", "epic"]);
    expect(await titles({ type: "epic" })).toEqual(["epic"]);
    expect(await titles({ project: "nope" })).toEqual([]);
    expect(child.parent).toBe(epicItem.id);
  });

  test("inbox holds needs-you then drafts", async () => {
    const store = await storeWithProject(dir());
    await storeWithProject(dir(), "other");
    for (const [title, status, project] of [
      ["draft", "draft", "demo"],
      ["ready", "ready", "demo"],
      ["waiting", "needs-you", "demo"],
      ["elsewhere", "draft", "other"],
    ] as const) {
      await store.createItem({ project, type: "story", title, status });
      await Bun.sleep(2);
    }
    expect((await store.inbox("demo")).map((i) => i.title)).toEqual(["waiting", "draft"]);
    expect((await store.inbox()).map((i) => i.title)).toEqual(["waiting", "draft", "elsewhere"]);
  });
});

describe("apply", () => {
  test("creates drafts depth-first with resolved refs", async () => {
    const store = await storeWithProject(dir());
    const prior = await store.createItem({ project: "demo", type: "story", title: "prior" });
    const plan = {
      project: "demo",
      items: [
        epic("e", {
          children: [
            story("s1", {
              body: "Body",
              criteria: [
                { text: "runs", kind: "command", command: "true" },
                { text: "reads well", kind: "judged" },
              ],
              tasks: [{ title: "t", instructions: "do" }],
              dependsOn: [prior.id],
            }),
            story("s2", { dependsOn: ["s1"] }),
          ],
        }),
        story("solo", { dependsOn: ["s2"] }),
      ],
    };

    expect(await store.apply(plan, { dryRun: true })).toEqual({ ok: true, created: [] });
    expect(await store.listItems()).toHaveLength(1);

    const result = await store.apply(plan);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.created.map((c) => c.ref)).toEqual(["e", "s1", "s2", "solo"]);
    const [e, s1, s2, solo] = await Promise.all(result.created.map((c) => store.requireItem(c.id)));
    expect([e, s1, s2, solo].every((i) => i!.status === "draft")).toBe(true);
    expect(s1).toMatchObject({ parent: e!.id, dependsOn: [prior.id], body: "Body" });
    expect(s1!.criteria).toEqual([
      { id: "c1", text: "runs", kind: "command", command: "true", status: "open" },
      { id: "c2", text: "reads well", kind: "judged", status: "open" },
    ]);
    expect(s2!.dependsOn).toEqual([s1!.id]);
    expect(solo!.dependsOn).toEqual([s2!.id]);
    expect(solo!.parent).toBeUndefined();
    expect((await store.listItems()).map((i) => i.title).slice(1)).toEqual([
      "Epic e",
      "Story s1",
      "Story s2",
      "Story solo",
    ]);
  });

  test("attaches root stories to an existing epic", async () => {
    const store = await storeWithProject(dir());
    const e = await store.createItem({ project: "demo", type: "epic", title: "E" });
    const result = await store.apply({ project: "demo", parent: e.id, items: [story("a")] });
    expect(result.ok).toBe(true);
    expect(await store.children(e.id)).toHaveLength(1);
  });

  const errorsFor = async (plan: unknown) => {
    const store = openStore(dir());
    const result = await store.apply(plan as never);
    expect(await store.listItems()).toEqual([]);
    return result.ok ? [] : result.errors.map((e) => `${e.code} ${e.path}`);
  };

  test.each<[string, unknown, string]>([
    ["no items", { project: "demo" }, "missing-field items"],
    ["no title", { project: "demo", items: [story("a", { title: "" })] }, "missing-field items[0].title"],
    ["not an object", { project: "demo", items: [3] }, "invalid-type items[0]"],
    ["bad type", { project: "demo", items: [story("a", { type: "task" as never })] }, "invalid-type items[0].type"],
    ["unknown ref", { project: "demo", items: [story("a", { dependsOn: ["zz"] })] }, "unknown-ref items[0].dependsOn[0]"],
    ["duplicate ref", { project: "demo", items: [story("a"), story("a")] }, "duplicate-ref items[1].ref"],
    ["self cycle", { project: "demo", items: [story("a", { dependsOn: ["a"] })] }, "cycle items[0].dependsOn[0]"],
    ["story children", { project: "demo", items: [story("a", { children: [story("b")] })] }, "invalid-nesting items[0].children"],
    ["epic child", { project: "demo", items: [epic("a", { children: [epic("b")] })] }, "invalid-nesting items[0].children[0].type"],
    [
      "no command",
      { project: "demo", items: [story("a", { criteria: [{ text: "x", kind: "command" }] })] },
      "missing-command items[0].criteria[0].command",
    ],
    ["unknown project", { project: "nope", items: [] }, "unknown-project project"],
    ["unknown parent", { project: "demo", parent: "nothere", items: [] }, "unknown-parent parent"],
  ])("rejects: %s", async (_name, plan, expected) => {
    await storeWithProject(dir());
    expect(await errorsFor(plan)).toEqual([expected]);
  });

  test("collects every error at once and writes nothing", async () => {
    await storeWithProject(dir());
    const errors = await errorsFor({
      project: "demo",
      items: [
        story("ok"),
        epic("e", { dependsOn: ["ok"] }),
        story("a", { dependsOn: ["b"] }),
        story("b", { dependsOn: ["a", "gone"] }),
        { ref: "bare" },
      ],
    });
    expect(errors.sort()).toEqual(
      [
        "invalid-type items[1].dependsOn[0]",
        "cycle items[3].dependsOn[0]",
        "unknown-ref items[3].dependsOn[1]",
        "missing-field items[4].type",
        "missing-field items[4].title",
        "missing-field items[4].body",
        "missing-field items[4].criteria",
      ].sort(),
    );
  });
});
