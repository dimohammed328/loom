import { describe, expect, test } from "bun:test";
import { parseSet } from "./index.ts";
import { loomError } from "./testing.ts";

describe("parseSet", () => {
  test("builds nested overrides and coerces by setting type", () => {
    expect(parseSet(["roles.worker.model=gpt-x", "run.concurrency=5", "git.draftPr=true"])).toEqual({
      roles: { worker: { model: "gpt-x" } },
      run: { concurrency: 5 },
      git: { draftPr: true },
    });
    expect(parseSet(["git.draftPr=false", "roles.worker.timeoutMinutes=1.5", "run.maxFixRounds=0"])).toEqual({
      git: { draftPr: false },
      roles: { worker: { timeoutMinutes: 1.5 } },
      run: { maxFixRounds: 0 },
    });
  });

  test("string settings keep numeric or boolean-looking values and later '='", () => {
    expect(parseSet(["roles.worker.model=42", "run.recipe=true", "git.branchTemplate=a=b/{id}"])).toEqual({
      roles: { worker: { model: "42" } },
      run: { recipe: "true" },
      git: { branchTemplate: "a=b/{id}" },
    });
  });

  test("later pairs win and siblings are kept", () => {
    expect(parseSet(["run.concurrency=1", "run.bestOf=2", "run.concurrency=9"])).toEqual({
      run: { concurrency: 9, bestOf: 2 },
    });
  });

  test("no pairs gives no overrides", () => {
    expect(parseSet([])).toEqual({});
  });

  test.each([
    "run.nope=1",
    "nope=1",
    "roles.tester.model=x",
    "roles.worker.model.extra=x",
    "run.max_fix_rounds=1",
    "__proto__.polluted=1",
    "run.constructor=1",
    "=1",
    "run..bestOf=1",
  ])("rejects unknown path in %s", async (pair) => {
    expect(await loomError(() => parseSet([pair]))).toContain("unknown config key");
  });

  test.each([
    ["run.concurrency", "key=value"],
    ["run=1", "group of settings"],
    ["roles.worker=x", "group of settings"],
    ["run.concurrency=many", "run.concurrency: expected a number"],
    ["run.concurrency=", "run.concurrency: expected a number"],
    ["run.concurrency=Infinity", "run.concurrency: expected a number"],
    ["git.draftPr=1", "git.draftPr: expected true or false"],
  ])("rejects %s", async (pair, expected) => {
    expect(await loomError(() => parseSet([pair]))).toContain(expected);
  });
});
