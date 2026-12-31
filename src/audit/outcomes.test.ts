import { describe, expect, test } from "bun:test";
import type { App, OutcomeRecord } from "../core/types.ts";
import { collectOutcomes, type GhRunner, type MarkMerged } from "./index.ts";
import { addRun, useApp } from "./testing.ts";

const URL_1 = "https://github.com/acme/demo/pull/1";

function stubGh(view: object, inline: object[] = []) {
  const calls: string[][] = [];
  const gh: GhRunner = async (args) => {
    calls.push(args);
    return { code: 0, stdout: JSON.stringify(args[0] === "api" ? [inline] : view), stderr: "" };
  };
  return { gh, calls };
}

async function outcomes(app: App, runId: string): Promise<OutcomeRecord[]> {
  return (await app.runlog.get(runId))!.events.filter((e) => e.type === "outcome");
}

const commit = (oid: string, authoredDate = "2000-01-01T00:00:00Z") => ({
  oid,
  messageHeadline: `message ${oid}`,
  authoredDate,
  committedDate: authoredDate,
  authors: [{ login: "owner" }],
});

describe("collectOutcomes", () => {
  const app = useApp();

  test("records a merge once", async () => {
    const run = await addRun(app(), { prUrl: URL_1, headSha: "aaa" });
    const { gh, calls } = stubGh({ state: "MERGED", mergedAt: "2026-02-01T00:00:00Z", commits: [commit("aaa")] });

    expect(await collectOutcomes(app(), undefined, { gh })).toEqual([{ runId: run.record.id, added: 1 }]);
    expect(await collectOutcomes(app(), undefined, { gh })).toEqual([{ runId: run.record.id, added: 0 }]);

    const [outcome, ...rest] = await outcomes(app(), run.record.id);
    expect(rest).toEqual([]);
    expect(outcome).toMatchObject({ kind: "pr-merged", at: "2026-02-01T00:00:00Z" });
    expect(calls[0]).toEqual(["pr", "view", URL_1, "--json", "state,mergedAt,closedAt,reviews,comments,commits"]);
  });

  test("records a close without merge", async () => {
    const run = await addRun(app(), { prUrl: URL_1 });
    const { gh } = stubGh({ state: "CLOSED", closedAt: "2026-02-01T00:00:00Z" });
    await collectOutcomes(app(), "demo", { gh });
    expect((await outcomes(app(), run.record.id)).map((o) => o.kind)).toEqual(["pr-closed"]);
  });

  test("records human reviews and comments, not bots", async () => {
    const run = await addRun(app(), { prUrl: URL_1 });
    const { gh } = stubGh(
      {
        state: "OPEN",
        reviews: [
          { id: "R1", author: { login: "owner" }, state: "CHANGES_REQUESTED", body: "no\n\nredo" },
          { id: "R2", author: { login: "owner" }, state: "COMMENTED", body: "" },
          { id: "R3", author: { login: "coderabbitai" }, state: "COMMENTED", body: "nit" },
        ],
        comments: [
          { id: "C1", author: { login: "owner" }, body: "please fix" },
          { id: "C2", author: { login: "ci[bot]" }, body: "green" },
        ],
      },
      [
        { id: 7, user: { login: "owner", type: "User" }, path: "a.ts", body: "wrong" },
        { id: 8, user: { login: "helper", type: "Bot" }, body: "beep" },
      ],
    );
    await collectOutcomes(app(), undefined, { gh });
    await collectOutcomes(app(), undefined, { gh });
    expect((await outcomes(app(), run.record.id)).map((o) => o.detail)).toEqual([
      "review:R1 owner CHANGES_REQUESTED: no redo",
      "comment:C1 owner: please fix",
      "inline:7 owner on a.ts: wrong",
    ]);
  });

  test("records commits after the run's head, then only new ones", async () => {
    const run = await addRun(app(), { prUrl: URL_1, headSha: "bbb" });
    const first = stubGh({ state: "OPEN", commits: [commit("aaa"), commit("bbb"), commit("ccc")] });
    await collectOutcomes(app(), undefined, { gh: first.gh });
    const second = stubGh({ state: "OPEN", commits: [commit("bbb"), commit("ccc"), commit("ddd")] });
    expect((await collectOutcomes(app(), undefined, { gh: second.gh }))[0]!.added).toBe(1);
    expect((await outcomes(app(), run.record.id)).map((o) => o.detail)).toEqual([
      "commit:ccc owner: message ccc",
      "commit:ddd owner: message ddd",
    ]);
  });

  test("after a rebase, only commits authored after the run count", async () => {
    const run = await addRun(app(), { prUrl: URL_1, headSha: "gone" });
    const { gh } = stubGh({ state: "OPEN", commits: [commit("old"), commit("new", "2999-01-01T00:00:00Z")] });
    await collectOutcomes(app(), undefined, { gh });
    expect((await outcomes(app(), run.record.id)).map((o) => o.detail)).toEqual(["commit:new owner: message new"]);
  });

  test("runs sharing a PR record on the latest only", async () => {
    const early = await addRun(app(), { prUrl: URL_1, headSha: "aaa" });
    await Bun.sleep(5);
    const late = await addRun(app(), { prUrl: URL_1, headSha: "bbb" });
    const { gh } = stubGh({ state: "OPEN", commits: [commit("aaa"), commit("bbb")] });
    expect(await collectOutcomes(app(), undefined, { gh })).toEqual([{ runId: late.record.id, added: 0 }]);
    expect(await outcomes(app(), early.record.id)).toEqual([]);
  });

  test("ignores runs without a PR, unfinished runs and evals", async () => {
    await addRun(app());
    await addRun(app(), { prUrl: URL_1, outcome: "running" });
    await addRun(app(), { prUrl: "https://github.com/acme/demo/pull/2", kind: "eval" });
    const { gh, calls } = stubGh({ state: "MERGED" });
    expect(await collectOutcomes(app(), undefined, { gh })).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("skips a PR that no longer exists", async () => {
    const run = await addRun(app(), { prUrl: URL_1 });
    const gh: GhRunner = async () => ({ code: 1, stdout: "", stderr: "Could not resolve to a PullRequest" });
    expect(await collectOutcomes(app(), undefined, { gh })).toEqual([{ runId: run.record.id, added: 0 }]);
  });

  async function inReview(status: "needs-you" | "ready" = "needs-you") {
    const item = await app().store.createItem({ project: "demo", type: "story", title: "S" });
    await app().store.updateItem(item.id, {
      status,
      prUrl: URL_1,
      ...(status === "needs-you" && { needsYou: { reason: "review", detail: "open" } }),
    });
    await addRun(app(), { prUrl: URL_1, itemId: item.id });
    return item.id;
  }

  function stubMark() {
    const marked: string[] = [];
    const markMerged: MarkMerged = async (deps, itemId) => {
      marked.push(itemId);
      return deps.store.updateItem(itemId, { status: "done" });
    };
    return { markMerged, marked };
  }

  test("marks an item in review done once its PR is merged", async () => {
    const id = await inReview();
    const { gh } = stubGh({ state: "MERGED" });
    const { markMerged, marked } = stubMark();
    expect((await collectOutcomes(app(), undefined, { gh, markMerged }))[0]).toMatchObject({ added: 1, markedDone: id });
    expect((await collectOutcomes(app(), undefined, { gh, markMerged }))[0]!.markedDone).toBeUndefined();
    expect(marked).toEqual([id]);
  });

  test("marks done when the merge was recorded on an earlier pass", async () => {
    const id = await inReview();
    const { gh } = stubGh({ state: "MERGED" });
    const failing: MarkMerged = () => Promise.reject(new Error("interrupted"));
    await expect(collectOutcomes(app(), undefined, { gh, markMerged: failing })).rejects.toThrow("interrupted");
    const { markMerged } = stubMark();
    expect((await collectOutcomes(app(), undefined, { gh, markMerged }))[0]).toMatchObject({ added: 0, markedDone: id });
  });

  test("leaves an item that is not in review alone", async () => {
    await inReview("ready");
    const { markMerged, marked } = stubMark();
    await collectOutcomes(app(), undefined, { gh: stubGh({ state: "MERGED" }).gh, markMerged });
    expect(marked).toEqual([]);
  });

  test("notes an unmerged close once and keeps the status", async () => {
    const id = await inReview();
    const { gh } = stubGh({ state: "CLOSED" });
    const { markMerged, marked } = stubMark();
    await collectOutcomes(app(), undefined, { gh, markMerged });
    await collectOutcomes(app(), undefined, { gh, markMerged });
    const item = await app().store.requireItem(id);
    expect(item.status).toBe("needs-you");
    expect(item.notes.map((n) => n.text)).toEqual([`Pull request closed without merging: ${URL_1}`]);
    expect(marked).toEqual([]);
  });

  test.each([
    ["missing", async () => ({ code: 127, stdout: "", stderr: "not found" }), /could not run gh/],
    ["throwing", () => Promise.reject(new Error("ENOENT")), /could not run gh/],
    ["signed out", async () => ({ code: 4, stdout: "", stderr: "run gh auth login" }), /not authenticated/],
  ] as [string, GhRunner, RegExp][])("a %s gh is a backend error", async (_name, gh, expected) => {
    await addRun(app(), { prUrl: URL_1 });
    const error = await collectOutcomes(app(), undefined, { gh }).catch((e) => e);
    expect(error.code).toBe("backend");
    expect(error.message).toMatch(expected);
  });
});
