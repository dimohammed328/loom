import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { AgentRequest, Item, NewItem } from "../core/types.ts";
import { markMerged } from "./index.ts";
import { command, judge, judged, PROJECT, report, sh, useWorld, writes } from "./testing.ts";

const w = useWorld();

type Act = (request: AgentRequest) => Promise<object>;
/** Picks a worker's behaviour by the story title in its prompt. */
const byTitle = (acts: Record<string, Act>) => (request: AgentRequest) => {
  const found = Object.entries(acts).find(([title]) => request.prompt.includes(`## ${title}\n`));
  if (!found) throw new Error(`no script for: ${request.prompt.slice(0, 300)}`);
  return found[1](request);
};

const epicWith = async (extra: Partial<NewItem> = {}) =>
  w().item({ type: "epic", title: "Big thing", body: "Why it matters.", ...extra });
const status = async (item: Item) => (await w().app.store.requireItem(item.id)).status;

describe("epic", () => {
  test("independent stories run together, dependents after, merged serially into one PR", async () => {
    await w().checks([{ name: "ok", command: "true" }]);
    const epic = await epicWith({ criteria: [command("c1", "test -f a && test -f b && test -f c"), judged("c2")] });
    const a = await w().item({ title: "Story A", parent: epic.id });
    const b = await w().item({ title: "Story B", parent: epic.id });
    const c = await w().item({ title: "Story C", parent: epic.id, dependsOn: [a.id, b.id] });

    let arrived = 0;
    let bothHere = () => {};
    const together = new Promise<void>((resolve) => {
      bothHere = resolve;
    });
    const meet = (act: Act): Act => async (request) => {
      if (++arrived === 2) bothHere();
      await together; // hangs unless both are in flight at once
      return act(request);
    };
    const fake = w().script({
      worker: byTitle({
        "Story A": meet(writes({ a: "1" })),
        "Story B": meet(writes({ b: "1" })),
        "Story C": async (request) => {
          expect(await sh(request.cwd, "ls a b")).toBe("a\nb");
          expect(request.prompt).toContain("### Big thing\n\nWhy it matters.");
          return writes({ c: "1" })(request);
        },
      }),
      validator: [judge()],
    });
    const summary = await w().app.driver.run(epic.id);
    expect(summary).toMatchObject({ outcome: "done", branch: "big-thing" });
    expect(await Promise.all([epic, a, b, c].map(status))).toEqual(["needs-you", "done", "done", "done"]);
    expect((await w().app.store.requireItem(epic.id)).needsYou?.reason).toBe("review");
    expect(fake.callsFor("validator")[0]!.prompt).toContain("- Story A\n- Story B\n- Story C");

    const prs = await w().prs();
    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({ "--title": "Big thing", "--head": "big-thing", "--base": "main" });
    expect(prs[0]!["--body"]).toContain("## Stories\n\n- Story A\n- Story B\n- Story C");
    const merges = await sh(w().origin, "git log --merges --first-parent --format=%s main..big-thing");
    expect(merges.split("\n").sort()).toEqual(["Merge: Story A", "Merge: Story B", "Merge: Story C"]);
    expect(merges.split("\n")[0]).toBe("Merge: Story C");
    expect(await sh(w().origin, "git branch --format='%(refname:short)'")).toBe("big-thing\nmain");
    expect(await sh(w().checkout, "git worktree list | wc -l")).toBe("1");
    const runs = await w().app.runlog.list({ kind: "run" });
    expect(runs.map((run) => run.itemId).sort()).toEqual([epic.id, a.id, b.id, c.id].sort());
    expect(runs.every((run) => run.outcome === "done")).toBe(true);
  });

  test("concurrency is respected", async () => {
    await w().configure({ run: { concurrency: 2 } });
    const epic = await epicWith();
    for (const n of [1, 2, 3, 4]) await w().item({ title: `S${n}`, parent: epic.id });
    let now = 0;
    let most = 0;
    w().script({
      worker: async (request) => {
        most = Math.max(most, ++now);
        await Bun.sleep(700);
        now--;
        return writes({ [/## (S\d)/.exec(request.prompt)![1]!]: "1" })(request);
      },
    });
    expect((await w().app.driver.run(epic.id)).outcome).toBe("done");
    expect(most).toBe(2);
  });

  /** Two stories that change the same line. */
  const conflicting = async () => {
    const epic = await epicWith();
    const a = await w().item({ title: "Story A", parent: epic.id });
    const b = await w().item({ title: "Story B", parent: epic.id });
    const worker = byTitle({ "Story A": writes({ "shared.txt": "A\n" }), "Story B": writes({ "shared.txt": "B\n" }) });
    return { epic, a, b, worker };
  };

  test("a conflict is resolved by the resolver, even when it cannot commit", async () => {
    await w().checks([{ name: "ok", command: "! grep -q '<<<' shared.txt" }]);
    const { epic, worker } = await conflicting();
    const fake = w().script({
      worker,
      resolver: [
        async (request) => {
          expect(request.prompt).toContain("- shared.txt");
          expect(request.prompt).toContain("`big-thing`");
          expect(await Bun.file(join(request.cwd, "shared.txt")).text()).toContain("<<<<<<<");
          await Bun.write(join(request.cwd, "shared.txt"), "A and B\n");
          return { output: { resolved: true, summary: "kept both" } };
        },
      ],
    });
    expect((await w().app.driver.run(epic.id)).outcome).toBe("done");
    expect(fake.callsFor("resolver")).toHaveLength(1);
    expect(await sh(w().origin, "git show big-thing:shared.txt")).toBe("A and B");
    expect(await w().prs()).toHaveLength(1);
  });

  test.each([
    ["it gives up", { resolved: false, summary: "they contradict" }, "they contradict"],
    ["it leaves markers", { resolved: true, summary: "done!" }, "Conflict markers were left"],
  ])("an unresolved conflict (%s) waits for the user and can be retried", async (_name, output, expected) => {
    const { epic, a, b, worker } = await conflicting();
    w().script({ worker, resolver: { output } });
    expect((await w().app.driver.run(epic.id)).outcome).toBe("needs-you");
    const { store, driver } = w().app;
    const stories = await Promise.all([a, b].map((s) => store.requireItem(s.id)));
    expect(stories.map((s) => s.status).sort()).toEqual(["done", "needs-you"]);
    const stuck = stories.find((s) => s.status === "needs-you")!;
    expect(stuck.needsYou!.reason).toBe("merge-conflict");
    expect(stuck.needsYou!.detail).toContain(expected);
    expect(await store.requireItem(epic.id)).toMatchObject({ status: "needs-you", needsYou: { reason: "merge-conflict" } });
    expect(await sh(w().worktree(stuck.id), "git status --porcelain")).toBe("");
    expect(await sh(w().worktree(epic.id), "git status --porcelain")).toBe("");
    expect(await w().prs()).toEqual([]);

    await store.addNote(stuck.id, "user", "take both lines");
    for (const id of [stuck.id, epic.id]) await store.updateItem(id, { status: "ready" });
    const fake = w().script({
      worker: [
        async (request) => {
          await sh(request.cwd, "git merge big-thing || true; echo both > shared.txt; git commit -qam 'Fit together'");
          return report();
        },
      ],
    });
    expect((await driver.run(epic.id)).outcome).toBe("done");
    expect(fake.calls[0]!.prompt).toContain("take both lines");
    expect(await sh(w().origin, "git show big-thing:shared.txt")).toBe("both");
  });

  test("a story that fails does not stop an independent one", async () => {
    await w().configure({ run: { maxFixRounds: 0 } });
    const epic = await epicWith();
    const bad = await w().item({ title: "Bad", parent: epic.id, criteria: [command("c1", "false")] });
    const after = await w().item({ title: "After bad", parent: epic.id, dependsOn: [bad.id] });
    const good = await w().item({ title: "Good", parent: epic.id });
    w().script({ worker: byTitle({ Bad: writes({ x: "1" }), Good: writes({ y: "1" }) }) });
    const summary = await w().app.driver.run(epic.id);
    expect(summary.outcome).toBe("needs-you");
    expect(summary.detail).toContain('"Bad" is needs-you');
    expect(await Promise.all([epic, bad, after, good].map(status))).toEqual(["needs-you", "needs-you", "ready", "done"]);
    expect(await w().prs()).toEqual([]);
  });

  test("usage limit: stories in flight finish, no new ones start", async () => {
    await w().configure({ run: { concurrency: 1 } });
    const epic = await epicWith();
    await w().item({ title: "First", parent: epic.id });
    const second = await w().item({ title: "Second", parent: epic.id });
    w().script({ worker: [{ error: { kind: "usage-limit", message: "limit" } }] });
    await w().app.driver.run(epic.id);
    expect((await w().app.store.requireItem(epic.id)).needsYou?.reason).toBe("usage-limit");
    expect(await status(second)).toBe("ready");
  });

  test("abort: epic and stories go back to ready, and a new run finishes", async () => {
    const epic = await epicWith();
    const a = await w().item({ title: "Story A", parent: epic.id });
    const controller = new AbortController();
    w().script({ 
      worker: async () => {
        controller.abort();
        await Bun.sleep(5_000);
        return {};
      },
    });
    expect((await w().app.driver.run(epic.id, { signal: controller.signal })).outcome).toBe("aborted");
    expect([await status(epic), await status(a)]).toEqual(["ready", "ready"]);
    w().script({ worker: writes({ a: "1" }) });
    expect((await w().app.driver.run(epic.id)).outcome).toBe("done");
  });

  test("an unmet epic criterion hands the epic back", async () => {
    const epic = await epicWith({ criteria: [judged("c1")] });
    await w().item({ title: "Story A", parent: epic.id });
    w().script({ worker: writes({ a: "1" }), validator: judge("unmet") });
    expect((await w().app.driver.run(epic.id)).outcome).toBe("needs-you");
    const after = await w().app.store.requireItem(epic.id);
    expect(after.needsYou?.reason).toBe("criteria-unmet");
    expect(after.criteria[0]!.status).toBe("unmet");
    expect(await w().hasWorktree(epic.id)).toBe(true);
  });

  test("one story of an epic can run by itself, and the epic run picks up from there", async () => {
    const epic = await epicWith();
    const a = await w().item({ title: "Story A", parent: epic.id });
    await w().item({ title: "Story B", parent: epic.id });
    w().script({ worker: byTitle({ "Story A": writes({ a: "1" }), "Story B": writes({ b: "1" }) }) });
    expect((await w().app.driver.run(a.id)).outcome).toBe("done");
    expect(await status(epic)).toBe("ready");
    expect(await sh(w().checkout, "git show big-thing:a")).toBe("1");
    expect(await w().prs()).toEqual([]);
    expect((await w().app.driver.run(epic.id)).outcome).toBe("done");
    expect(await w().files("big-thing")).toEqual(expect.arrayContaining(["a", "b"]));
  });

  test("a killed epic run is resumed, with the story it was running", async () => {
    const epic = await epicWith();
    const a = await w().item({ title: "Story A", parent: epic.id });
    const child = Bun.spawn(["bun", join(import.meta.dir, "testing-killed.ts"), w().root, epic.id, "worker", "0"], {
      env: process.env,
    });
    await child.exited;
    expect([await status(epic), await status(a)]).toEqual(["running", "running"]);
    w().script({ worker: writes({ a: "1" }) });
    expect((await w().app.driver.run(epic.id)).outcome).toBe("done");
    expect(await w().app.runlog.list()).toHaveLength(2);
  });

  test("drain runs epics and standalone stories; what depends on them waits for the merge", async () => {
    const epic = await epicWith();
    const child = await w().item({ title: "Child", parent: epic.id });
    const next = await epicWith({ title: "Next thing", dependsOn: [epic.id] });
    await w().item({ title: "Next child", parent: next.id });
    const alone = await w().item({ title: "Alone" });
    w().script({ worker: async (request) => writes({ [/## (\w+)/.exec(request.prompt)![1]!]: "1" })(request) });
    const outcomes = async () => (await w().app.driver.drain(PROJECT)).map((s) => [s.itemId, s.outcome]).sort();
    expect(await outcomes()).toEqual([[epic.id, "done"], [alone.id, "done"]].sort());
    expect(await status(child)).toBe("done");
    expect(await status(next)).toBe("ready");
    await markMerged(w().app, epic.id);
    expect(await outcomes()).toEqual([[next.id, "done"]]);
  });

  test("sent back from review: one worker round on the owner's notes, same pull request", async () => {
    const epic = await epicWith({ criteria: [judged("c1")] });
    await w().item({ title: "Story A", parent: epic.id });
    w().script({ worker: writes({ a: "1" }), validator: judge() });
    const first = await w().app.driver.run(epic.id);
    await w().app.store.addNote(epic.id, "user", "also add z");
    await w().app.store.updateItem(epic.id, { status: "ready" });
    const fake = w().script({ worker: [writes({ z: "1" })], validator: [judge()] });
    expect(await w().app.driver.run(epic.id)).toMatchObject({ outcome: "done", prUrl: first.prUrl });
    expect(fake.calls[0]!.prompt).toContain("also add z");
    expect(await w().files("big-thing")).toEqual(expect.arrayContaining(["a", "z"]));
    expect(await w().prs()).toHaveLength(1);
    expect((await w().app.store.requireItem(epic.id)).needsYou?.reason).toBe("review");
  });
});
