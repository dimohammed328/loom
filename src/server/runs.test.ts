import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { LoomError, type NewItem } from "../core/types.ts";
import { changeForPath } from "./changes.ts";
import type { ServerDeps } from "./deps.ts";
import { Outcomes } from "./outcomes.ts";
import type { Job, ServerMessage } from "./protocol.ts";
import { useServer } from "./testing.ts";

const t = useServer();
const add = (extra: Partial<NewItem> = {}) =>
  t.app.store.createItem({ project: "demo", type: "story", title: "A story", status: "ready", ...extra });

const jobEnded = (id: string) => (m: ServerMessage) => m.type === "job" && m.job.id === id && m.job.status !== "running";

describe("hosting runs", () => {
  test("starts in the background, reports the run, refuses a second start", async () => {
    const item = await add();
    const overrides = { run: { recipe: "quick" } };
    const { status, body: job } = await t.call("POST", `/api/items/${item.id}/run`, { overrides });
    expect(status).toBe(200);
    expect(job).toMatchObject({ kind: "run", status: "running", itemId: item.id, live: [{ itemId: item.id }] });
    expect(t.driver.calls[0]?.opts.overrides).toEqual(overrides);

    const again = await t.call("POST", `/api/items/${item.id}/run`);
    expect([again.status, again.body.error.code]).toEqual([409, "conflict"]);
    expect((await t.call("PATCH", `/api/items/${item.id}`, { title: "x" })).status).toBe(409);
    expect((await t.call("POST", `/api/items/${item.id}/drop`)).status).toBe(409);

    const socket = await t.socket();
    t.driver.finishAll();
    await socket.waitFor(jobEnded(job.id));
    expect((await t.call("GET", `/api/jobs/${job.id}`)).body).toMatchObject({ status: "done", live: [] });
    expect((await t.call("POST", `/api/items/${item.id}/run`)).status).toBe(200);
  });

  test("two simultaneous starts leave one run", async () => {
    const item = await add();
    const results = await Promise.all([1, 2].map(() => t.call("POST", `/api/items/${item.id}/run`)));
    expect(results.map((r) => r.status).toSorted()).toEqual([200, 409]);
    expect(t.driver.calls).toHaveLength(1);
  });

  test("abort stops the run", async () => {
    const item = await add();
    const { body: job } = await t.call("POST", `/api/items/${item.id}/run`);
    const socket = await t.socket();
    expect((await t.call("POST", `/api/runs/${job.runIds[0]}/abort`)).status).toBe(200);
    await socket.waitFor(jobEnded(job.id));
    expect((await t.call("GET", `/api/jobs/${job.id}`)).body.status).toBe("aborted");
    expect((await t.call("GET", `/api/runs/${job.runIds[0]}`)).body.record.outcome).toBe("aborted");
    expect((await t.call("POST", `/api/runs/${job.runIds[0]}/abort`)).status).toBe(409);
  });

  test("only ready items start, and early failures are returned", async () => {
    const draft = await add({ status: "draft" });
    expect((await t.call("POST", `/api/items/${draft.id}/run`)).status).toBe(409);
    t.driver.failWith = new LoomError("config", "no checkout");
    const item = await add();
    const failed = await t.call("POST", `/api/items/${item.id}/run`);
    expect([failed.status, failed.body.error.message]).toEqual([400, "no checkout"]);
  });

  test("an epic, its stories and a drain do not overlap", async () => {
    const epic = await add({ type: "epic" });
    const story = await add({ parent: epic.id });
    expect((await t.call("POST", `/api/items/${epic.id}/run`)).status).toBe(200);
    expect((await t.call("POST", `/api/items/${story.id}/run`)).status).toBe(409);
    expect((await t.call("POST", "/api/drain", { project: "demo" })).status).toBe(409);
  });

  test("drain", async () => {
    await add();
    await add();
    const { body: job } = await t.call("POST", "/api/drain", { project: "demo" });
    expect(job.kind).toBe("drain");
    expect((await t.call("POST", "/api/drain")).status).toBe(409);
    expect((await t.call("POST", "/api/drain", { project: "nope" })).status).toBe(404);
    await Bun.sleep(20);
    const [listed] = (await t.call("GET", "/api/jobs")).body as Job[];
    expect(listed?.live).toHaveLength(2);
    expect(listed?.live[0]).toMatchObject({ role: "worker", activity: "Read a.ts" });
  });
});

describe("live updates", () => {
  test("driver events reach subscribers only", async () => {
    const [all, one, none] = [await t.socket(), await t.socket(), await t.socket()];
    all.send({ type: "subscribe", topic: "runs" });
    one.send({ type: "subscribe", topic: "run:other" });
    await Bun.sleep(10);
    const item = await add();
    await t.call("POST", `/api/items/${item.id}/run`);
    await all.waitFor((m) => m.type === "driver" && m.event.type === "run-event");
    await all.waitFor((m) => m.type === "driver" && m.event.type === "agent-event");
    await none.waitFor((m) => m.type === "job");
    for (const socket of [one, none]) expect(socket.received.filter((m) => m.type === "driver")).toEqual([]);

    all.send({ type: "unsubscribe", topic: "runs" });
    await Bun.sleep(10);
    t.driver.finishAll();
    await all.waitFor((m) => m.type === "job" && m.job.status === "done");
    expect(all.received.some((m) => m.type === "driver" && m.event.type === "run-finished")).toBe(false);
  });

  test("changes are announced whether made here or by another process", async () => {
    const socket = await t.socket();
    const item = await add();
    await socket.waitFor((m) => m.type === "item-changed" && m.id === item.id);

    socket.received.length = 0;
    await t.call("POST", `/api/items/${item.id}/notes`, { text: "hi" });
    await socket.waitFor((m) => m.type === "item-changed" && m.id === item.id);

    await Bun.write(join(t.root, "projects/demo/context.md"), "notes");
    await socket.waitFor((m) => m.type === "project-changed" && m.project === "demo");
    await Bun.write(join(t.root, "config.toml"), "");
    await socket.waitFor((m) => m.type === "config-changed");
  });

  test("bad messages get an error and keep the connection", async () => {
    const socket = await t.socket();
    socket.socket.send("{");
    await socket.waitFor((m) => m.type === "error" && m.code === "invalid");
    socket.send({ type: "subscribe", topic: "groom:none" });
    await socket.waitFor((m) => m.type === "error" && m.code === "not-found");
  });
});

test("changeForPath", () => {
  expect(changeForPath("demo/items/abc123.md")).toEqual({ type: "item-changed", project: "demo", id: "abc123" });
  expect(changeForPath("demo/items/.abc123.md.ff.tmp")).toBeUndefined();
  expect(changeForPath("demo/runs/r1/events.jsonl")).toEqual({ type: "run-changed", project: "demo", runId: "r1" });
  expect(changeForPath("demo/runs")).toBeUndefined();
  expect(changeForPath("demo/project.toml")).toEqual({ type: "project-changed", project: "demo" });
  expect(changeForPath("demo/.project.toml.ff.tmp")).toBeUndefined();
});

test("pull requests are checked regularly, and merged items announced", async () => {
  const item = await add({ status: "needs-you" });
  let passes = 0;
  const changes: unknown[] = [];
  const deps = {
    async collectOutcomes() {
      if (++passes === 1) throw new Error("offline");
      return [{ runId: "r", added: 1, markedDone: item.id }];
    },
  } as unknown as ServerDeps;
  const outcomes = new Outcomes(t.app, deps, (change) => changes.push(change));
  const log = spyOn(console, "error").mockImplementation(() => {});
  outcomes.start(5);
  while (changes.length === 0) await Bun.sleep(2);
  outcomes.stop();
  expect(log).toHaveBeenCalledTimes(1);
  log.mockRestore();
  expect(changes[0]).toEqual({ type: "item-changed", project: "demo", id: item.id });
});
