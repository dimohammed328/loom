import { expect, test } from "bun:test";
import type { RunEvent } from "../../../src/core/types.ts";
import { buildTimeline, mergeEvent, runTotals } from "./timeline.ts";

const base = { runId: "r", at: "t" };
const check = (seq: number, name: string): RunEvent => ({
  ...base, type: "check", seq, name, command: "x", exitCode: 0, durationMs: 1, outputTail: "",
});
const verdict = (seq: number, criterionId: string, by: "check" | "validator"): RunEvent => ({
  ...base, type: "verdict", seq, itemId: "i", criterionId, status: "met", evidence: "", by,
});
const invocation = (seq: number, costUsd?: number): RunEvent => ({
  type: "invocation", id: `${seq}-worker`, runId: "r", seq, role: "worker", attempt: 1, backend: "fake", model: "m",
  effort: "low", promptTemplate: "worker", promptHash: "h", prompt: "p", startedAt: "s", endedAt: "e", ok: true,
  text: "", usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, costUsd }, durationMs: 1000,
});

test("orders events, joins command verdicts to their check, groups validator verdicts", () => {
  const timeline = buildTimeline([
    verdict(5, "c2", "validator"),
    invocation(1),
    check(2, "test"),
    check(3, "criterion:c1"),
    verdict(4, "c1", "check"),
    verdict(6, "c3", "validator"),
    { ...base, type: "status", seq: 7, itemId: "i", from: "running", to: "done" },
    { ...base, type: "log", seq: 8, message: "m" },
    { ...base, type: "outcome", seq: 9, kind: "pr-merged", detail: "" },
  ]);
  expect(timeline.map((e) => [e.kind, e.seq])).toEqual([
    ["invocation", 1], ["check", 2], ["check", 3], ["verdicts", 5], ["status", 7], ["log", 8], ["outcome", 9],
  ]);
  expect(timeline[2]).toMatchObject({ verdict: { criterionId: "c1" } });
  expect(timeline[3]).toMatchObject({ verdicts: [{ criterionId: "c2" }, { criterionId: "c3" }] });
});

test("a second round's verdict goes to that round's check", () => {
  const timeline = buildTimeline([
    check(1, "criterion:c1"), verdict(2, "c1", "check"), check(3, "criterion:c1"), verdict(4, "c1", "check"),
  ]);
  expect(timeline.map((e) => e.kind === "check" && e.verdict?.seq)).toEqual([2, 4]);
});

test("mergeEvent and runTotals", () => {
  const events = [invocation(1, 0.5), check(2, "test")];
  expect(mergeEvent(events, invocation(1))).toBe(events);
  expect(mergeEvent(events, invocation(3, 0.25))).toHaveLength(3);
  expect(runTotals(mergeEvent(events, invocation(3, 0.25)))).toEqual({
    invocations: 2, agentMs: 2000, inputTokens: 220, outputTokens: 10, costUsd: 0.75,
  });
  expect(runTotals([invocation(1)]).costUsd).toBeUndefined();
});
