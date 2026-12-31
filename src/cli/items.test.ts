import { beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { addProject, gitEnv, useCli } from "./testing.ts";

const cli = useCli();

const story = (ref: string, extra: object = {}) => ({
  ref,
  type: "story",
  title: `Story ${ref}`,
  body: `Body of ${ref}`,
  criteria: [{ text: "tests pass", kind: "command", command: "bun test" }],
  tasks: [],
  dependsOn: [],
  ...extra,
});

const plan = {
  project: "demo",
  parent: "",
  items: [
    { ...story("e"), type: "epic", title: "Epic", children: [story("a"), story("b", { dependsOn: ["a"] })] },
    { ...story("solo"), children: [] },
  ],
};

/** Apply the standard plan and return ids by ref. */
async function applied(): Promise<Record<string, string>> {
  const out = await cli.ok(["apply", "-", "--json"], { readStdin: async () => JSON.stringify(plan) });
  return Object.fromEntries(JSON.parse(out).created.map((c: { ref: string; id: string }) => [c.ref, c.id]));
}

const status = async (id: string) => (await cli.app.store.requireItem(id)).status;

beforeEach(() => addProject(cli.app));

describe("apply", () => {
  test("creates drafts from a file and fills in the current project", async () => {
    const repo = cli.repo("work", "https://github.com/acme/demo");
    writeFileSync(join(repo, "plan.json"), JSON.stringify({ items: [story("a")] }));
    const out = await cli.ok(["apply", "plan.json"], { cwd: repo });
    expect(out).toMatch(/created \w{6}  story  Story a  \(a\)/);
    expect(await cli.app.store.listItems()).toMatchObject([{ project: "demo", status: "draft" }]);
  });

  test("reads stdin and reports created ids as JSON", async () => {
    const ids = await applied();
    expect(Object.keys(ids)).toEqual(["e", "a", "b", "solo"]);
  });

  test("--dry-run writes nothing", async () => {
    const out = await cli.ok(["apply", "-", "--dry-run"], { readStdin: async () => JSON.stringify(plan) });
    expect(out).toContain("valid");
    expect(await cli.app.store.listItems()).toEqual([]);
  });

  test("prints every validation error and exits 5", async () => {
    const bad = { project: "demo", items: [story("a", { title: "", dependsOn: ["zz"] })] };
    const result = await cli.run(["apply", "-"], { readStdin: async () => JSON.stringify(bad) });
    expect(result.code).toBe(5);
    expect(result.err).toContain("items[0].title: items[0].title is required");
    expect(result.err).toContain("items[0].dependsOn[0]: ");
    expect(await cli.app.store.listItems()).toEqual([]);
  });

  test("rejects bad JSON and missing files", async () => {
    expect((await cli.run(["apply", "-"], { readStdin: async () => "{" })).code).toBe(5);
    expect((await cli.run(["apply", "nope.json"])).code).toBe(2);
  });
});

describe("reading", () => {
  test("list, with filters and JSON", async () => {
    const ids = await applied();
    const out = await cli.ok(["list"]);
    expect(out.split("\n")[0]).toBe(`${ids.e}  epic   draft  Epic`);
    const stories = JSON.parse(await cli.ok(["list", "--type", "story", "--parent", ids.e!, "--json"]));
    expect(stories.map((s: { id: string }) => s.id)).toEqual([ids.a, ids.b]);
    expect(await cli.ok(["list", "--status", "done"])).toBe("no items\n");
    expect((await cli.run(["list", "--status", "bogus"])).code).toBe(1);
    expect((await cli.run(["list", "--project", "nope"])).code).toBe(2);
  });

  test("show", async () => {
    const ids = await applied();
    await cli.app.store.updateItem(ids.a!, {
      branch: "story-a",
      prUrl: "https://github.com/acme/demo/pull/1",
      tasks: [{ title: "First step", instructions: "carefully" }],
      criteria: [{ id: "c1", text: "works", kind: "judged", status: "unmet", evidence: "nope" }],
    });
    await cli.ok(["note", ids.a!, "look", "here"]);
    const out = await cli.ok(["show", ids.a!]);
    for (const part of ["[unmet]", "evidence: nope", "1. First step", "user: look here", "story-a", "pull/1", "Body of a"]) {
      expect(out).toContain(part);
    }
    expect(JSON.parse(await cli.ok(["show", ids.a!, "--json"]))).toMatchObject({
      id: ids.a,
      notes: [{ author: "user", text: "look here" }],
    });
    expect((await cli.run(["show", "zzzzzz"])).code).toBe(2);
  });

  test("tree", async () => {
    const ids = await applied();
    const lines = (await cli.ok(["tree"])).trimEnd().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toStartWith(`├─ ◌ ${ids.a}`);
    expect(lines[2]).toStartWith(`└─ ◌ ${ids.b}`);
    expect(lines[3]).toStartWith(`◌ ${ids.solo}`);
    const tree = JSON.parse(await cli.ok(["tree", "--json"]));
    expect(tree).toHaveLength(2);
    expect(tree[0].children.map((c: { id: string }) => c.id)).toEqual([ids.a, ids.b]);
    expect(JSON.parse(await cli.ok(["tree", ids.e!, "--json"]))).toHaveLength(1);
  });

  test("ready and inbox", async () => {
    const ids = await applied();
    expect(await cli.ok(["ready"])).toBe("nothing ready\n");
    await cli.ok(["approve", ids.e!, "--all-children"]);
    expect(JSON.parse(await cli.ok(["ready", "--json"])).map((i: { id: string }) => i.id)).toEqual([ids.e, ids.a]);
    expect(await cli.ok(["ready"])).toContain("Story a");

    await cli.app.store.updateItem(ids.a!, {
      status: "needs-you",
      needsYou: { reason: "checks-failing", detail: "test failed" },
    });
    const out = await cli.ok(["inbox"]);
    expect(out).toContain("needs attention:");
    expect(out).toContain("checks-failing: test failed");
    expect(out).toContain("plans to approve:");
    expect(out).toContain(ids.solo!);
    expect(JSON.parse(await cli.ok(["inbox", "--json"])).map((i: { id: string }) => i.id)).toEqual([ids.a, ids.solo]);
  });
});

describe("in review", () => {
  const url = "https://github.com/acme/demo/pull/3";
  const publish = (id: string) =>
    cli.app.store.updateItem(id, {
      status: "needs-you",
      needsYou: { reason: "review", detail: "Ready for review" },
      prUrl: url,
    });

  test("has its own inbox group and marker", async () => {
    const ids = await applied();
    await publish(ids.solo!);
    const inbox = await cli.ok(["inbox"]);
    const review = inbox.slice(inbox.indexOf("in review:"));
    for (const part of [ids.solo!, url, `loom done ${ids.solo}`, `loom retry ${ids.solo}`]) expect(review).toContain(part);
    expect(inbox).not.toContain("needs attention");
    expect(await cli.ok(["list"])).toContain("◎ in-review");
    expect(await cli.ok(["tree"])).toContain(`◎ ${ids.solo}`);
  });

  test("retry sends it back to ready", async () => {
    const ids = await applied();
    await publish(ids.solo!);
    expect(await cli.ok(["retry", ids.solo!])).toContain("continues on its branch");
    expect(await status(ids.solo!)).toBe("ready");
  });

  test("done marks it merged", async () => {
    const ids = await applied();
    await publish(ids.solo!);
    const seen: string[] = [];
    const out = await cli.ok(["done", ids.solo!], {
      markMerged: async (app, id) => {
        seen.push(id);
        return app.store.updateItem(id, { status: "done" });
      },
    });
    expect(seen).toEqual([ids.solo!]);
    expect(out).toContain("is done");
  });

  test("done, unstubbed, refuses items that are not in review", async () => {
    const ids = await applied();
    expect((await cli.run(["done", ids.solo!])).code).toBe(6);
    await publish(ids.solo!);
    await cli.ok(["done", ids.solo!]);
    expect(await status(ids.solo!)).toBe("done");
  });
});

describe("status actions", () => {
  test("approve without --all-children reports the remaining drafts", async () => {
    const ids = await applied();
    const out = await cli.ok(["approve", ids.e!]);
    expect(out).toContain("2 stories are still drafts");
    expect(await status(ids.a!)).toBe("draft");
    await cli.ok(["approve", ids.e!, "--all-children"]);
    expect([await status(ids.a!), await status(ids.b!)]).toEqual(["ready", "ready"]);
  });

  test("approve refuses what is not a draft", async () => {
    const ids = await applied();
    expect((await cli.run(["approve", ids.solo!, "--all-children"])).code).toBe(5);
    await cli.ok(["drop", ids.solo!]);
    expect(await status(ids.solo!)).toBe("dropped");
    expect((await cli.run(["approve", ids.solo!])).code).toBe(6);
  });

  test("retry returns needs-you to ready", async () => {
    const ids = await applied();
    expect((await cli.run(["retry", ids.solo!])).code).toBe(6);
    await cli.app.store.updateItem(ids.solo!, {
      status: "needs-you",
      needsYou: { reason: "usage-limit", detail: "later" },
    });
    await cli.ok(["retry", ids.solo!]);
    const item = await cli.app.store.requireItem(ids.solo!);
    expect(item.status).toBe("ready");
    expect(item.needsYou).toBeUndefined();
  });

  test("edit re-reads the file", async () => {
    const ids = await applied();
    const script = join(cli.dir, "editor.sh");
    writeFileSync(script, 'echo "extra line" >> "$1"\n');
    await cli.ok(["edit", ids.solo!], { env: { ...gitEnv, EDITOR: `sh ${script}` } });
    expect((await cli.app.store.requireItem(ids.solo!)).body).toContain("extra line");

    writeFileSync(script, 'echo broken > "$1"\n');
    const result = await cli.run(["edit", ids.solo!], { env: { ...gitEnv, EDITOR: `sh ${script}` } });
    expect(result.code).toBe(5);
    expect((await cli.run(["edit", ids.a!])).code).toBe(8);
  });
});
