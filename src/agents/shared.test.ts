import { expect, test } from "bun:test";
import { checkOutput, classifyMessage, oneLine, parseVersion, runLimits, scrubEnv, UsageLedger } from "./shared.ts";

test("scrubEnv drops named and undefined variables", () => {
  expect(scrubEnv({ A: "1", KEY: "s", B: undefined }, ["KEY"])).toEqual({ A: "1" });
});

test.each([
  ["You've hit your usage limit. Try again later.", "usage-limit"],
  ["You’ve hit your usage limit. Upgrade to Pro", "usage-limit"],
  ["exceeded retry limit, last status: 429 Too Many Requests", "usage-limit"],
  ["unexpected status 401 Unauthorized: bad token", "auth"],
  ["Not logged in · Please run /login", "auth"],
  ["Your access token could not be refreshed because your refresh token was already used", "auth"],
  ["OAuth token has expired", "auth"],
  ["model not found", "failed"],
  ["No conversation found with session ID: 4290", "failed"],
] as const)("classifyMessage(%p) is %p", (message, kind) => {
  expect(classifyMessage(message)).toBe(kind);
});

test("checkOutput accepts conforming values and explains others", () => {
  const schema = { type: "object", properties: { a: { type: "number" } }, required: ["a"] };
  expect(checkOutput({ a: 1 }, schema)).toBeUndefined();
  expect(checkOutput({ a: "x" }, schema)).toContain("a");
});

test("oneLine and parseVersion", () => {
  expect(oneLine(" a\n  b ")).toBe("a b");
  expect(oneLine("abcdef", 4)).toBe("abc…");
  expect(parseVersion("2.1.358 (Claude Code)")).toBe("2.1.358");
  expect(parseVersion("?")).toBeUndefined();
});

test("runLimits keeps the first reason", () => {
  const controller = new AbortController();
  const limits = runLimits(controller.signal, 1);
  expect(limits.stopped()).toBeUndefined();
  limits.stop({ kind: "auth", message: "x" });
  controller.abort();
  expect(limits.stopped()?.kind).toBe("auth");
  expect(limits.controller.signal.aborted).toBe(true);
  limits.dispose();
});

test("UsageLedger returns one run's share of a running total", () => {
  const ledger = new UsageLedger();
  expect(ledger.record("s", false, { inputTokens: 10, outputTokens: 1, costUsd: 1 })?.inputTokens).toBe(10);
  expect(ledger.record("s", true, { inputTokens: 30, outputTokens: 3, costUsd: 1.5 })).toEqual({
    inputTokens: 20,
    outputTokens: 2,
    costUsd: 0.5,
  });
  expect(ledger.record("s", true, { inputTokens: 4, outputTokens: 1 })?.inputTokens).toBe(4);
  expect(ledger.record("other", true, { inputTokens: 4, outputTokens: 1 })).toBeUndefined();
});
