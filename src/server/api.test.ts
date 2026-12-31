import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../config/index.ts";
import type { Item, NewItem } from "../core/types.ts";
import { useServer } from "./testing.ts";

const t = useServer();
const add = (extra: Partial<NewItem> = {}): Promise<Item> =>
  t.app.store.createItem({ project: "demo", type: "story", title: "A story", ...extra });
const finishedRun = async (extra: object = {}) => {
  const run = await t.app.runlog.start({ kind: "run", project: "demo", config: DEFAULT_CONFIG, ...extra });
  await run.finish("done");
  return run.record.id;
};

describe("transport", () => {
  test("serves the page and the files it loads", async () => {
    const { status, body } = await t.call("GET", "/");
    expect(status).toBe(200);
    expect(body).toContain('id="root"');
    const assets = [...body.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((match) => match[1]);
    expect(assets).toHaveLength(2);
    for (const asset of assets) expect((await t.call("GET", asset)).status).toBe(200);
    expect((await t.call("GET", "/nope.js")).status).toBe(404);
  }, 30_000);

  test("unknown endpoints, wrong methods and bad bodies are errors", async () => {
    expect((await t.call("GET", "/api/nope")).status).toBe(404);
    expect((await t.call("DELETE", "/api/projects")).status).toBe(405);
    const bad = await fetch(`${t.url}/api/drain`, { method: "POST", body: "{" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: { code: "invalid", message: expect.any(String) } });
  });

  test("refuses requests made by other sites", async () => {
    const attempt = (headers: Record<string, string>) =>
      fetch(`${t.url}/api/drain`, { method: "POST", body: "{}", headers }).then((r) => r.status);
    expect(await attempt({ origin: "https://evil.example" })).toBe(403);
    expect(await attempt({ host: "evil.example" })).toBe(403);
    expect((await fetch(`${t.url}/ws`, { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect(await attempt({ origin: t.url })).toBe(200);
  });
});

describe("projects", () => {
  test("list and get, with counts and checkout", async () => {
    await add();
    const { body } = await t.call("GET", "/api/projects");
    expect(body).toEqual([expect.objectContaining({ name: "demo", counts: { draft: 1 }, checkout: t.root })]);
    expect((await t.call("GET", "/api/projects/demo")).body.context).toBe("");
    expect((await t.call("GET", "/api/projects/other")).status).toBe(404);
  });

  test("update checks and overrides", async () => {
    const checks = [{ name: "lint", command: "bun lint", timeoutSeconds: 5 }];
    const overrides = { roles: { worker: { model: "m2" } } };
    const ok = await t.call("PATCH", "/api/projects/demo", { checks, overrides });
    expect(ok.body).toMatchObject({ checks, overrides });
    expect((await t.call("PATCH", "/api/projects/demo", { overrides: null })).body.overrides).toBeUndefined();

    const bad = await t.call("PATCH", "/api/projects/demo", { overrides: { roles: { worker: { effort: "wild" } } } });
    expect([bad.status, bad.body.error.code]).toEqual([400, "config"]);
    expect((await t.call("PATCH", "/api/projects/demo", { checks: [{ name: "x" }] })).status).toBe(400);
    expect((await t.call("PATCH", "/api/projects/demo", { repo: "x" })).status).toBe(400);
  });

  test("context", async () => {
    expect((await t.call("PUT", "/api/projects/demo/context", { text: "Use tabs." })).status).toBe(200);
    expect((await t.call("GET", "/api/projects/demo/context")).body).toEqual({ text: "Use tabs." });
    expect((await t.call("PUT", "/api/projects/nope/context", { text: "" })).status).toBe(404);
  });

  test("tree nests stories and lists what is ready", async () => {
    const epic = await add({ type: "epic", status: "ready" });
    const child = await add({ parent: epic.id, status: "ready" });
    const alone = await add();
    const { body } = await t.call("GET", "/api/projects/demo/tree");
    expect(body.epics).toEqual([{ epic, stories: [child] }]);
    expect(body.stories).toEqual([alone]);
    expect(body.ready.toSorted()).toEqual([epic.id, child.id].toSorted());
  });
});

describe("inbox", () => {
  test("groups by what is needed", async () => {
    const epic = await add({ type: "epic" });
    const child = await add({ parent: epic.id });
    const stuck = await add({ status: "running" });
    await t.app.store.updateItem(stuck.id, { status: "needs-you", needsYou: { reason: "checks-failing", detail: "x" } });
    const published = await add({ status: "running" });
    await t.app.store.updateItem(published.id, { status: "needs-you", needsYou: { reason: "review", detail: "x" } });

    for (const path of ["/api/inbox", "/api/projects/demo/inbox"]) {
      const { body } = await t.call("GET", path);
      expect(body.approve).toEqual([{ item: epic, children: [child] }]);
      expect(body.needsYou.map((i: Item) => i.id)).toEqual([stuck.id]);
      expect(body.review.map((i: Item) => i.id)).toEqual([published.id]);
    }
  });

  test("mark merged", async () => {
    t.deps.markMerged = (async (_app: unknown, id: string) => t.app.store.updateItem(id, { status: "done" })) as never;
    const item = await add({ status: "needs-you" });
    expect((await t.call("POST", `/api/items/${item.id}/merged`)).status).toBe(409);
    await t.app.store.updateItem(item.id, { needsYou: { reason: "review", detail: "" } });
    expect((await t.call("POST", `/api/items/${item.id}/merged`)).body.status).toBe("done");
  });
});

describe("items", () => {
  test("list with filters", async () => {
    const epic = await add({ type: "epic", status: "ready" });
    const child = await add({ parent: epic.id });
    const ids = async (query: string) => (await t.call("GET", `/api/items?${query}`)).body.map((i: Item) => i.id);
    expect(await ids(`parent=${epic.id}`)).toEqual([child.id]);
    expect(await ids("type=epic&status=ready,done")).toEqual([epic.id]);
    expect((await t.call("GET", "/api/items?status=nope")).status).toBe(400);
  });

  test("detail includes relations and runs", async () => {
    const first = await add();
    const second = await add({ dependsOn: [first.id] });
    const run = await finishedRun({ itemId: first.id });
    const { body } = await t.call("GET", `/api/items/${first.id}`);
    expect(body.dependents.map((i: Item) => i.id)).toEqual([second.id]);
    expect(body.runs.map((r: { id: string }) => r.id)).toEqual([run]);
    expect((await t.call("GET", "/api/items/zzzzzz")).status).toBe(404);
  });

  test("patch edits a draft; changed criteria reopen and new ones get fresh ids", async () => {
    const item = await add({
      criteria: [
        { id: "c1", text: "one", kind: "judged", status: "met", evidence: "e" },
        { id: "c2", text: "two", kind: "judged", status: "met" },
      ],
    });
    const { status, body } = await t.call("PATCH", `/api/items/${item.id}`, {
      title: "New",
      criteria: [
        { id: "c1", text: "one", kind: "judged" },
        { id: "c2", text: "two!", kind: "command", command: "true" },
        { text: "three", kind: "judged" },
      ],
    });
    expect(status).toBe(200);
    expect(body.title).toBe("New");
    expect(body.criteria).toEqual([
      { id: "c1", text: "one", kind: "judged", status: "met", evidence: "e" },
      { id: "c2", text: "two!", kind: "command", command: "true", status: "open" },
      { id: "c3", text: "three", kind: "judged", status: "open" },
    ]);
  });

  test("patch rejects bad fields, cycles and finished items", async () => {
    const a = await add();
    const b = await add({ dependsOn: [a.id] });
    const patch = (id: string, body: object) => t.call("PATCH", `/api/items/${id}`, body);
    expect((await patch(a.id, { status: "done" })).status).toBe(400);
    expect((await patch(a.id, { criteria: [{ text: "x", kind: "command" }] })).status).toBe(400);
    const cycle = await patch(a.id, { dependsOn: [b.id] });
    expect([cycle.status, cycle.body.error.code]).toEqual([409, "cycle"]);
    const done = await add({ status: "done" });
    expect((await patch(done.id, { title: "x" })).status).toBe(409);
    const stuck = await add({ status: "needs-you" });
    expect((await patch(stuck.id, { title: "x" })).status).toBe(409);
    expect((await patch(stuck.id, { overrides: { run: { maxFixRounds: 4 } } })).body.overrides).toEqual({
      run: { maxFixRounds: 4 },
    });
    expect((await patch(stuck.id, { overrides: {} })).body.overrides).toBeUndefined();
  });

  test("approve, with and without children", async () => {
    const epic = await add({ type: "epic" });
    const child = await add({ parent: epic.id });
    expect((await t.call("POST", `/api/items/${epic.id}/approve`)).body.status).toBe("ready");
    expect((await t.app.store.requireItem(child.id)).status).toBe("draft");
    await t.call("POST", `/api/items/${epic.id}/approve`, { children: true });
    expect((await t.app.store.requireItem(child.id)).status).toBe("ready");
    expect((await t.call("POST", `/api/items/${epic.id}/approve`)).status).toBe(409);
  });

  test("drop, retry and note", async () => {
    const epic = await add({ type: "epic" });
    const child = await add({ parent: epic.id });
    await t.call("POST", `/api/items/${epic.id}/drop`, { children: true });
    expect((await t.app.store.requireItem(child.id)).status).toBe("dropped");

    const stuck = await add({ status: "needs-you" });
    const retried = await t.call("POST", `/api/items/${stuck.id}/retry`, { note: "try harder" });
    expect(retried.body).toMatchObject({ status: "ready", notes: [{ author: "user", text: "try harder" }] });
    expect((await t.call("POST", `/api/items/${stuck.id}/retry`)).status).toBe(409);
    expect((await t.call("POST", `/api/items/${stuck.id}/notes`, { text: "hi" })).body.notes).toHaveLength(2);
    expect((await t.call("POST", `/api/items/${stuck.id}/notes`, { text: " " })).status).toBe(400);
    expect((await t.call("GET", "/api/ready?project=demo")).body.map((i: Item) => i.id)).toEqual([stuck.id]);
  });
});

test("plan apply: dry run, errors, create", async () => {
  const story = { ref: "a", type: "story", title: "A", body: "", criteria: [], tasks: [], dependsOn: [], children: [] };
  const plan = { project: "demo", parent: "", items: [story] };
  expect((await t.call("POST", "/api/plans/apply", { plan, dryRun: true })).body).toEqual({ ok: true, created: [] });
  expect(await t.app.store.listItems()).toEqual([]);
  const bad = await t.call("POST", "/api/plans/apply", { plan: { ...plan, items: [{ ...story, title: "" }] } });
  expect(bad.body).toMatchObject({ ok: false, errors: [{ path: "items[0].title", code: "missing-field" }] });
  const created = await t.call("POST", "/api/plans/apply", { plan });
  expect(created.body.created).toEqual([{ ref: "a", id: expect.any(String) }]);
});

describe("run log", () => {
  test("list, get, transcript, query", async () => {
    const run = await t.app.runlog.start({ kind: "run", project: "demo", itemId: "abc", config: DEFAULT_CONFIG });
    const id = run.record.id;
    const transcript = run.openTranscript("1-worker");
    transcript.write({ hello: 1 });
    await transcript.close();
    await run.append({ type: "log", at: "2026-01-01T00:00:00Z", message: "m" });
    await run.finish("done");
    expect((await t.call("GET", "/api/runs?kind=run&outcome=done&limit=5&itemId=abc")).body).toHaveLength(1);
    expect((await t.call("GET", "/api/runs?outcome=failed")).body).toEqual([]);
    expect((await t.call("GET", "/api/runs?limit=x")).status).toBe(400);
    expect((await t.call("GET", `/api/runs/${id}`)).body).toMatchObject({ record: { id }, events: [{ message: "m" }] });
    expect((await t.call("GET", `/api/runs/${id}/transcripts/1-worker`)).body).toBe('{"hello":1}\n');
    expect((await t.call("GET", `/api/runs/${id}/transcripts/2-worker`)).status).toBe(404);
    expect((await t.call("GET", "/api/runs/none")).status).toBe(404);
    const rows = await t.call("POST", "/api/runs/query", { sql: "SELECT id FROM runs" });
    expect(rows.body).toEqual({ rows: [{ id }] });
    expect((await t.call("POST", "/api/runs/query", { sql: "DELETE FROM runs" })).status).toBe(400);
  });
});

test("config shows the resolved values and each layer", async () => {
  await Bun.write(join(t.root, "config.toml"), "[run]\nmaxFixRounds = 4\n");
  const epic = await add({ type: "epic", overrides: { run: { bestOf: 2 } } });
  const item = await add({ parent: epic.id, overrides: { roles: { worker: { model: "m9" } } } });
  const { body } = await t.call("GET", `/api/config?item=${item.id}`);
  expect(body.layers.map((l: { source: string }) => l.source)).toEqual(["defaults", "user", "project", "epic", "item"]);
  expect(body.resolved.roles.worker.model).toBe("m9");
  const defaults = await t.call("GET", "/api/config");
  expect(defaults.body.resolved.run.maxFixRounds).toBe(4);
  expect(defaults.body.layers).toHaveLength(2);
  expect(defaults.body.backends).toEqual(["claude"]);
});

describe("audit functions", () => {
  test("doctor, outcomes, audit and its reports", async () => {
    t.deps.doctor = async () => [{ name: "git", ok: true, detail: "fine" }];
    expect((await t.call("GET", "/api/doctor")).body).toEqual([{ name: "git", ok: true, detail: "fine" }]);

    t.deps.collectOutcomes = async () => [{ runId: "r", added: 2 }];
    const job = (await t.call("POST", "/api/outcomes", { project: "demo" })).body;
    await Bun.sleep(5);
    expect((await t.call("GET", `/api/jobs/${job.id}`)).body).toMatchObject({ status: "done", result: [{ added: 2 }] });

    let focus: string | undefined;
    t.deps.runAudit = async (_app, _project, opts) => {
      focus = opts?.focus;
      throw new Error("no backend");
    };
    const audit = (await t.call("POST", "/api/projects/demo/audits", { focus: "cost" })).body;
    await Bun.sleep(5);
    expect(focus).toBe("cost");
    expect((await t.call("GET", `/api/jobs/${audit.id}`)).body).toMatchObject({ status: "failed", error: "no backend" });

    await mkdir(join(t.root, "projects/demo/audits"), { recursive: true });
    await Bun.write(join(t.root, "projects/demo/audits/2026-01-01-x.md"), "# Audit");
    expect((await t.call("GET", "/api/projects/demo/audits")).body).toMatchObject([{ name: "2026-01-01-x.md" }]);
    expect((await t.call("GET", "/api/projects/demo/audits/2026-01-01-x.md")).body.text).toBe("# Audit");
    expect((await t.call("GET", "/api/projects/demo/audits/..%2Fproject.toml")).status).toBe(404);
    expect((await t.call("GET", "/api/projects/demo/audits/..%2Fcontext.md")).status).toBe(404);
  });

  test("eval replays a run with checked overrides", async () => {
    const id = await finishedRun();
    let used: unknown;
    t.deps.runEval = async (_app, runId, overrides) => {
      used = overrides;
      return { itemId: "x", original: { runId }, replay: { runId: "r2" }, criteria: [] } as never;
    };
    const overrides = { roles: { worker: { model: "m2" } } };
    const job = await t.call("POST", `/api/runs/${id}/eval`, { overrides });
    await Bun.sleep(5);
    expect(used).toEqual(overrides);
    expect((await t.call("GET", `/api/jobs/${job.body.id}`)).body).toMatchObject({
      kind: "eval",
      evalOf: id,
      status: "done",
      result: { replay: { runId: "r2" } },
    });
    expect((await t.call("POST", `/api/runs/${id}/eval`, { overrides: { nope: 1 } })).status).toBe(400);
  });
});
