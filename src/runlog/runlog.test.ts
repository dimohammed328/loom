import { describe, expect, test } from "bun:test";
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import packageJson from "../../package.json";
import type { RunEvent } from "../core/types.ts";
import { config, logEvent, useStore } from "./fixtures.ts";
import { openRunLog } from "./index.ts";

const ctx = useStore();
const start = (extra: { project?: string; itemId?: string; kind?: "run" | "eval" } = {}) =>
  ctx.log.start({ kind: "run", project: "alpha", config, ...extra });

describe("lifecycle", () => {
  test("start, append, finish round-trip", async () => {
    const run = await start({ itemId: "item1" });
    expect(run.record.id).toMatch(/^\d{8}-\d{6}-[a-z0-9]{4}$/);
    expect(run.record.outcome).toBe("running");
    expect(run.record.loomVersion).toBe(packageJson.version);
    expect(run.dir).toBe(join(ctx.store.runsDir("alpha"), run.record.id));
    expect(JSON.parse(await readFile(join(run.dir, "run.json"), "utf8")).outcome).toBe("running");

    const first = await run.append(logEvent("one"));
    expect(first).toMatchObject({ seq: 1, runId: run.record.id, message: "one" });
    await run.append(logEvent("two"));
    await run.update({ headSha: "abc", branch: "feature" });
    await run.finish("done");
    expect(run.record.endedAt).toBeDefined();

    const loaded = await openRunLog(ctx.store).get(run.record.id);
    expect(loaded!.record).toEqual(run.record);
    expect(loaded!.record).toMatchObject({ outcome: "done", headSha: "abc", branch: "feature" });
    expect(loaded!.events.map((e) => e.seq)).toEqual([1, 2]);
    expect((await readdir(run.dir)).sort()).toEqual(["events.jsonl", "run.json"]);
  });

  test("update cannot change identity", async () => {
    const run = await start();
    const { id } = run.record;
    await run.update({ id: "other", project: "beta", label: "x" } as never);
    expect(run.record).toMatchObject({ id, project: "alpha", label: "x" });
  });

  test("concurrent appends and updates keep order", async () => {
    const run = await start();
    const events = await Promise.all([
      ...Array.from({ length: 20 }, (_, i) => run.append(logEvent(`${i}`))),
    ]);
    await Promise.all([run.update({ label: "a" }), run.update({ branch: "b" })]);
    expect(events.map((e) => e.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect((await ctx.log.get(run.record.id))!.events).toEqual(events);
    expect(run.record).toMatchObject({ label: "a", branch: "b" });
  });

  test("ids are unique for runs started together", async () => {
    const runs = await Promise.all(Array.from({ length: 30 }, () => start()));
    expect(new Set(runs.map((r) => r.record.id)).size).toBe(30);
  });

  test("seq continues after open()", async () => {
    const run = await start();
    await run.append(logEvent("one"));
    await run.append(logEvent("two"));
    const resumed = await openRunLog(ctx.store).open(run.record.id);
    expect(resumed.record).toEqual(run.record);
    expect((await resumed.append(logEvent("three"))).seq).toBe(3);
  });

  test("open and appendOutcome reject unknown runs", async () => {
    await expect(ctx.log.open("nope")).rejects.toMatchObject({ code: "not-found" });
    await expect(
      ctx.log.appendOutcome("nope", { at: "t", kind: "revert", detail: "" }),
    ).rejects.toMatchObject({ code: "not-found" });
  });

  test("subscribe and unsubscribe", async () => {
    const run = await start();
    const seen: RunEvent[] = [];
    const unsubscribe = run.subscribe((e) => seen.push(e));
    const first = await run.append(logEvent("one"));
    unsubscribe();
    await run.append(logEvent("two"));
    expect(seen).toEqual([first]);
  });

  test("a throwing listener does not fail the append", async () => {
    const run = await start();
    const original = console.error;
    console.error = () => {};
    try {
      run.subscribe(() => {
        throw new Error("viewer");
      });
      expect((await run.append(logEvent("one"))).seq).toBe(1);
    } finally {
      console.error = original;
    }
  });
});

describe("outcomes", () => {
  test("appends with the next seq to a finished run", async () => {
    const run = await start();
    await run.append(logEvent("one"));
    await run.finish("done");
    const other = openRunLog(ctx.store);
    await other.appendOutcome(run.record.id, { at: "t", kind: "pr-merged", detail: "ok" });
    await other.appendOutcome(run.record.id, { at: "t", kind: "revert", detail: "no" });
    const { events } = (await ctx.log.get(run.record.id))!;
    expect(events.map((e) => [e.type, e.seq])).toEqual([["log", 1], ["outcome", 2], ["outcome", 3]]);
  });

  test("rejects a running run", async () => {
    const run = await start();
    await expect(
      ctx.log.appendOutcome(run.record.id, { at: "t", kind: "revert", detail: "" }),
    ).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("corruption", () => {
  test("truncated last line is skipped, and later appends survive it", async () => {
    const run = await start();
    await run.append(logEvent("one"));
    await appendFile(join(run.dir, "events.jsonl"), '{"type":"log","seq":2,"mess');
    expect((await ctx.log.get(run.record.id))!.events).toHaveLength(1);

    const resumed = await openRunLog(ctx.store).open(run.record.id);
    await resumed.append(logEvent("two"));
    const { events } = (await ctx.log.get(run.record.id))!;
    expect(events.map((e) => e.seq)).toEqual([1, 2]);
    expect(await ctx.log.query("SELECT count(*) AS n FROM runs")).toEqual([{ n: 1 }]);
  });

  test("a run directory without a readable run.json is ignored", async () => {
    const dir = join(ctx.store.runsDir("alpha"), "broken");
    await mkdir(dir, { recursive: true });
    expect(await ctx.log.list()).toEqual([]);
    await writeFile(join(dir, "run.json"), "{");
    expect(await ctx.log.list()).toEqual([]);
    expect(await ctx.log.get("broken")).toBeUndefined();
  });
});

describe("list and get", () => {
  test("newest first, with every filter and limit", async () => {
    const a = await start({ itemId: "item1" });
    await Bun.sleep(5);
    const b = await start({ project: "beta", itemId: "item2", kind: "eval" });
    await Bun.sleep(5);
    const c = await start({ itemId: "item2" });
    await a.finish("failed");

    const ids = async (filter?: Parameters<typeof ctx.log.list>[0]) =>
      (await ctx.log.list(filter)).map((r) => r.id);
    const [ia, ib, ic] = [a.record.id, b.record.id, c.record.id];
    expect(await ids()).toEqual([ic, ib, ia]);
    expect(await ids({ project: "alpha" })).toEqual([ic, ia]);
    expect(await ids({ project: "missing" })).toEqual([]);
    expect(await ids({ itemId: "item2" })).toEqual([ic, ib]);
    expect(await ids({ kind: "eval" })).toEqual([ib]);
    expect(await ids({ outcome: "failed" })).toEqual([ia]);
    expect(await ids({ limit: 2 })).toEqual([ic, ib]);
    expect(await ids({ limit: 0 })).toEqual([]);
    expect(await ids({ itemId: "item2", project: "alpha", kind: "run", outcome: "running" })).toEqual([ic]);
  });

  test("get finds a run in any project", async () => {
    const run = await start({ project: "beta" });
    expect((await ctx.log.get(run.record.id))!.record.project).toBe("beta");
    expect(await ctx.log.get("20000101-000000-zzzz")).toBeUndefined();
    expect(await ctx.log.get("../runs")).toBeUndefined();
  });
});

describe("transcripts", () => {
  test("write and read round-trip", async () => {
    const run = await start();
    const writer = run.openTranscript("1-worker");
    expect(writer.path).toBe("transcripts/1-worker.jsonl.gz");
    const messages = Array.from({ length: 2000 }, (_, i) => ({ i, text: "line\nbreak é" }));
    for (const message of messages) writer.write(message);
    await writer.close();
    writer.write({ late: true });
    await writer.close();

    const text = await ctx.log.readTranscript(run.record.id, "1-worker");
    expect(text!.trimEnd().split("\n").map((l) => JSON.parse(l))).toEqual(messages);
    const bytes = await readFile(join(run.dir, writer.path));
    expect([bytes[0], bytes[1]]).toEqual([0x1f, 0x8b]);
  });

  test("absent transcript or run is undefined; empty is empty", async () => {
    const run = await start();
    expect(await ctx.log.readTranscript(run.record.id, "9-worker")).toBeUndefined();
    expect(await ctx.log.readTranscript("nope", "1-worker")).toBeUndefined();
    await run.openTranscript("2-worker").close();
    expect(await ctx.log.readTranscript(run.record.id, "2-worker")).toBe("");
  });

  test("rejects ids that would escape the directory", async () => {
    const run = await start();
    expect(() => run.openTranscript("../x")).toThrow("invalid invocation id");
  });
});
