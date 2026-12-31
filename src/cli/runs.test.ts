import { beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../config/index.ts";
import { addProject, useCli } from "./testing.ts";

const cli = useCli();
let runId = "";

beforeEach(async () => {
  await addProject(cli.app);
  const run = await cli.app.runlog.start({ kind: "run", project: "demo", itemId: "aaaaaa", recipe: "default", config: DEFAULT_CONFIG });
  runId = run.record.id;
  const transcript = run.openTranscript("1-worker");
  transcript.write({ hello: "world" });
  await transcript.close();
  await run.append({ type: "check", at: "2026-01-01T00:00:00.000Z", name: "test", command: "bun test", exitCode: 0, durationMs: 20, outputTail: "" });
  await run.append({ type: "status", at: "2026-01-01T00:00:01.000Z", itemId: "aaaaaa", from: "running", to: "done" });
  await run.finish("done");
});

describe("runs", () => {
  test("lists with filters", async () => {
    expect(await cli.ok(["runs"])).toContain(runId);
    expect(JSON.parse(await cli.ok(["runs", "--json", "--limit", "1"]))).toMatchObject([{ id: runId, outcome: "done" }]);
    expect(await cli.ok(["runs", "--item", "zzzzzz"])).toBe("no runs\n");
    expect(JSON.parse(await cli.ok(["runs", "--project", "demo", "--json"]))).toHaveLength(1);
  });

  test("shows a record, timeline and transcript", async () => {
    const out = await cli.ok(["runs", "show", runId]);
    expect(out).toContain("check test passed");
    expect(out).toContain("aaaaaa: running → done");
    const json = JSON.parse(await cli.ok(["runs", "show", runId, "--json"]));
    expect(json.record.id).toBe(runId);
    expect(json.events).toHaveLength(2);
    expect(await cli.ok(["runs", "show", runId, "--transcript", "1-worker"])).toBe('{"hello":"world"}\n');
    expect((await cli.run(["runs", "show", runId, "--transcript", "9-worker"])).code).toBe(2);
    expect((await cli.run(["runs", "show", "nope"])).code).toBe(2);
  });

  test("runs read-only SQL", async () => {
    const sql = "select name, exit_code from checks";
    expect(await cli.ok(["runs", "sql", sql])).toBe("name  exit_code\ntest  0\n");
    expect(JSON.parse(await cli.ok(["runs", "sql", sql, "--json"]))).toEqual([{ name: "test", exit_code: 0 }]);
    expect(await cli.ok(["runs", "sql", "select * from outcomes"])).toBe("(no rows)\n");
    expect((await cli.run(["runs", "sql", "delete from runs"])).code).toBe(5);
  });
});
