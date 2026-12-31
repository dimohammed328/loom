import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { AgentRequest, DriverEvent, InvocationRecord, RunEvent } from "../core/types.ts";
import { markMerged } from "./index.ts";
import { command, judge, judged, PROJECT, report, sh, useWorld, writes } from "./testing.ts";

const w = useWorld();
const of = <T extends RunEvent["type"]>(events: RunEvent[], type: T) =>
  events.filter((e): e is Extract<RunEvent, { type: T }> => e.type === type);
const usageLimit = { error: { kind: "usage-limit" as const, message: "limit reached" } };

describe("default recipe", () => {
  test("happy path: checked, judged, published, recorded", async () => {
    await w().checks([{ name: "lint", command: "test -f a.txt" }]);
    await w().app.store.writeContext(PROJECT, "use tabs");
    const item = await w().item({
      title: "Add a file",
      body: "Body text.",
      criteria: [command("c1", "grep -q hi a.txt"), judged("c2")],
      tasks: [{ title: "write it", instructions: "with care" }],
    });
    const fake = w().script({ worker: writes({ "a.txt": "hi" }), validator: judge() });
    const seen: DriverEvent[] = [];
    const summary = await w().app.driver.run(item.id, { onEvent: (event) => seen.push(event) });

    expect(summary).toMatchObject({ outcome: "done", branch: "add-a-file", prUrl: "https://github.com/acme/demo/pull/0" });
    const after = await w().app.store.requireItem(item.id);
    expect(after).toMatchObject({ status: "needs-you", branch: "add-a-file", prUrl: summary.prUrl });
    expect(after.needsYou).toMatchObject({ reason: "review", runId: summary.runId });
    expect(after.needsYou!.detail).toContain(summary.prUrl!);
    expect(after.criteria.map((c) => c.status)).toEqual(["met", "met"]);
    expect(after.criteria[1]!.evidence).toBe("looked: met");
    expect(after.notes[0]).toMatchObject({ author: "worker:claude/claude-sonnet-5-6", text: "did it" });
    expect(await w().hasWorktree(item.id)).toBe(false);
    expect(await w().files("add-a-file")).toContain("a.txt");

    const [pr, ...others] = await w().prs();
    expect(others).toEqual([]);
    expect(pr).toMatchObject({ "--title": "Add a file", "--base": "main", "--head": "add-a-file" });
    expect(pr!["--body"]).toContain("## Acceptance criteria\n\n- [x] command c1\n- [x] behaviour c2");

    const events = await w().events(summary.runId);
    expect(of(events, "status").map((e) => `${e.from}>${e.to}`)).toEqual(["ready>running", "running>needs-you"]);
    expect(of(events, "check").map((e) => [e.name, e.exitCode])).toEqual([["lint", 0], ["criterion:c1", 0]]);
    expect(of(events, "verdict").map((e) => [e.criterionId, e.status, e.by])).toEqual([
      ["c1", "met", "check"],
      ["c2", "met", "validator"],
    ]);
    const [worker, validator] = of(events, "invocation");
    expect(worker).toMatchObject({ id: "1-worker", attempt: 1, ok: true, diffStat: { files: 1, insertions: 1, deletions: 0 } });
    expect(worker!.shaAfter).not.toBe(worker!.shaBefore);
    expect(validator!.id).toBe("2-validator");
    expect(await w().app.runlog.readTranscript(summary.runId, "1-worker")).toContain("fake.start");
    const { record } = (await w().app.runlog.get(summary.runId))!;
    expect(record).toMatchObject({ outcome: "done", recipe: "default", prUrl: summary.prUrl });
    expect(record.headSha).toBe(await sh(w().origin, "git rev-parse add-a-file"));

    expect(fake.calls.map((c) => c.access)).toEqual(["write", "write"]);
    for (const text of ["use tabs", "1. write it\n   with care", "- lint: `test -f a.txt`"]) {
      expect(fake.calls[0]!.prompt).toContain(text);
    }
    expect(seen[0]!.type).toBe("run-started");
    expect(seen.at(-1)).toMatchObject({ type: "run-finished", outcome: "done" });
    expect(seen.some((e) => e.type === "agent-event" && e.role === "worker")).toBe(true);
    expect(seen.filter((e) => e.type === "run-event")).toHaveLength(events.length);
  });

  test("a failing check gets a fix round in the same session, without the validator", async () => {
    await w().checks([{ name: "unit", command: "cat a.txt; grep -q good a.txt" }]);
    const item = await w().item({ title: "Fix me", criteria: [judged("c1")] });
    const fake = w().script({ worker: [writes({ "a.txt": "bad" }), writes({ "a.txt": "good" })], validator: [judge()] });
    expect((await w().app.driver.run(item.id)).outcome).toBe("done");
    const [first, second] = fake.callsFor("worker");
    expect(first!.resumeSession).toBeUndefined();
    expect(second!.resumeSession).toBe("fake-worker-0");
    expect(second!.prompt).toContain('Check "unit" failed.');
    expect(second!.prompt).toContain("  bad");
  });

  test("an unmet judged criterion gets a fix round with evidence and notes", async () => {
    const item = await w().item({ title: "Judge me", criteria: [judged("c1"), judged("c2")] });
    const fake = w().script({
      worker: [writes({ a: "1" }), writes({ a: "2" })],
      validator: [{ output: { verdicts: [{ id: "c1", status: "met", evidence: "e" }], summary: "", fixNotes: "do c2" } }, judge()],
    });
    expect((await w().app.driver.run(item.id)).outcome).toBe("done");
    const prompt = fake.callsFor("worker")[1]!.prompt;
    expect(prompt).toContain("Criterion c2 is not met: behaviour c2");
    expect(prompt).toContain("do c2");
    expect(prompt).toContain("- c1 [met]");
  });

  test("a failing command criterion skips the validator; only checks failing → checks-failing", async () => {
    await w().configure({ run: { maxFixRounds: 0 } });
    const item = await w().item({ title: "Command", criteria: [command("c1", "echo nope; exit 3"), judged("c2")] });
    const fake = w().script({ worker: writes({ a: "1" }) });
    const summary = await w().app.driver.run(item.id);
    expect(summary.outcome).toBe("needs-you");
    expect(fake.callsFor("validator")).toEqual([]);
    const after = await w().app.store.requireItem(item.id);
    expect(after.needsYou).toMatchObject({ reason: "checks-failing", runId: summary.runId });
    expect(after.criteria.map((c) => c.status)).toEqual(["unmet", "open"]);
    expect(after.criteria[0]!.evidence).toContain("nope");
  });

  test("budget spent → needs-you with the worktree kept; a retry continues on the branch", async () => {
    await w().configure({ run: { maxFixRounds: 1 } });
    const item = await w().item({ title: "Hard one", criteria: [judged("c1")] });
    const { store, driver } = w().app;
    w().script({ worker: [writes({ a: "1" }), writes({ a: "2" })], validator: judge("unmet", "not yet") });
    expect((await driver.run(item.id)).outcome).toBe("needs-you");
    const stopped = await store.requireItem(item.id);
    expect(stopped).toMatchObject({ status: "needs-you", needsYou: { reason: "budget-exhausted" }, branch: "hard-one" });
    expect(await w().hasWorktree(item.id)).toBe(true);
    expect(await w().prs()).toEqual([]);
    await expect(driver.run(item.id)).rejects.toMatchObject({ code: "invalid" });

    await store.addNote(item.id, "user", "try the other way");
    await store.updateItem(item.id, { status: "ready" });
    const fake = w().script({ worker: [writes({ b: "3" })], validator: judge() });
    expect(await driver.run(item.id)).toMatchObject({ outcome: "done", branch: "hard-one" });
    const [call] = fake.callsFor("worker");
    expect(call!.resumeSession).toBe("fake-worker-0");
    for (const text of ["not yet", "try the other way", "after 2 worker rounds"]) expect(call!.prompt).toContain(text);
    expect(await w().files("hard-one")).toEqual(expect.arrayContaining(["a", "b"]));
  });

  test("uncommitted work is committed under the title, respecting .gitignore; check artifacts are not", async () => {
    await w().checks([{ name: "build", command: "echo out > built.txt" }]);
    const item = await w().item({ title: "Leave it dirty", criteria: [judged("c1")] });
    w().script({
      worker: async ({ cwd }) => {
        await Bun.write(join(cwd, "new/a.txt"), "x");
        await Bun.write(join(cwd, "shared.txt"), "edited\n");
        await Bun.write(join(cwd, "ignored/cache"), "x");
        return report();
      },
      validator: judge(),
    });
    expect((await w().app.driver.run(item.id)).outcome).toBe("done");
    expect(await sh(w().origin, "git log --format='%s|%an' main..leave-it-dirty")).toBe("Leave it dirty|Ada");
    expect(await w().files("leave-it-dirty")).toEqual([".gitignore", "README.md", "new/a.txt", "shared.txt"]);
    expect(await sh(w().origin, "git show leave-it-dirty:shared.txt")).toBe("edited");
  });

  test("a worker that commits nothing gets another round", async () => {
    const item = await w().item({ title: "Lazy" });
    const fake = w().script({ worker: [report(), writes({ a: "1" })] });
    expect((await w().app.driver.run(item.id)).outcome).toBe("done");
    expect(fake.callsFor("worker")[1]!.prompt).toContain("Nothing was committed");
  });

  test("a commit hook's refusal becomes fix notes", async () => {
    const hook = join(w().checkout, ".git/hooks/pre-commit");
    await sh(w().checkout, `printf '#!/bin/sh\\ntest ! -f bad || { echo no bad files; exit 1; }\\n' > '${hook}' && chmod +x '${hook}'`);
    const item = await w().item({ title: "Hooked" });
    const fake = w().script({
      worker: [
        async ({ cwd }) => (await Bun.write(join(cwd, "bad"), "x"), report()),
        async ({ cwd }) => (await sh(cwd, "rm bad && echo fine > good"), report()),
      ],
    });
    expect((await w().app.driver.run(item.id)).outcome).toBe("done");
    expect(fake.callsFor("worker")[1]!.prompt).toContain("no bad files");
  });

  test("a validator that edits or commits is undone and logged", async () => {
    const item = await w().item({ title: "Meddled", criteria: [judged("c1")] });
    w().script({
      worker: writes({ a: "1" }),
      validator: async (request) => {
        await writes({ sneaky: "x" })(request);
        await Bun.write(join(request.cwd, "a"), "changed");
        return judge()(request);
      },
    });
    const summary = await w().app.driver.run(item.id);
    expect(summary.outcome).toBe("done");
    expect(await w().files("meddled")).not.toContain("sneaky");
    expect(await sh(w().origin, "git show meddled:a")).toBe("1");
    const logs = of(await w().events(summary.runId), "log").map((e) => e.message);
    expect(logs.some((m) => m.includes("validator modified the checkout"))).toBe(true);
  });

  test("a check that hangs is stopped by its timeout", async () => {
    await w().checks([{ name: "slow", command: "echo begun; sleep 60", timeoutSeconds: 1 }]);
    await w().configure({ run: { maxFixRounds: 0 } });
    const item = await w().item({ title: "Slow" });
    w().script({ worker: writes({ a: "1" }) });
    const summary = await w().app.driver.run(item.id);
    expect(of(await w().events(summary.runId), "check")[0]).toMatchObject({ exitCode: 124 });
  });
});

describe("agent failures", () => {
  test("usage limit: needs-you, nothing discarded, drain starts nothing else", async () => {
    const first = await w().item({ title: "One" });
    const second = await w().item({ title: "Two" });
    const fake = w().script({
      worker: async (request) => (await writes({ a: "1" })(request), usageLimit),
    });
    const summaries = await w().app.driver.drain(PROJECT);
    expect(summaries.map((s) => [s.itemId, s.outcome])).toEqual([[first.id, "needs-you"]]);
    expect(fake.calls).toHaveLength(1);
    expect((await w().app.store.requireItem(first.id)).needsYou?.reason).toBe("usage-limit");
    expect((await w().app.store.requireItem(second.id)).status).toBe("ready");
    expect(await sh(w().worktree(first.id), "git log --oneline main..HEAD | wc -l")).toBe("1");
  });

  test("one retry, then needs-you / agent-error; both calls are recorded", async () => {
    const item = await w().item({ title: "Broken" });
    w().script({ worker: { error: { kind: "failed", message: "boom" } } });
    const summary = await w().app.driver.run(item.id);
    expect(summary.outcome).toBe("needs-you");
    expect((await w().app.store.requireItem(item.id)).needsYou).toMatchObject({ reason: "agent-error" });
    const calls = of(await w().events(summary.runId), "invocation") as InvocationRecord[];
    expect(calls.map((c) => [c.id, c.attempt, c.ok])).toEqual([["1-worker", 1, false], ["2-worker", 2, false]]);
  });

  test("a backend that throws counts as one failure", async () => {
    const item = await w().item({ title: "Throws once" });
    w().script({
      worker: [() => Promise.reject(new Error("crash")), writes({ a: "1" })],
    });
    expect((await w().app.driver.run(item.id)).outcome).toBe("done");
  });

  test("abort: item back to ready, worktree kept, and the next run continues", async () => {
    const item = await w().item({ title: "Stop me", criteria: [judged("c1")] });
    const controller = new AbortController();
    w().script({
      worker: writes({ a: "1" }),
      validator: async () => {
        controller.abort();
        await Bun.sleep(5_000);
        return {};
      },
    });
    const summary = await w().app.driver.run(item.id, { signal: controller.signal });
    expect(summary.outcome).toBe("aborted");
    expect((await w().app.store.requireItem(item.id)).status).toBe("ready");
    expect(await w().hasWorktree(item.id)).toBe(true);

    const fake = w().script({ validator: judge() });
    expect((await w().app.driver.run(item.id)).outcome).toBe("done");
    expect(fake.calls.map((c) => c.role)).toEqual(["validator"]);
  });

  test("abort stops a running check", async () => {
    await w().checks([{ name: "slow", command: "echo x > artifact; sleep 60" }]);
    const item = await w().item({ title: "Stop check" });
    w().script({ worker: writes({ a: "1" }) });
    const controller = new AbortController();
    const running = w().app.driver.run(item.id, {
      signal: controller.signal,
      onEvent: (e) => e.type === "run-event" && e.event.type === "invocation" && setTimeout(() => controller.abort(), 300),
    });
    expect((await running).outcome).toBe("aborted");
    expect(await sh(w().worktree(item.id), "git status --porcelain")).toBe("");
  });
});

describe("other recipes", () => {
  test("quick: checks only, judged criteria stay open", async () => {
    const item = await w().item({ title: "Quick", criteria: [command("c1", "true"), judged("c2")] });
    w().script({ worker: writes({ a: "1" }) });
    expect((await w().app.driver.run(item.id, { overrides: { run: { recipe: "quick" } } })).outcome).toBe("done");
    expect((await w().app.store.requireItem(item.id)).criteria.map((c) => c.status)).toEqual(["met", "open"]);
    expect((await w().prs())[0]!["--body"]).toContain("- [ ] behaviour c2");
  });

  const best = { run: { recipe: "best-of-n", bestOf: 3 } };
  const byDirectory = (acts: Record<string, (r: AgentRequest) => Promise<object>>) => (request: AgentRequest) =>
    acts[/-(\d)$/.exec(request.cwd)?.[1] ?? "main"]!(request);

  test("best-of-n: the green candidate the validator likes best is published", async () => {
    await w().checks([{ name: "ok", command: "! grep -q bad a" }]);
    const item = await w().item({ title: "Race", criteria: [judged("c1"), judged("c2")] });
    const fake = w().script({
      worker: byDirectory({ 1: writes({ a: "bad" }), 2: writes({ a: "half" }), 3: writes({ a: "full\nlong" }) }),
      validator: async (request) => {
        const full = (await Bun.file(join(request.cwd, "a")).text()).startsWith("full");
        return {
          output: {
            verdicts: ["c1", "c2"].map((id) => ({ id, status: full || id === "c1" ? "met" : "unmet", evidence: "" })),
            summary: "",
            fixNotes: "",
          },
        };
      },
    });
    const summary = await w().app.driver.run(item.id, { overrides: best });
    expect(summary).toMatchObject({ outcome: "done", branch: "race" });
    expect(fake.callsFor("worker")).toHaveLength(3);
    expect(fake.callsFor("validator")).toHaveLength(2);
    expect(await sh(w().origin, "git show race:a")).toContain("full");
    expect(await sh(w().checkout, "git branch --format='%(refname:short)'")).toBe("elsewhere\nmain\nrace");
    expect(await sh(w().checkout, "git worktree list | wc -l")).toBe("1");
    const events = await w().events(summary.runId);
    expect(of(events, "check").at(-1)).toMatchObject({ name: "ok", exitCode: 0 });
    expect(new Set(of(events, "invocation").map((e) => e.id)).size).toBe(5);
  });

  test("best-of-n: when none passes, the best one gets fix rounds on the item's branch", async () => {
    await w().checks([{ name: "ok", command: "! grep -q bad a" }]);
    const item = await w().item({ title: "Race two" });
    const fake = w().script({
      worker: byDirectory({
        1: async () => ({ error: { kind: "failed", message: "x" } }),
        2: writes({ a: "bad", b: "2" }),
        3: async () => report(),
        main: writes({ a: "fine" }),
      }),
    });
    expect((await w().app.driver.run(item.id, { overrides: best })).outcome).toBe("done");
    expect(fake.calls.at(-1)).toMatchObject({ cwd: w().worktree(item.id), resumeSession: undefined });
    expect(fake.calls.at(-1)!.prompt).toContain('Check "ok" failed.');
    expect(await w().files("race-two")).toContain("b");
  });
});

describe("publishing", () => {
  test("gh failing waits for the user, and a retry only opens the pull request", async () => {
    await w().breakGh();
    const item = await w().item({ title: "No gh" });
    w().script({ worker: writes({ a: "1" }) });
    expect((await w().app.driver.run(item.id)).outcome).toBe("needs-you");
    expect(await w().files("no-gh")).toContain("a");
    expect((await w().app.store.requireItem(item.id)).needsYou).toMatchObject({ reason: "publish-failed" });
    await w().fixGh();
    await w().app.store.updateItem(item.id, { status: "ready" });
    const fake = w().script({});
    expect((await w().app.driver.run(item.id)).prUrl).toContain("/pull/");
    expect(fake.calls).toEqual([]);
  });

  test("the tool's name in a title is kept", async () => {
    const item = await w().item({ title: "Fix loom CLI help" });
    w().script({ worker: async ({ cwd }) => (await Bun.write(join(cwd, "a"), "1"), report()) });
    expect((await w().app.driver.run(item.id)).branch).toBe("fix-loom-cli-help");
    expect((await w().prs())[0]).toMatchObject({ "--title": "Fix loom CLI help", "--head": "fix-loom-cli-help" });
    expect(await sh(w().origin, "git log -1 --format=%s fix-loom-cli-help")).toBe("Fix loom CLI help");
  });

  test("a rejected push waits for the user, and a retry only publishes", async () => {
    const hook = join(w().origin, "hooks/pre-receive");
    await sh(w().dir, `printf '#!/bin/sh\\necho closed; exit 1\\n' > '${hook}' && chmod +x '${hook}'`);
    const item = await w().item({ title: "Pushed back" });
    w().script({ worker: writes({ a: "1" }) });
    expect((await w().app.driver.run(item.id)).outcome).toBe("needs-you");
    expect((await w().app.store.requireItem(item.id)).needsYou).toMatchObject({ reason: "publish-failed" });
    await sh(w().dir, `rm '${hook}'`);
    await w().app.store.updateItem(item.id, { status: "ready" });
    const fake = w().script({});
    expect((await w().app.driver.run(item.id)).outcome).toBe("done");
    expect(fake.calls).toEqual([]);
  });

  test("finalize none and draft PRs; taken branch names get a suffix", async () => {
    await sh(w().checkout, "git push -q origin main:refs/heads/same-name");
    const item = await w().item({ title: "Same name" });
    w().script({ worker: writes({ a: "1" }) });
    expect((await w().app.driver.run(item.id, { overrides: { git: { draftPr: true } } })).branch).toBe("same-name-2");
    expect((await w().prs())[0]!["--draft"]).toBe("true");

    const local = await w().item({ title: "Local only" });
    expect((await w().app.driver.run(local.id, { overrides: { git: { finalize: "none" } } })).outcome).toBe("done");
    expect((await w().app.store.requireItem(local.id)).status).toBe("done");
    expect(await sh(w().origin, "git branch --list local-only")).toBe("");
    expect(await sh(w().checkout, "git show local-only:a")).toBe("1");
  });
});

describe("review", () => {
  const branches = () => sh(w().checkout, "git branch --format='%(refname:short)'");
  const reviewed = async (title: string) => {
    const item = await w().item({ title });
    w().script({ worker: writes({ a: "1" }) });
    const summary = await w().app.driver.run(item.id);
    expect(summary.outcome).toBe("done");
    return { item, summary };
  };

  test("dependents wait until the work is merged", async () => {
    const { store, driver } = w().app;
    const { item, summary } = await reviewed("Base work");
    const next = await w().item({ title: "Next", dependsOn: [item.id] });
    expect(await store.ready()).toEqual([]);
    await expect(driver.run(next.id)).rejects.toMatchObject({ code: "invalid" });
    await expect(driver.run(item.id)).rejects.toMatchObject({ code: "invalid" });
    expect(await driver.drain(PROJECT)).toEqual([]);

    const done = await markMerged(w().app, item.id);
    expect(done).toMatchObject({ status: "done", branch: "base-work" });
    expect(done.needsYou).toBeUndefined();
    expect((await store.ready()).map((i) => i.id)).toEqual([next.id]);
    expect(await branches()).toBe("elsewhere\nmain");
    expect((await w().events(summary.runId)).at(-1)).toMatchObject({ type: "status", from: "needs-you", to: "done" });
    await expect(markMerged(w().app, item.id)).rejects.toMatchObject({ code: "conflict" });
  });

  test("only items in review can be marked merged, and unpublished commits are not deleted", async () => {
    const other = await w().item({ title: "Other" });
    await expect(markMerged(w().app, other.id)).rejects.toMatchObject({ code: "conflict" });
    const { item } = await reviewed("Kept");
    await sh(w().dir, "git -C checkout worktree add -q ../mine kept && cd mine && git commit -q --allow-empty -m mine");
    await sh(w().checkout, "git worktree remove ../mine");
    expect((await markMerged(w().app, item.id)).status).toBe("done");
    expect(await branches()).toContain("kept");
  });

  test("a retry works on the owner's notes and pushes to the same pull request", async () => {
    const { store, driver } = w().app;
    const { item, summary } = await reviewed("Reviewed");
    // Meanwhile the owner pushed a commit of their own to the pull request.
    await sh(
      w().dir,
      "git clone -q -b reviewed origin.git theirs && cd theirs && echo y > theirs && git add -A && git commit -qm Tweak && git push -q",
    );
    await store.addNote(item.id, "user", "rename it");
    await store.updateItem(item.id, { status: "ready" });
    const fake = w().script({ worker: [writes({ b: "2" })] });
    const again = await driver.run(item.id);
    expect(again).toMatchObject({ outcome: "done", branch: "reviewed", prUrl: summary.prUrl });
    expect(fake.calls[0]!.resumeSession).toBe("fake-worker-0");
    expect(fake.calls[0]!.prompt).toContain("rename it");
    expect(fake.calls[0]!.prompt).not.toContain("becomes done");
    expect(await w().prs()).toHaveLength(1);
    expect(await w().files("reviewed")).toEqual(expect.arrayContaining(["a", "b", "theirs"]));
    expect(await store.requireItem(item.id)).toMatchObject({ status: "needs-you", needsYou: { reason: "review" } });
    expect(await w().hasWorktree(item.id)).toBe(false);
  });

  test("a pushed branch without a pull request is in review too", async () => {
    await w().configure({ git: { finalize: "push" } });
    const { item } = await reviewed("Pushed only");
    expect((await w().app.store.requireItem(item.id)).needsYou).toMatchObject({ reason: "review" });
    expect(await w().prs()).toEqual([]);
  });
});

describe("refusals", () => {
  test("draft, done, blocked, unknown checkout, unknown recipe", async () => {
    const { driver, store } = w().app;
    const draft = await w().item({ title: "Draft", status: "draft" });
    const done = await w().item({ title: "Done", status: "done" });
    const blocked = await w().item({ title: "Blocked", dependsOn: [draft.id] });
    for (const item of [draft, done, blocked]) await expect(driver.run(item.id)).rejects.toMatchObject({ code: "invalid" });
    const ok = await w().item({ title: "Ok" });
    await expect(driver.run(ok.id, { overrides: { run: { recipe: "nope" } } })).rejects.toMatchObject({ code: "config" });
    await store.createProject({ name: "other", repo: "x/y", defaultBranch: "main", checks: [] });
    const other = await store.createItem({ project: "other", type: "story", title: "O", status: "ready" });
    await expect(driver.run(other.id)).rejects.toThrow("loom project add");
    expect((await store.requireItem(ok.id)).status).toBe("ready");
    expect(await w().app.runlog.list()).toEqual([]);
  });

  test("an item cannot be run twice at once", async () => {
    const item = await w().item({ title: "Once" });
    w().script({
      worker: async (request) => {
        await expect(w().app.driver.run(item.id)).rejects.toMatchObject({ code: "conflict" });
        return writes({ a: "1" })(request);
      },
    });
    expect((await w().app.driver.run(item.id)).outcome).toBe("done");
  });
});

describe("resuming a killed run", () => {
  const killed = async (id: string, role: string, call: number) => {
    const child = Bun.spawn(["bun", join(import.meta.dir, "testing-killed.ts"), w().root, id, role, String(call)], {
      env: process.env,
      stdout: "inherit",
      stderr: "inherit",
    });
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
    expect((await w().app.store.requireItem(id)).status).toBe("running");
  };

  test("killed during the validator: the finished worker round is not repeated", async () => {
    const item = await w().item({ title: "Killed", criteria: [judged("c1")] });
    await killed(item.id, "validator", 0);
    const fake = w().script({ validator: judge() });
    const summary = await w().app.driver.run(item.id);
    expect(summary.outcome).toBe("done");
    expect(fake.calls.map((c) => c.role)).toEqual(["validator"]);
    const runs = await w().app.runlog.list({ itemId: item.id });
    expect(runs.map((r) => r.id)).toEqual([summary.runId]);
    const events = await w().events(summary.runId);
    expect(of(events, "invocation").map((e) => e.role)).toEqual(["worker", "validator"]);
  });

  test("drain resumes it, but leaves an item that a live process holds", async () => {
    const item = await w().item({ title: "Orphan", criteria: [judged("c1")] });
    await killed(item.id, "validator", 0);
    const lock = join(w().worktree(`.${item.id}.lock`));
    const holder = Bun.spawn(["sleep", "30"]);
    await Bun.write(lock, String(holder.pid));
    expect(await w().app.driver.drain(PROJECT)).toEqual([]);
    holder.kill();
    await holder.exited;
    w().script({ validator: judge() });
    expect((await w().app.driver.drain(PROJECT)).map((s) => [s.itemId, s.outcome])).toEqual([[item.id, "done"]]);
    expect(await w().app.runlog.list()).toHaveLength(1);
  });

  test("killed during a fix round: resumes that round's notes and session, within the same budget", async () => {
    await w().configure({ run: { maxFixRounds: 1 } });
    const item = await w().item({ title: "Killed fixing", criteria: [judged("c1")] });
    await killed(item.id, "worker", 1);
    const fake = w().script({ worker: [writes({ fixed: "1" })], validator: judge("unmet") });
    expect((await w().app.driver.run(item.id)).outcome).toBe("needs-you");
    const [call, ...more] = fake.callsFor("worker");
    expect(more).toEqual([]);
    expect(call!.resumeSession).toBe("fake-worker-0");
    expect(call!.prompt).toContain("needs w-fixed");
  });

  test("killed during the first worker call: the new session is told about partial work", async () => {
    const item = await w().item({ title: "Killed early" });
    await killed(item.id, "worker", 0);
    const fake = w().script({ worker: [report()] });
    expect((await w().app.driver.run(item.id)).outcome).toBe("done");
    expect(fake.calls[0]!.prompt).toContain("was interrupted");
    expect(await w().files("killed-early")).toContain("partial.txt");
  });
});

describe("replay", () => {
  test("records an eval run and leaves everything else alone", async () => {
    await w().checks([{ name: "ok", command: "test -f a" }]);
    const item = await w().item({ title: "Again", criteria: [command("c1", "true"), judged("c2")] });
    w().script({ worker: writes({ a: "1" }), validator: judge() });
    const original = await w().app.driver.run(item.id);
    // Later changes to the default branch must not leak into the replay.
    await sh(w().checkout, "git checkout -q main && git commit -q --allow-empty -m later && git push -q origin main && git checkout -q elsewhere");
    const before = await w().app.store.requireItem(item.id);
    const refs = await sh(w().checkout, "git for-each-ref");

    const fake = w().script({ worker: writes({ a: "2" }), validator: judge("unmet") });
    const overrides = { run: { maxFixRounds: 0 }, roles: { worker: { model: "other" } } };
    const summary = await w().app.driver.replay(original.runId, { overrides });
    expect(summary.outcome).toBe("needs-you");
    expect(fake.callsFor("worker")[0]!.profile.model).toBe("other");
    expect(await w().app.store.requireItem(item.id)).toEqual(before);
    expect(await sh(w().checkout, "git for-each-ref")).toBe(refs);
    expect(await sh(w().checkout, "git worktree list | wc -l")).toBe("1");
    expect(await w().prs()).toHaveLength(1);

    const { record, events } = (await w().app.runlog.get(summary.runId))!;
    const first = (await w().app.runlog.get(original.runId))!.record;
    expect(record).toMatchObject({ kind: "eval", evalOf: original.runId, baseSha: first.baseSha, outcome: "needs-you" });
    expect(record.label).toBe("run.maxFixRounds=0 roles.worker.model=other");
    expect(of(events, "verdict").map((e) => e.status)).toEqual(["met", "unmet"]);
    expect(of(events, "check")).toHaveLength(2);
    expect(of(events, "status")).toEqual([]);
  });
});
