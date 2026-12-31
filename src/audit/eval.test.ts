import { describe, expect, test } from "bun:test";
import type { NewRunEvent, RunEvent, RunOptions, RunRecord } from "../core/types.ts";
import { formatEvalComparison, runEval, summarizeRun } from "./index.ts";
import { addRun, call, check, resolved, useApp, verdict } from "./testing.ts";

const record = (patch: Partial<RunRecord> = {}) =>
  ({ id: "r1", itemId: "item1", outcome: "done", config: resolved(), ...patch }) as RunRecord;
const events = (...list: NewRunEvent[]) => list.map((e, i) => ({ ...e, seq: i + 1, runId: "r1" }) as RunEvent);

describe("summarizeRun", () => {
  test("takes the last verdict and check result, and totals the calls", () => {
    const side = summarizeRun(
      record(),
      events(
        call("worker"),
        check("test", 1),
        check("lint", 0),
        verdict("c1", "unmet"),
        call("worker", { reportedModel: "worker-model-2", promptTemplate: "worker-fix" }),
        check("test", 0),
        call("validator", { usage: { inputTokens: 5, outputTokens: 5 } }),
        verdict("c1", "met"),
        verdict("c2", "unmet"),
      ),
    );
    expect(side).toEqual({
      runId: "r1",
      label: "r1",
      outcome: "done",
      criteriaMet: 1,
      criteriaTotal: 2,
      checksPassed: 2,
      checksTotal: 2,
      fixRounds: 1,
      invocations: 3,
      inputTokens: 2005,
      outputTokens: 405,
      costUsd: 0.5,
      durationMs: 93_000,
      models: { worker: "worker-model, worker-model-2", validator: "validator-model" },
    });
  });

  test("extra worker candidates are not fix rounds", () => {
    expect(summarizeRun(record(), events(call("worker"), call("worker"), call("worker"))).fixRounds).toBe(0);
  });

  test("an empty run has no fix rounds", () => {
    expect(summarizeRun(record({ label: "x" }), [])).toMatchObject({ label: "x", fixRounds: 0, criteriaTotal: 0 });
  });
});

describe("runEval", () => {
  const app = useApp();

  async function compare(replayLabel?: string) {
    const original = await addRun(app(), {}, [
      call("worker"),
      check("test", 0),
      verdict("c2", "met"),
      verdict("c10", "met"),
    ]);
    const seen: { runId?: string; opts?: RunOptions } = {};
    const overrides = { roles: { worker: { model: "other-model" } } };
    app().driver.replay = async (runId, opts) => {
      Object.assign(seen, { runId, opts });
      const replay = await addRun(
        app(),
        { kind: "eval", evalOf: runId, outcome: "needs-you", config: resolved(overrides), label: replayLabel },
        [call("worker", { model: "other-model" }), check("test", 1), verdict("c2", "unmet")],
      );
      return { runId: replay.record.id, itemId: "item1", outcome: "needs-you" };
    };
    const signal = new AbortController().signal;
    const comparison = await runEval(app(), original.record.id, overrides, { signal });
    expect(seen).toMatchObject({ runId: original.record.id, opts: { overrides, signal } });
    return comparison;
  }

  test("compares both sides over everything either was judged on", async () => {
    const c = await compare();
    expect(c.itemId).toBe("item1");
    expect(c.original).toMatchObject({ criteriaMet: 2, criteriaTotal: 2, checksPassed: 1, checksTotal: 1 });
    expect(c.replay).toMatchObject({ criteriaMet: 0, criteriaTotal: 2, checksPassed: 0, outcome: "needs-you" });
    expect(c.original.label).toBe("worker.model=claude-sonnet-5-6");
    expect(c.replay.label).toBe("worker.model=other-model");
    expect(c.criteria).toEqual([
      { id: "c2", original: "met", replay: "unmet" },
      { id: "c10", original: "met", replay: "open" },
    ]);
  });

  test("formats an aligned table", async () => {
    const c = await compare("cheap");
    const lines = formatEvalComparison(c).split("\n");
    expect(lines[0]).toBe("item item1");
    const column = lines[1]!.indexOf("replay");
    const find = (name: string) => lines.find((l) => l.startsWith(name))!;
    for (const [name, value] of [
      ["outcome", "needs-you"],
      ["criteria met", "0/2"],
      ["config", "cheap"],
      ["cost (est.)", "$0.25"],
      ["time", "31s"],
      ["worker model", "other-model"],
      ["criterion c10", "open"],
    ] as const) {
      expect(find(name).slice(column)).toBe(value);
    }
  });

  test("an unknown run is not replayed", async () => {
    await expect(runEval(app(), "nope", {})).rejects.toThrow(/run not found/);
  });
});
