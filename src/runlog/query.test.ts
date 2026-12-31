import { beforeEach, describe, expect, test } from "bun:test";
import {
  checkEvent,
  config,
  invocationEvent,
  logEvent,
  statusEvent,
  useStore,
  verdictEvent,
} from "./fixtures.ts";

const ctx = useStore();
let id: string;

beforeEach(async () => {
  const run = await ctx.log.start({ kind: "run", project: "alpha", itemId: "item1", config });
  id = run.record.id;
  for (const event of [invocationEvent, checkEvent, verdictEvent, statusEvent, logEvent("x")]) {
    await run.append(event);
  }
  await run.finish("done");
  await ctx.log.appendOutcome(id, { at: "t", kind: "pr-merged", detail: "merged" });
  await ctx.log.start({ kind: "groom", project: "beta", config });
});

describe("query", () => {
  test("runs", async () => {
    const rows = await ctx.log.query("SELECT * FROM runs WHERE project = ?", ["alpha"]);
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]!)).toEqual([
      "id", "kind", "project", "item_id", "recipe", "eval_of", "label", "started_at",
      "ended_at", "outcome", "base_sha", "head_sha", "branch", "pr_url", "config_json",
    ]);
    expect(rows[0]).toMatchObject({ id, item_id: "item1", recipe: null, outcome: "done" });
    expect(JSON.parse(rows[0]!.config_json as string)).toEqual(config);
    expect(await ctx.log.query("SELECT count(*) AS n FROM runs")).toEqual([{ n: 2 }]);
  });

  test("invocations", async () => {
    expect(await ctx.log.query("SELECT * FROM invocations")).toEqual([
      {
        id: "1-worker", run_id: id, seq: 1, role: "worker", attempt: 1, backend: "fake",
        model: "m1", effort: "low", prompt_template: "worker", prompt_hash: "abc123", ok: 0,
        error_kind: "timeout", input_tokens: 10, output_tokens: 20, cost_usd: 0.5,
        duration_ms: 1000, files: 2, insertions: 30, deletions: 4,
        started_at: "2026-01-02T03:04:05.000Z",
      },
    ]);
  });

  test("checks, verdicts, statuses, outcomes", async () => {
    expect(await ctx.log.query("SELECT run_id, seq, name, command, exit_code, duration_ms FROM checks")).toEqual([
      { run_id: id, seq: 2, name: "test", command: "bun test", exit_code: 1, duration_ms: 50 },
    ]);
    expect(
      await ctx.log.query("SELECT seq, item_id, criterion_id, status, evidence, by FROM verdicts"),
    ).toEqual([
      { seq: 3, item_id: "item1", criterion_id: "c1", status: "unmet", evidence: "missing", by: "validator" },
    ]);
    expect(await ctx.log.query("SELECT seq, item_id, from_status, to_status, detail FROM statuses")).toEqual([
      { seq: 4, item_id: "item1", from_status: "ready", to_status: "running", detail: null },
    ]);
    expect(await ctx.log.query("SELECT run_id, seq, kind, detail, at FROM outcomes")).toEqual([
      { run_id: id, seq: 6, kind: "pr-merged", detail: "merged", at: "t" },
    ]);
  });

  test("join with WITH, comments, and semicolons inside strings", async () => {
    const rows = await ctx.log.query(`
      -- failing checks; per run
      /* block ; comment */
      WITH failed AS (SELECT run_id, name FROM checks WHERE exit_code != 0)
      SELECT r.project, f.name, i.role, ';' AS "a;b"
      FROM runs r JOIN failed f ON f.run_id = r.id JOIN invocations i ON i.run_id = r.id; -- done
    `);
    expect(rows).toEqual([{ project: "alpha", name: "test", role: "worker", "a;b": ";" }]);
  });

  test.each([
    "DELETE FROM runs",
    "  -- SELECT\n DROP TABLE runs",
    "/* select */ PRAGMA table_info(runs)",
    "ATTACH 'x.db' AS x",
    "SELECTX 1",
    "",
    "SELECT 1; DELETE FROM runs",
    "SELECT 'a'; SELECT 2",
    "WITH x AS (SELECT 1) DELETE FROM runs",
    "SELECT * FROM missing",
  ])("rejects %p", async (sql) => {
    await expect(ctx.log.query(sql)).rejects.toMatchObject({ name: "LoomError", code: "invalid" });
  });
});
